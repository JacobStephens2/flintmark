import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { sendableUpdates } from "@codemirror/collab";
import { livePreviewPeer } from "../../fixtures/livePreviewPeer";
import { livePreviewFixture, waitForSynchronization } from "./livePreviewFixture";
import type { Peer } from "./livePreviewFixture";

function collaborationPeer(clientID: string, acknowledge: (peer: Peer, requestId: number) => void) {
  const peer = livePreviewPeer(clientID);
  peer.onFlush = requestId => queueMicrotask(() => acknowledge(peer, requestId));
  return peer;
}

// Real TextDocuments, change events, WorkspaceEdit version validation and disk
// writes; only the webview transport is simulated. All CodeMirror imports use
// the same runtime module instance as the synchronization module.
describe("Collaboration acknowledgments in the real extension host", () => {
  for (const scenario of ["coincident", "different", "nine-conflicts", "to-lf", "to-crlf", "noop-external"] as const) {
    it(`preserves independent edits: ${scenario}`, async () => {
      const multiline = scenario === "to-lf" || scenario === "to-crlf";
      const initial = multiline ? (scenario === "to-lf" ? "a\r\nb\r\nc" : "a\nb\nc") : "abc";
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), "flintmark-collab-"));
      const file = path.join(folder, "note.md");
      fs.writeFileSync(file, initial);
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
      const subscriptions: vscode.Disposable[] = [];
      const { host, openPeer, synchronization } = livePreviewFixture(document, subscriptions);
      const panel = collaborationPeer("test-panel", (peer, id) => synchronization.acknowledgeFlush(peer, id));
      await openPeer(panel);
      const apply = host.apply;
      let attempts = 0;
      let rejections = 0;
      host.apply = async (doc, changes) => {
        attempts++;
        if (scenario === "noop-external") {
          const applied = await apply(doc, changes);
          const external = new vscode.WorkspaceEdit();
          external.insert(document.uri, document.positionAt(document.getText().length), "Y");
          assert.equal(await vscode.workspace.applyEdit(external), true);
          return applied;
        }
        const competingAttempts = scenario === "nine-conflicts" ? 9 : 1;
        if (attempts > competingAttempts) return apply(doc, changes);
        const external = new vscode.WorkspaceEdit();
        if (multiline) {
          external.set(document.uri, [vscode.TextEdit.setEndOfLine(
            scenario === "to-lf" ? vscode.EndOfLine.LF : vscode.EndOfLine.CRLF,
          )]);
        } else {
          const offset = scenario === "coincident" ? 1 : document.getText().length;
          external.insert(document.uri, document.positionAt(offset), scenario === "coincident" ? "X" : "Y");
        }
        // Launch both before awaiting either: both capture the same version.
        // The first wins and VS Code must reject the second as stale.
        const competing = vscode.workspace.applyEdit(external);
        const own = apply(doc, changes);
        const [externalApplied, ownApplied] = await Promise.all([competing, own]);
        assert.equal(externalApplied, true);
        assert.equal(ownApplied, false, "the required real version conflict must occur");
        rejections++;
        return ownApplied;
      };
      try {
        const change = scenario === "noop-external" ? { from: 1, to: 2, insert: "b" } : { from: 1, insert: "X" };
        synchronization.submitEdit(document, panel, panel.edit(document.version, change));
        await waitForSynchronization(() => sendableUpdates(panel.state).length === 0, "the edit acknowledgment");
        const expected = scenario === "coincident" ? "aXXbc"
          : scenario === "noop-external" ? "abcY"
          : multiline ? "aX\nb\nc"
          : "aXbc" + "Y".repeat(scenario === "nine-conflicts" ? 9 : 1);
        assert.equal(document.getText().replace(/\r\n/g, "\n"), expected);
        assert.equal(panel.state.doc.toString(), expected);
        assert.equal(panel.messages.some(message => message.type === "syncError"), false);
        assert.equal(rejections, scenario === "noop-external" ? 0 : scenario === "nine-conflicts" ? 9 : 1);
        await document.save();
        assert.equal(fs.readFileSync(file, "utf8"), scenario === "to-crlf" ? expected.replace(/\n/g, "\r\n") : expected);
      } finally {
        for (const subscription of subscriptions) subscription.dispose();
      }
    });
  }
});

