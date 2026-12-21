import assert from "node:assert/strict";
import { VaultRootNoteSnapshot } from "../../src/extension/vault/vaultSnapshot";
import {
  WorkspaceIndexBuildCancelled,
  type WorkspaceIndexBuildContext,
} from "../../src/extension/vault/workspaceIndexing";

function file(relativePath: string) {
  return { relativePath, uri: { toString: () => `custom://vault/${relativePath}` } };
}

type NoteFile = ReturnType<typeof file>;
type Uri = NoteFile["uri"];
type Context = WorkspaceIndexBuildContext<Uri>;
const encode = new TextEncoder();

function context(
  readFile: Context["readFile"],
  control: Partial<Pick<Context, "isCurrent" | "yieldNow">> = {}
): Context {
  return { generation: 1, isCurrent: () => true, yieldNow: async () => {}, readFile, ...control };
}

function build(entries: readonly [NoteFile, string][]): Promise<VaultRootNoteSnapshot<Uri>> {
  const contents = new Map(entries.map(([note, text]) => [note.uri, encode.encode(text)]));
  return VaultRootNoteSnapshot.build(entries.map(([note]) => note), context(async (uri) => {
    const bytes = contents.get(uri);
    if (!bytes) throw new Error("unreadable");
    return bytes;
  }));
}

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}

let failed = 0;
async function test(name: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
    console.log("  ✓ " + name);
  } catch (error) {
    failed++;
    console.error("  ✗ " + name, error);
  }
}

