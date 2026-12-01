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

  if (!isTargetActive()) {
    // Prefer a visible preview so activating it leaves the other panes in view.
    const groups = vscode.window.tabGroups.all;
    const group = groups.find(group => isLivePreviewTab(group.activeTab?.input, uri)) ??
      groups.find(group => group.tabs.some(tab => isLivePreviewTab(tab.input, uri)));
    if (group) {
      await vscode.commands.executeCommand("vscode.openWith", document.uri, LIVE_PREVIEW_VIEW_TYPE, group.viewColumn);
    } else {
      await vscode.window.showTextDocument(document);
    }
  }

  if (!isTargetActive()) return;
  // Let native history use the selected tab while the preview acquires focus.
  // An already-active preview keeps keyboard focus for consecutive shortcuts.
  await vscode.commands.executeCommand(command);
  if (switching && isTargetActive()) {
    await vscode.commands.executeCommand("workbench.action.focusActiveEditorGroup");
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