describe("Cumulative input batches behind a slow native edit", () => {
  for (const scenario of ["burst", "closed-panel", "command-barrier", "second-panel", "rejected-first"] as const) {
    it(`preserves input and queue ordering: ${scenario}`, async () => {
      const initial = "base\n", folder = fs.mkdtempSync(path.join(os.tmpdir(), "flintmark-burst-"));
      const file = path.join(folder, "note.md");
      fs.writeFileSync(file, initial);
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
      const subscriptions: vscode.Disposable[] = [];
      let barrierText: string | undefined;
      const { host, openPeer, synchronization } = livePreviewFixture(document, subscriptions, async (command, doc) => {
        assert.equal(command, "undo");
        barrierText = doc.getText();
      });
      const makePanel = (id: string) => collaborationPeer(id, (peer, requestId) => synchronization.acknowledgeFlush(peer, requestId));
      const a = makePanel("a"), b = makePanel("b");
      await openPeer(a);
      await openPeer(b);
      function send(panel: typeof a, text: string) {
        synchronization.submitEdit(document, panel, panel.edit(document.version, { from: panel.state.doc.length, insert: text }));
      }
      let release!: () => void, entered!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const started = new Promise<void>(resolve => { entered = resolve; });
      const apply = host.apply;
      let calls = 0, active = 0, maxActive = 0;
      host.apply = async (doc, changes) => {
        calls++; active++; maxActive = Math.max(maxActive, active);
        try {
          if (calls === 1) { entered(); await gate; if (scenario === "rejected-first") return false; }
          return await apply(doc, changes);
        } finally { active--; }
      };
      try {
        send(a, "a"); await started;
        for (const ch of "bcd") send(a, ch);
        const command = scenario === "command-barrier" ? synchronization.runHistoryCommand(document, "undo") : undefined;
        if (scenario === "second-panel") send(b, "FOREIGN");
        for (const ch of "efghijklmnopqrstuvwxyz") send(a, ch);
        if (scenario === "closed-panel") synchronization.unregisterPeer(document, a);
        release();
        await command;
        const expected = initial + "abcdefghijklmnopqrstuvwxyz";
        await waitForSynchronization(() => b.state.doc.toString().replace("FOREIGN", "") === expected, "the complete input burst");
        assert.equal(document.getText().replace("FOREIGN", ""), expected);
        assert.equal(maxActive, 1, "native edits must remain strictly serial");
        assert.equal(calls, scenario === "command-barrier" ? 3 : scenario === "second-panel" ? 4 : 2, "a blocked typing burst must not produce one API call per character");
        if (scenario === "command-barrier") assert.equal(barrierText, initial + "abcd", "later input must not cross a queued command");
        if (scenario === "second-panel") assert.ok(document.getText().includes("FOREIGN"));
        for (const panel of scenario === "closed-panel" ? [b] : [a, b]) {
          assert.equal(panel.state.doc.toString(), document.getText());
          assert.equal(sendableUpdates(panel.state).length, 0, "all individual collaboration updates must be acknowledged");
        }
        assert.equal(await synchronization.saveDocument(document), true, "the complete later batch must recover a rejected prefix");
        assert.equal(fs.readFileSync(file, "utf8"), document.getText());
      } finally { release(); for (const subscription of subscriptions) subscription.dispose(); }
    });
  }

  it("persists all queued answers on requestSave and native save while an earlier edit is in flight", async () => {
    const initial = "# Review\n\n*Answer:* \n\n*Answer:* \n\n*Answer:* \n\n*Answer:* \n";
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "flintmark-save-bug-"));
    const file = path.join(folder, "note.md");
    fs.writeFileSync(file, initial);
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
    const subscriptions: vscode.Disposable[] = [];
    const { host, openPeer, synchronization } = livePreviewFixture(document, subscriptions);
    const panel = collaborationPeer("panel-save", (peer, id) => synchronization.acknowledgeFlush(peer, id));
    await openPeer(panel);

    const answerOffset = (index: number) => {
      const marker = "*Answer:* ";
      let pos = -1;
      for (let i = 0; i <= index; i++) {
        pos = panel.state.doc.toString().indexOf(marker, pos + 1);
      }
      return pos + marker.length;
    };

    const sendAt = (from: number, insert: string) => {
      synchronization.submitEdit(document, panel, panel.edit(document.version, { from, insert }));
    };

    let releaseFirst!: () => void;
    let enteredFirst!: () => void;
    let releaseSecond!: () => void;
    let enteredSecond!: () => void;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });
    const firstStarted = new Promise<void>((r) => { enteredFirst = r; });
    const secondGate = new Promise<void>((r) => { releaseSecond = r; });
    const secondStarted = new Promise<void>((r) => { enteredSecond = r; });
    const apply = host.apply;
    let callCount = 0;
    host.apply = async (doc, changes) => {
      callCount++;
      if (callCount === 1) {
        enteredFirst();
        await firstGate;
      } else if (callCount === 2) {
        enteredSecond();
        await secondGate;
      }
      return apply(doc, changes);
    };

    try {
      // 1. User types "agree, " under Answer 1; its applyEdit is in flight.
      sendAt(answerOffset(0), "agree, ");
      await firstStarted;

      // 2. While "agree, " is in flight, requestSave arrives AND user finishes Answer 1.
      const requestSaveDone = synchronization.saveDocument(document);
      sendAt(answerOffset(0) + "agree, ".length, "full first answer.");

      // 3. First edit ("agree, ") finishes and ACKs (advancing syncVersion to 1),
      //    second edit starts running, and user types Answers 2, 3, and 4.
      releaseFirst();
      await secondStarted;
      sendAt(answerOffset(1), "second answer.");
      sendAt(answerOffset(2), "third answer.");
      sendAt(answerOffset(3), "fourth answer.");

      setTimeout(releaseSecond, 30);
      assert.equal(await requestSaveDone, true);

      const expected = [
        "# Review",
        "",
        "*Answer:* agree, full first answer.",
        "",
        "*Answer:* second answer.",
        "",
        "*Answer:* third answer.",
        "",
        "*Answer:* fourth answer.",
        "",
      ].join("\n");

      assert.equal(
        fs.readFileSync(file, "utf8"),
        expected,
        "requestSave from Live Preview must write all four answers to disk, not the stale 'agree, ' prefix",
      );

      // 4. Verify native document.save() (File > Save / workbench.action.files.save)
      //    when the document is already dirty from a prefix edit and the rest of the
      //    edits are still in flight in editQueue.
      sendAt(panel.state.doc.length, "\nFooter: ");
      await waitForSynchronization(() => sendableUpdates(panel.state).length === 0, "the footer acknowledgment");
      assert.equal(document.isDirty, true);

      let releaseThird!: () => void;
      let enteredThird!: () => void;
      const thirdGate = new Promise<void>((r) => { releaseThird = r; });
      const thirdStarted = new Promise<void>((r) => { enteredThird = r; });
      host.apply = async (doc, changes) => {
        enteredThird();
        await thirdGate;
        return apply(doc, changes);
      };
      sendAt(panel.state.doc.length, "complete paragraph.\n");
      await thirdStarted;
      setTimeout(releaseThird, 30);
      await document.save();
      assert.equal(
        fs.readFileSync(file, "utf8"),
        expected + "\nFooter: complete paragraph.\n",
        "native document.save() must wait for pending webview edits before writing to disk",
      );
    } finally {
      releaseFirst();
      releaseSecond();
      for (const subscription of subscriptions) subscription.dispose();
    }
  });
});