async function main(): Promise<void> {
  await test("a full build decodes UTF-8 and keeps exact keys and original URI tokens", async () => {
    const first = file("Caf%C3%A9.md");
    const caseVariant = file("caf%C3%A9.md");
    const literal = file("Café.md");
    const last = file("Caf%C3%A9.md");
    const unreadableDuplicate = file("Caf%C3%A9.md");
    const unreadable = file("unreadable.md");
    const bytes = new Map([
      [first.uri, encode.encode("first")],
      [caseVariant.uri, encode.encode("")],
      [literal.uri, Uint8Array.of(0x61, 0xff)],
      [last.uri, encode.encode("\uFEFFCafé 📝")],
    ]);
    const snapshot = await VaultRootNoteSnapshot.build(
      [first, caseVariant, literal, last, unreadableDuplicate, unreadable],
      context(async (uri) => {
        const contents = bytes.get(uri);
        if (!contents) throw new Error("unreadable");
        return contents;
      })
    );
    assert.deepEqual([...snapshot].map(({ input }) => input), [
      { path: "custom://vault/Caf%C3%A9.md", text: "Café 📝" },
      { path: "custom://vault/caf%C3%A9.md", text: "" },
      { path: "custom://vault/Café.md", text: "a�" },
    ]);
    const [encoded, lowercase, decoded] = snapshot;
    assert.equal(snapshot.get("custom://vault/Caf%C3%A9.md"), encoded);
    assert.equal(encoded.uri, last.uri);
    assert.equal(lowercase.uri, caseVariant.uri);
    assert.equal(decoded.uri, literal.uri);
    assert.equal(snapshot.get(unreadable.uri.toString()), undefined);
  });

  await test("full builds yield between batches of at most 32 reads and preserve input order", async () => {
    const files = Array.from({ length: 65 }, (_, index) => file(`note-${index}.md`));
    const reads = files.map(() => gate());
    const indexes = new Map(files.map(({ uri }, index) => [uri, index]));
    const started: number[] = [];
    let active = 0;
    const firstYield = gate();
    const secondYield = gate();
    const resume = gate();
    let yields = 0;
    const build = VaultRootNoteSnapshot.build(files, context(async (uri) => {
      const index = indexes.get(uri)!;
      started.push(index);
      active++;
      await reads[index].wait;
      active--;
      return encode.encode(`text ${index}`);
    }, {
      yieldNow: async () => {
        assert.equal(active, 0);
        yields++;
        if (yields === 1) {
          firstYield.open();
          await resume.wait;
        } else {
          secondYield.open();
        }
      },
    }));
    assert.equal(active, 32);
    for (let i = 31; i >= 0; i--) reads[i].open();
    await firstYield.wait;
    assert.equal(started.length, 32, "the next batch waits for the cooperative yield");
    resume.open();
    for (let i = 63; i >= 32; i--) reads[i].open();
    await secondYield.wait;
    assert.equal(started.length, 64);
    reads[64].open();
    const snapshot = await build;
    assert.equal(yields, 2);
    assert.deepEqual([...snapshot].map(({ uri }) => uri), files.map(({ uri }) => uri));
    assert.equal(snapshot.get(files[64].uri.toString())?.input.text, "text 64");
  });

  await test("a full build cancelled during a read or yield starts no later batch", async () => {
    const files = Array.from({ length: 33 }, (_, index) => file(`${index}.md`));
    for (const checkpoint of ["read", "yield", "rejected yield"]) {
      let current = true;
      let reads = 0;
      const held = gate();
      const release = gate();
      const result = VaultRootNoteSnapshot.build(files, context(async () => {
        reads++;
        if (checkpoint === "read") {
          held.open();
          await release.wait;
        }
        return encode.encode("note");
      }, {
        isCurrent: () => current,
        yieldNow: async () => {
          assert.notEqual(checkpoint, "read", "a cancelled batch never yields");
          held.open();
          await release.wait;
          if (checkpoint === "rejected yield") throw new Error("yield failed");
        },
      }));
      await held.wait;
      current = false;
      release.open();
      await assert.rejects(result, WorkspaceIndexBuildCancelled);
      assert.equal(reads, 32);
    }
  });

  await test("path patches delete first, read only changed notes and omit unreadable entries", async () => {
    const restored = file("Restored.md");
    const kept = file("Kept.md");
    const gone = file("Gone.md");
    const unreadable = file("Unreadable.md");
    const newNote = file("New.md");
    const replacement = file("Restored.md");
    const snapshot = await build([[restored, "old"], [kept, "kept"], [gone, "gone"], [unreadable, "old"]]);
    const reads: Uri[] = [];
    const patched = await snapshot.patch({
      mode: "paths",
      deleted: [restored, gone],
      changed: [replacement, newNote, unreadable],
    }, context(async (uri) => {
      reads.push(uri);
      if (uri === unreadable.uri) throw new Error("unreadable");
      return encode.encode(uri === replacement.uri ? "restored" : "new");
    }));
    assert.ok(patched);
    assert.deepEqual(reads.map(String), [replacement, newNote, unreadable].map(({ uri }) => String(uri)));
    assert.deepEqual([...patched].map(({ input }) => input.text), ["kept", "restored", "new"]);
    assert.equal(patched.get(restored.uri.toString())?.uri, replacement.uri);
    assert.equal(patched.get(kept.uri.toString()), snapshot.get(kept.uri.toString()));
    assert.equal(patched.get(gone.uri.toString()), undefined);
    assert.equal(patched.get(unreadable.uri.toString()), undefined);
    assert.deepEqual([...snapshot].map(({ input }) => input.text), ["old", "kept", "gone", "old"]);
  });

  await test("content patches replace a readable note without touching other entries", async () => {
    const a = file("A.md");
    const b = file("B.md");
    const editedA = file("A.md");
    const snapshot = await build([[a, "old A"], [b, "old B"]]);
    let reads = 0;
    const patched = await snapshot.patch({ mode: "content", changed: [editedA] }, context(async (uri) => {
      reads++;
      assert.equal(uri, editedA.uri);
      return encode.encode("new A");
    }));
    assert.ok(patched);
    assert.equal(reads, 1);
    assert.deepEqual([...patched].map(({ input }) => input.text), ["new A", "old B"]);
    assert.equal(patched.get(a.uri.toString())?.uri, editedA.uri);
    assert.equal(patched.get(b.uri.toString()), snapshot.get(b.uri.toString()));
    assert.equal(snapshot.get(a.uri.toString())?.input.text, "old A");
    assert.equal(snapshot.get(a.uri.toString())?.uri, a.uri);
  });

  await test("an incomplete content batch requests fallback without retaining earlier reads", async () => {
    const a = file("A.md");
    const b = file("B.md");
    const missing = file("Missing.md");
    const snapshot = await build([[a, "old A"], [b, "old B"]]);
    for (const changed of [missing, b]) {
      const reads: string[] = [];
      const result = await snapshot.patch({ mode: "content", changed: [a, changed] }, context(async (uri) => {
        reads.push(String(uri));
        if (uri === b.uri) throw new Error("unreadable");
        return encode.encode("new A");
      }));
      assert.equal(result, undefined);
      assert.deepEqual(reads, changed === b ? [String(a.uri), String(b.uri)] : [String(a.uri)]);
      assert.deepEqual([...snapshot].map(({ input }) => input.text), ["old A", "old B"]);
    }
  });

  await test("a content read that fails after cancellation does not request fallback", async () => {
    const note = file("A.md");
    const snapshot = await build([[note, "old"]]);
    let current = true;
    const result = snapshot.patch({ mode: "content", changed: [note] }, context(async () => {
      current = false;
      throw new Error("unreadable");
    }, { isCurrent: () => current }));
    await assert.rejects(result, WorkspaceIndexBuildCancelled);
    assert.equal(snapshot.get(note.uri.toString())?.input.text, "old");
  });

  await test("a successful path read that finishes after cancellation cannot replace the snapshot", async () => {
    const note = file("New.md");
    const empty = VaultRootNoteSnapshot.empty<Uri>();
    let current = true;
    const result = empty.patch({ mode: "paths", deleted: [], changed: [note] }, context(async () => {
      current = false;
      return encode.encode("new");
    }, { isCurrent: () => current }));
    await assert.rejects(result, WorkspaceIndexBuildCancelled);
    assert.deepEqual([...empty], []);
  });

  await test("empty builds and delete-only patches respect currentness without reading", async () => {
    const note = file("A.md");
    const snapshot = await build([[note, "old"]]);
    let current = true;
    const noReads = context(async () => assert.fail("there are no notes to read"), { isCurrent: () => current });
    const patch = { mode: "paths", deleted: [note], changed: [] } as const;
    const empty = VaultRootNoteSnapshot.empty<Uri>();
    assert.equal(empty.get(note.uri.toString()), undefined);
    assert.deepEqual([...(await VaultRootNoteSnapshot.build([], noReads))], []);
    const deleted = await snapshot.patch(patch, noReads);
    assert.ok(deleted);
    assert.deepEqual([...deleted], []);
    current = false;
    await assert.rejects(VaultRootNoteSnapshot.build([], noReads), WorkspaceIndexBuildCancelled);
    await assert.rejects(snapshot.patch(patch, noReads), WorkspaceIndexBuildCancelled);
    await assert.rejects(empty.patch({ mode: "content", changed: [] }, noReads), WorkspaceIndexBuildCancelled);
    assert.equal(snapshot.get(note.uri.toString())?.input.text, "old");
  });

  if (failed > 0) throw new Error(`${failed} vault snapshot test(s) failed`);
}

const timeout = setTimeout(() => {
  console.error("  ✗ Vault root note snapshot tests did not complete");
  process.exitCode = 1;
}, 5000);
void main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => clearTimeout(timeout));
