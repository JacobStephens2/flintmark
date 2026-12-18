// Live Preview openLink: a joined candidate outside the workspace is not read
// or opened. A missing note is still created only as a sibling basename.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as vscode from "vscode";
import { OfmCustomTextEditorProvider } from "../../src/extension/customTextEditorProvider";
import type { ImageIndexService } from "../../src/extension/vault/imageIndexService";
import type { WebviewMsg } from "../../src/shared/protocol";

async function main(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "flintmark-open-link-"));
  const vault = join(root, "vault");
  const notes = join(vault, "notes");
  const secret = join(root, "secret.md");
  const cousin = join(root, "vault-extra", "note.md");
  const up = join(vault, "Up.md");
  const inside = join(notes, "Inside.md");
  const outsideAbsolute = join(dirname(root), "secret.md");
  mkdirSync(notes, { recursive: true });
  mkdirSync(dirname(cousin), { recursive: true });
  const outside = join(root, "Outside.md");
  writeFileSync(secret, "outside");
  writeFileSync(cousin, "cousin");
  writeFileSync(up, "up");
  const child = join(notes, "nested", "Child.md");
  writeFileSync(inside, "inside");
  writeFileSync(outside, "kept");
  mkdirSync(dirname(child), { recursive: true });
  writeFileSync(child, "child");
  writeFileSync(join(notes, "Current.md"), "current");

  const document = { uri: vscode.Uri.file(join(notes, "Current.md")) } as vscode.TextDocument;
  const subscriptions: vscode.Disposable[] = [];
  const context = { extensionUri: vscode.Uri.file(vault), subscriptions } as vscode.ExtensionContext;
  const imageIndex = {
    onDidChange: () => ({ dispose() {} }),
    ensureFreshForDocument: () => {},
  } as unknown as ImageIndexService;
  const editor = new OfmCustomTextEditorProvider(context, undefined, imageIndex);
  let receive: ((msg: WebviewMsg) => Promise<void>) | undefined;
  const panel = {
    onDidDispose: () => ({ dispose() {} }),
    webview: {
      cspSource: "test:",
      asWebviewUri: (uri: vscode.Uri) => uri,
      postMessage: () => Promise.resolve(true),
      onDidReceiveMessage: (callback: typeof receive) => { receive = callback; return { dispose() {} }; },
    },
  } as unknown as vscode.WebviewPanel;
  const attempted: string[] = [];
  vscode.workspace.fs.stat = async (uri: vscode.Uri) => {
    attempted.push(uri.fsPath);
    try {
      const st = statSync(uri.fsPath);
      return { type: st.isFile() ? vscode.FileType.File : vscode.FileType.Directory };
    } catch {
      throw new Error("stat");
    }
  };
  const workspace = vscode.workspace as { getWorkspaceFolder: (uri?: vscode.Uri) => { uri: vscode.Uri } | undefined };
  const vaultUri = vscode.Uri.file(vault);

  function openedPaths(): string[] {
    return vscode.commands.calls
      .filter((call) => call[0] === "vscode.openWith")
      .map((call) => (call[1] as vscode.Uri).fsPath);
  }

  try {
    await editor.resolveCustomTextEditor(document, panel, {} as vscode.CancellationToken);
    assert.ok(receive, "editor must register the panel's message receiver");
    const send = receive;

    workspace.getWorkspaceFolder = () => ({ uri: vaultUri });
    vscode.window.choice = "Create note";
    attempted.length = 0;
    vscode.commands.calls.length = 0;
    vscode.window.information.length = 0;
    await send({ type: "openLink", target: "../../secret.md" });
    assert.equal(attempted.includes(secret), false);
    assert.equal(openedPaths().includes(secret), false);
    assert.equal(readFileSync(secret, "utf8"), "outside");
    assert.equal(readFileSync(join(notes, "secret.md"), "utf8"), "# secret\n\n");
    assert.equal(vscode.window.information[0], '"../../secret.md" doesn\'t exist yet. Create it?');
    console.log("  ✓ a joined candidate outside the workspace is not stat'd or opened; creation stays a sibling basename");

    attempted.length = 0;
    vscode.commands.calls.length = 0;
    vscode.window.information.length = 0;
    await send({ type: "openLink", target: "../Up.md" });
    assert.equal(attempted.includes(up), true);
    assert.deepEqual(openedPaths(), [up]);
    assert.deepEqual(vscode.window.information, []);
    console.log("  ✓ a joined candidate that stays in the workspace is opened");

    attempted.length = 0;
    vscode.commands.calls.length = 0;
    await send({ type: "openLink", target: "Inside.md" });
    assert.deepEqual(openedPaths(), [inside]);
    console.log("  ✓ a same-folder note still opens");

    attempted.length = 0;
    vscode.commands.calls.length = 0;
    await send({ type: "openLink", target: "nested/Child.md" });
    assert.deepEqual(openedPaths(), [child]);
    console.log("  ✓ a note in a child folder still opens");

    attempted.length = 0;
    vscode.commands.calls.length = 0;
    await send({ type: "openLink", target: "%2e%2e/%2e%2e/secret.md" });
    assert.equal(attempted.includes(secret), false);
    assert.equal(openedPaths().includes(secret), false);
    assert.equal(readFileSync(secret, "utf8"), "outside");
    console.log("  ✓ a percent-encoded escape is not stat'd or opened");

    attempted.length = 0;
    vscode.commands.calls.length = 0;
    vscode.window.information.length = 0;
    await send({ type: "openLink", target: "../../vault-extra/note.md" });
    assert.equal(attempted.includes(cousin), false);
    assert.equal(openedPaths().includes(cousin), false);
    assert.equal(readFileSync(cousin, "utf8"), "cousin");
    console.log("  ✓ a path that only shares the workspace prefix is not stat'd or opened");

    attempted.length = 0;
    vscode.commands.calls.length = 0;
    await send({ type: "openLink", target: "/../../secret.md" });
    assert.equal(attempted.includes(outsideAbsolute), false);
    assert.equal(openedPaths().includes(outsideAbsolute), false);
    console.log("  ✓ an absolute link that climbs out of the workspace root is not stat'd or opened");

    workspace.getWorkspaceFolder = () => undefined;
    attempted.length = 0;
    vscode.commands.calls.length = 0;
    vscode.window.information.length = 0;
    await send({ type: "openLink", target: "Inside.md" });
    assert.equal(attempted.includes(inside), true);
    assert.deepEqual(openedPaths(), [inside]);
    await send({ type: "openLink", target: "nested/Child.md" });
    assert.deepEqual(openedPaths(), [inside, child]);
    console.log("  ✓ without a workspace folder, notes inside the current folder still open");

    attempted.length = 0;
    vscode.commands.calls.length = 0;
    vscode.window.information.length = 0;
    await send({ type: "openLink", target: "../../Outside.md" });
    assert.equal(attempted.includes(outside), false);
    assert.equal(openedPaths().includes(outside), false);
    assert.equal(readFileSync(outside, "utf8"), "kept");
    assert.equal(readFileSync(join(notes, "Outside.md"), "utf8"), "# Outside\n\n");
    console.log("  ✓ without a workspace root, a joined escape is not stat'd and creation stays a sibling basename");
  } finally {
    for (const subscription of subscriptions) subscription.dispose();
    rmSync(root, { recursive: true, force: true });
  }
}

void main().catch(error => { console.error("  ✗ open link stays in the workspace", error); process.exitCode = 1; });