// Run after the collaboration fixtures so its editor split and focus changes
// cannot carry over into their version-conflict tests.
describe("Live Preview native history", () => {
  it("undoes and redoes only the requested document while another editor is active", async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "flintmark-history-"));
    const previewUri = vscode.Uri.file(path.join(folder, "a.md"));
    const sourceUri = vscode.Uri.file(path.join(folder, "b.md"));
    fs.writeFileSync(previewUri.fsPath, "Preview note");
    fs.writeFileSync(sourceUri.fsPath, "Source note");
    const preview = await vscode.workspace.openTextDocument(previewUri);
    const source = await vscode.workspace.openTextDocument(sourceUri);
    const subscriptions: vscode.Disposable[] = [];
    const { host, synchronization } = livePreviewFixture(preview, subscriptions);
    try {
      await vscode.commands.executeCommand("vscode.openWith", previewUri, "ofm.livePreview");
      assert.equal(await host.apply(preview, [{ from: 12, to: 12, insert: " edited" }]), true);
      const editor = await vscode.window.showTextDocument(source, vscode.ViewColumn.Beside);
      assert.equal(await editor.edit(edit => edit.insert(source.positionAt(source.getText().length), " edited")), true);
      await waitForSynchronization(() => source.getText() === "Source note edited", "the source edit");
      const sourceVersion = source.version;
      const state = () => ({
        preview: preview.getText(),
        source: source.getText(),
        sourceVersion: source.version,
      });

      const requestHistory = async (command: "undo" | "redo") => {
        await vscode.window.showTextDocument(source, editor.viewColumn);
        await waitForSynchronization(() => vscode.window.activeTextEditor?.document === source, "the active source editor");
        const before = { preview: preview.version, source: source.version };
        await synchronization.runHistoryCommand(preview, command);
        await waitForSynchronization(() => preview.version !== before.preview || source.version !== before.source, command);
        return state();
      };
      assert.deepEqual(await requestHistory("undo"), {
        preview: "Preview note", source: "Source note edited", sourceVersion,
      }, "Undo must change only the preview document");
      assert.deepEqual(await requestHistory("redo"), {
        preview: "Preview note edited", source: "Source note edited", sourceVersion,
      }, "Redo must change only the preview document");
    } finally {
      for (const subscription of subscriptions) subscription.dispose();
      await preview.save();
      await source.save();
      const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(({ input }) =>
        (input instanceof vscode.TabInputCustom && input.uri.toString() === previewUri.toString()) ||
        (input instanceof vscode.TabInputText && input.uri.toString() === sourceUri.toString()),
      );
      await vscode.window.tabGroups.close(tabs);
      // The editor can still release file handles after its tabs close on Windows.
      await fs.promises.rm(folder, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
