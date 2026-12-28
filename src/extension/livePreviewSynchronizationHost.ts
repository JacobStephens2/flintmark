import * as vscode from "vscode";
import type { EditHost, EditPeer } from "./livePreviewEditCoordinator";
import { LivePreviewEditHost, hostDocumentChanges } from "./livePreviewEditHost";
import { LivePreviewSynchronization } from "./livePreviewSynchronization";
import type { LivePreviewSynchronizationOptions } from "./livePreviewSynchronization";
import { isLivePreviewTab, LIVE_PREVIEW_VIEW_TYPE } from "./livePreviewTab";
import { SerialQueue } from "./serialQueue";

type SynchronizationOptions = LivePreviewSynchronizationOptions<vscode.TextDocument>;
type HostOptions = Pick<SynchronizationOptions, "notifyConflict" | "notifyRecovery" | "reportError"> & {
  host?: EditHost<vscode.TextDocument>;
  executeHistory?: SynchronizationOptions["executeHistory"];
  beforeDocumentChange?(document: vscode.TextDocument): void;
};

const executeDocumentHistory = (async (command, document) => {
  const uri = document.uri.toString();
  const focusEditorGroup = "workbench.action.focusActiveEditorGroup";
  const isTargetActive = () => {
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    return isLivePreviewTab(input, uri) || (input instanceof vscode.TabInputText && input.uri.toString() === uri);
  };

  const activeDocument = vscode.window.activeTextEditor?.document;
  const startedOnTarget = isTargetActive() && (!activeDocument || activeDocument === document);
  await vscode.commands.executeCommand("workbench.action.closeQuickOpen");

  const switching = !startedOnTarget || !isTargetActive();
  if (switching) {
    // Quick Open can restore focus to the source editor. Move it to workbench
    // chrome before switching groups, since a webview acquires focus asynchronously.
    await vscode.commands.executeCommand("workbench.action.focusStatusBar");
    await vscode.commands.executeCommand("workbench.action.blur");
  }

  const activateTarget = async () => {
    if (isTargetActive()) return;
    const previousTab = vscode.window.tabGroups.activeTabGroup.activeTab;
    // Prefer a visible preview so activating it leaves the other panes in view.
    const groups = vscode.window.tabGroups.all;
    const group = groups.find(group => isLivePreviewTab(group.activeTab?.input, uri)) ??
      groups.find(group => group.tabs.some(tab => isLivePreviewTab(tab.input, uri)));
    if (group) {
      await vscode.commands.executeCommand("vscode.openWith", document.uri, LIVE_PREVIEW_VIEW_TYPE, group.viewColumn);
    } else {
      await vscode.window.showTextDocument(document);
    }

    // The open command can finish before the extension host receives the
    // active tab or group change. Stop if a different tab wins the switch.
    const activationPending = () => {
      const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
      return !isTargetActive() && (!tab || tab === previousTab);
    };
    if (activationPending()) {
      await new Promise<void>(resolve => {
        const finish = () => {
          clearTimeout(timeout);
          tabs.dispose();
          groups.dispose();
          resolve();
        };
        const check = () => { if (!activationPending()) finish(); };
        const tabs = vscode.window.tabGroups.onDidChangeTabs(check);
        const groups = vscode.window.tabGroups.onDidChangeTabGroups(check);
        const timeout = setTimeout(finish, 1000);
      });
    }
  };

  await activateTarget();
  if (!isTargetActive()) return;

  let placeholder: vscode.TextDocument | undefined;
  let replacedTab: vscode.Tab | undefined;
  try {
    const competingEditor = vscode.window.activeTextEditor;
    if (competingEditor && competingEditor.document !== document) {
      // Monaco can still report text focus after the preview tab is active.
      // Showing a clean untitled document detaches the stale editor model.
      const column = competingEditor.viewColumn;
      if (column === undefined) return;
      placeholder = await vscode.workspace.openTextDocument({});
      replacedTab = vscode.window.tabGroups.all.find(group => group.viewColumn === column)?.activeTab;
      await vscode.window.showTextDocument(placeholder, { viewColumn: column, preserveFocus: true, preview: false });
      await activateTarget();
    }

    // Search and other workbench fields can own keyboard focus while the
    // preview remains selected. Focus its group directly to keep shortcuts
    // in an already-focused preview and keep native history out of those fields.
    if (!switching && isTargetActive()) {
      await vscode.commands.executeCommand(focusEditorGroup);
    }
    const activeDocument = vscode.window.activeTextEditor?.document;
    if (!isTargetActive() || (activeDocument && activeDocument !== document)) return;
    await vscode.commands.executeCommand(command);
  } finally {
    if (placeholder) {
      const placeholderUri = placeholder.uri.toString();
      const tab = vscode.window.tabGroups.all.flatMap(group => group.tabs).find(
        tab => tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === placeholderUri,
      );
      if (tab && !tab.isDirty) {
        try {
          // Closing a selected tab can reveal an adjacent tab instead of the
          // previously selected one, depending on the user's settings.
          if (tab.isActive && replacedTab && tab.group.tabs.includes(replacedTab)) {
            const options = { viewColumn: tab.group.viewColumn, preserveFocus: true };
            const input = replacedTab.input;
            if (input instanceof vscode.TabInputText) {
              await vscode.commands.executeCommand("vscode.openWith", input.uri, "default", options);
            } else if (input instanceof vscode.TabInputTextDiff) {
              await vscode.commands.executeCommand("vscode.diff", input.original, input.modified, replacedTab.label, options);
            }
          }
        } finally {
          await vscode.window.tabGroups.close(tab, true);
        }
      }
    }
    if ((switching || placeholder) && isTargetActive()) {
      try {
        await vscode.commands.executeCommand(focusEditorGroup);
      } catch (error) {
        console.error("[ofm] Could not restore Live Preview focus", error);
      }
    }
  }
}) satisfies SynchronizationOptions["executeHistory"];

/** Attach Live Preview synchronization to VS Code's TextDocument lifecycle. */
export function createLivePreviewSynchronization<Peer extends EditPeer>(options: HostOptions) {
  // Activation and dispatch share the workbench across document edit queues.
  const historyQueue = new SerialQueue();
  const synchronization = new LivePreviewSynchronization<vscode.TextDocument, Peer>({
    host: options.host ?? new LivePreviewEditHost(),
    executeHistory: options.executeHistory ?? ((command, document) =>
      historyQueue.run("workbench", () => executeDocumentHistory(command, document))),
    forceSave: document => vscode.commands.executeCommand("workbench.action.files.save", document.uri),
    notifyConflict: options.notifyConflict,
    notifyRecovery: options.notifyRecovery,
    reportError: options.reportError,
  });

  let disposed = false;
  const changeListener = vscode.workspace.onDidChangeTextDocument(event => {
    if (!disposed) options.beforeDocumentChange?.(event.document);
    synchronization.observeDocumentChange(event.document, hostDocumentChanges(event));
  });
  const willSaveListener = vscode.workspace.onWillSaveTextDocument(event => {
    const wait = synchronization.participateNativeSave(event.document);
    if (wait) event.waitUntil(wait.then(() => []));
  });
  const didSaveListener = vscode.workspace.onDidSaveTextDocument(document => {
    void synchronization.completeNativeSave(document);
  });
  return {
    synchronization,
    dispose() {
      if (disposed) return;
      disposed = true;
      willSaveListener.dispose();
      didSaveListener.dispose();
      // Already received edits still need their WorkspaceEdit events.
      void synchronization.dispose().then(() => changeListener.dispose());
    },
  };
}
