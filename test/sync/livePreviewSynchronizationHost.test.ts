import assert from "node:assert/strict";
import { Uri } from "vscode";
import type { TextDocument } from "vscode";
import { createLivePreviewSynchronization } from "../../src/extension/livePreviewSynchronizationHost";
import { commands, TabInputCustom, TabInputText, window } from "../fixtures/exclusiveCreateVscode";

async function testHistoryFailure(focusFailure?: Error): Promise<void> {
  const preview = { uri: Uri.file("/preview.md") } as TextDocument;
  const source = { uri: Uri.file("/source.md") } as TextDocument;
  const previewTab = { input: Object.assign(new TabInputCustom(), { uri: preview.uri, viewType: "ofm.livePreview" }) };
  const sourceTab = { input: Object.assign(new TabInputText(), { uri: source.uri }) };
  const previewGroup = { activeTab: previewTab, tabs: [previewTab], viewColumn: 1 };
  const sourceGroup = { activeTab: sourceTab, tabs: [sourceTab], viewColumn: 2 };
  const tabGroups = { all: [previewGroup, sourceGroup], activeTabGroup: sourceGroup };
  const editorState: { tabGroups: typeof tabGroups; activeTextEditor?: { document: TextDocument } } = {
    tabGroups, activeTextEditor: { document: source },
  };
  const workbench = Object.assign(window, editorState);
  const rejection = new Error("Native undo rejected");
  let focusedColumn: number | undefined = sourceGroup.viewColumn;
  commands.executeCommand = async command => {
    if (command === "workbench.action.blur") focusedColumn = undefined;
    if (command === "vscode.openWith") {
      tabGroups.activeTabGroup = previewGroup;
      workbench.activeTextEditor = undefined;
    }
    if (command === "undo") throw rejection;
    if (command === "workbench.action.focusActiveEditorGroup") {
      if (focusFailure) throw focusFailure;
      focusedColumn = tabGroups.activeTabGroup.viewColumn;
    }
  };
  const adapter = createLivePreviewSynchronization({
    notifyConflict: () => {},
    notifyRecovery: () => {},
    reportError: () => {},
  });
  const reports: unknown[][] = [];
  const report = console.error;
  console.error = (...args: unknown[]) => { reports.push(args); };
  try {
    await assert.rejects(adapter.synchronization.runHistoryCommand(preview, "undo"), error => error === rejection);
    if (!focusFailure) {
      assert.equal(focusedColumn, previewGroup.viewColumn, "Native undo failure must return focus to the activated preview");
    }
    assert.deepEqual(reports, focusFailure ? [["[ofm] Could not restore Live Preview focus", focusFailure]] : []);
  } finally {
    console.error = report;
    adapter.dispose();
  }
}

async function main(): Promise<void> {
  await testHistoryFailure();
  console.log("  ✓ native history returns focus to the activated preview before propagating a failure");
  await testHistoryFailure(new Error("Focus restoration rejected"));
  console.log("  ✓ a refocus failure preserves the original native history error");
}

void main().catch(error => { console.error("  ✗ Live Preview history focus", error); process.exitCode = 1; });
