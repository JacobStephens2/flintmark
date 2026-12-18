import assert from "node:assert";
import { noteLinkTarget, noteLinkCandidates, staysInWorkspace } from "../../src/extension/noteLinkTarget";

assert.equal(noteLinkTarget("common/xxx.md#heading"), "common/xxx.md");
assert.equal(noteLinkTarget("../Other%20Note.markdown"), "../Other Note.markdown");
assert.equal(noteLinkTarget("folder\\Note|label"), "folder/Note");
assert.equal(noteLinkTarget("Bad%escape.md"), "Bad%escape.md");
assert.deepEqual(noteLinkCandidates("common/xxx.md"), ["common/xxx.md"]);
assert.deepEqual(noteLinkCandidates("Note.markdown"), ["Note.markdown"]);
assert.deepEqual(noteLinkCandidates("Note"), ["Note.md", "Note.markdown"]);
assert.deepEqual(noteLinkCandidates(""), []);
console.log("  ✓ note links decode once and preserve explicit note extensions");

const vault = { scheme: "file", authority: "", path: "/vault" };
assert.equal(staysInWorkspace(vault, { scheme: "file", authority: "", path: "/vault/notes/Up.md" }), true);
assert.equal(staysInWorkspace(vault, { scheme: "file", authority: "", path: "/vault" }), true);
assert.equal(staysInWorkspace(vault, { scheme: "file", authority: "", path: "/vault/" }), true);
assert.equal(staysInWorkspace(vault, { scheme: "file", authority: "", path: "/secret.md" }), false);
assert.equal(staysInWorkspace(vault, { scheme: "file", authority: "", path: "/vault-extra/note.md" }), false);
assert.equal(staysInWorkspace(vault, { scheme: "file", authority: "", path: "/vault/notes/../../secret.md" }), false);
assert.equal(staysInWorkspace(vault, { scheme: "file", authority: "", path: "/vault/../secret.md" }), false);
assert.equal(staysInWorkspace(
  { scheme: "file", path: "/C:/Vault" },
  { scheme: "file", path: "/c:/Vault/Note.md" },
), true);
assert.equal(staysInWorkspace(
  { scheme: "file", path: "/C:/Vault" },
  { scheme: "file", path: "/c:/Windows/secret.md" },
), false);
assert.equal(staysInWorkspace(
  { scheme: "vscode-remote", authority: "ssh-remote+host", path: "/workspace" },
  { scheme: "vscode-remote", authority: "ssh-remote+other", path: "/workspace/Note.md" },
), false);
assert.equal(staysInWorkspace(
  { scheme: "vscode-remote", authority: "ssh-remote+host", path: "/workspace" },
  { scheme: "vscode-remote", authority: "ssh-remote+host", path: "/workspace/Note.md" },
), true);
assert.equal(staysInWorkspace(vault, { scheme: "untitled", authority: "", path: "/vault/Note.md" }), false);
console.log("  ✓ a joined candidate stays only inside its workspace root");
