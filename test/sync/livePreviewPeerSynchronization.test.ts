import assert from "node:assert/strict";
import { ChangeSet, EditorState, type Transaction, type TransactionSpec } from "@codemirror/state";
import { receiveUpdates } from "@codemirror/collab";
import { CollaborationAuthority, decodeUpdates, encodeUpdates } from "../../src/shared/collaboration";
import type { WebviewMsg } from "../../src/shared/protocol";
import { createLivePreviewPeerSynchronization } from "../../src/webview/livePreviewPeerSynchronization";

function test(name: string, fn: () => void): void {
  fn();
  console.log(`  ✓ ${name}`);
}

function createPeer() {
  let state: EditorState | null = null;
  const posts: WebviewMsg[] = [];
  const peer = createLivePreviewPeerSynchronization({
    getEditor: () => state && {
      get state() {
        return currentState();
      },
      dispatch,
    },
    post: (message) => posts.push(message),
  });

  function currentState(): EditorState {
    assert.ok(state, "mount an editor before dispatching");
    return state;
  }

  function dispatch(...transactions: Transaction[]): void {
    const changes = transactions.reduce(
      (batch, transaction) => batch.compose(transaction.changes),
      ChangeSet.empty(currentState().doc.length),
    );
    state = transactions[transactions.length - 1]?.state ?? currentState();
    peer.observeEditorUpdate({
      docChanged: !changes.empty,
      transactions,
    });
  }

  return {
    peer,
    posts,
    mount(doc: string, version: number, syncVersion: number): void {
      state = null;
      state = EditorState.create({ doc, extensions: peer.beginSession({ version, syncVersion }) });
    },
    update(spec: TransactionSpec): void {
      dispatch(currentState().update(spec));
    },
    text: () => currentState().doc.toString(),
    dispatch,
    currentState,
  };
}

type EditMessage = Extract<WebviewMsg, { type: "edit" }>;

function edit(message: WebviewMsg): EditMessage {
  assert.ok(message?.type === "edit", "expected an edit message");
  return message;
}

test("each local edit immediately posts the cumulative unconfirmed batch with both version bases", () => {
  const preview = createPeer();
  preview.mount("ab", 41, 7);

  preview.update({ changes: { from: 1, insert: "x" } });
  const { clientID } = edit(preview.posts[0]).updates[0];
  const first = { clientID, changes: [1, [0, "x"], 1] };
  assert.deepEqual(preview.posts, [
    { type: "edit", version: 41, syncVersion: 7, updates: [first] },
  ]);

  preview.update({ changes: { from: 2, insert: "y" } });
  assert.equal(preview.text(), "axyb");
  assert.deepEqual(preview.posts, [
    { type: "edit", version: 41, syncVersion: 7, updates: [first] },
    {
      type: "edit", version: 41, syncVersion: 7,
      updates: [first, { clientID, changes: [2, [0, "y"], 1] }],
    },
  ]);
});

test("history waits through partial and foreign updates and is released once in request order", () => {
  const { peer, posts, mount, update, text } = createPeer();
  mount("ab", 41, 7);
  update({ changes: { from: 1, insert: "x" } });
  update({ changes: { from: 2, insert: "y" } });
  const batch = edit(posts[1]);
  const [first, second] = batch.updates;
  posts.length = 0;

  peer.requestHistory("requestUndo");
  peer.requestHistory("requestRedo");
  peer.requestHistory("requestUndo");
  assert.deepEqual(posts, [batch, batch, batch]);
  posts.length = 0;

  peer.receive({ type: "syncUpdates", version: 42, updates: [first] });
  assert.equal(text(), "axyb");
  assert.deepEqual(posts, []);
  peer.receive({
    type: "syncUpdates", version: 43,
    updates: [{ clientID: "host", changes: [[0, "H"], 3] }],
  });
  assert.equal(text(), "Haxyb");
  assert.deepEqual(posts, []);

  peer.receive({
    type: "syncUpdates", version: 44,
    updates: [{ clientID: second.clientID, changes: [3, [0, "y"], 1] }],
  });
  peer.receive({ type: "syncUpdates", version: 44, updates: [] });
  assert.equal(text(), "Haxyb");
  assert.deepEqual(posts, [
    { type: "requestUndo" },
    { type: "requestRedo" },
    { type: "requestUndo" },
  ]);
  posts.length = 0;

  peer.requestHistory("requestRedo");
  assert.deepEqual(posts, [{ type: "requestRedo" }]);
  update({ changes: { from: 5, insert: "!" } });
  assert.deepEqual(posts[1], {
    type: "edit", version: 44, syncVersion: 10,
    updates: [{ clientID: second.clientID, changes: [5, [0, "!"]] }],
  });
});

test("Save and Save barrier receipts each follow the outstanding edit batch", () => {
  const { peer, posts, mount, update } = createPeer();
  mount("ab", 41, 7);
  update({ changes: { from: 2, insert: "!" } });
  const batch = edit(posts[0]);
  posts.length = 0;

  peer.requestSave();
  peer.receive({ type: "flush", requestId: 83 });
  assert.deepEqual(posts, [
    batch,
    { type: "requestSave" },
    batch,
    { type: "flushed", requestId: 83 },
  ]);
  posts.length = 0;

  peer.receive({ type: "syncUpdates", version: 42, updates: batch.updates });
  peer.receive({ type: "flush", requestId: 84 });
  assert.deepEqual(posts, [{ type: "flushed", requestId: 84 }]);
});

test("before mounting, text updates are ignored and Save and flush still reply", () => {
  const { peer, posts, mount, text } = createPeer();
  peer.receive({
    type: "syncUpdates", version: 1,
    updates: [{ clientID: "host", changes: [[0, "early"]] }],
  });
  peer.receive({
    type: "applyEdit", version: 2, origin: "host",
    changes: [{ from: 0, to: 0, insert: "early incremental" }],
  });
  peer.receive({ type: "replaceAll", version: 3, text: "early replacement" });
  peer.requestSave();
  peer.receive({ type: "flush", requestId: 85 });
  assert.deepEqual(posts, [{ type: "requestSave" }, { type: "flushed", requestId: 85 }]);

  mount("snapshot", 41, 7);
  assert.equal(text(), "snapshot");
});

test("mounted legacy edits and replacements update the text without posting an edit from their dispatch", () => {
  const { peer, posts, mount, text } = createPeer();
  mount("ab", 41, 7);
  peer.receive({
    type: "applyEdit", version: 42, origin: "host",
    changes: [{ from: 1, to: 2, insert: "c" }],
  });
  assert.equal(text(), "ac");
  assert.deepEqual(posts, []);
  peer.receive({ type: "replaceAll", version: 43, text: "new\ntext" });
  assert.equal(text(), "new\ntext");
  assert.deepEqual(posts, []);
});

test("reinit uses the new snapshot and versions and forgets the previous session's deferred history", () => {
  const { peer, posts, mount, update, text } = createPeer();
  mount("ab", 41, 7);
  update({ changes: { from: 2, insert: "old" } });
  peer.requestHistory("requestUndo");
  peer.requestHistory("requestRedo");
  posts.length = 0;

  mount("fresh", 68, 12);
  assert.equal(text(), "fresh");
  update({ changes: { from: 5, insert: "!" } });
  const { clientID } = edit(posts[0]).updates[0];
  const batch: EditMessage = {
    type: "edit", version: 68, syncVersion: 12,
    updates: [{ clientID, changes: [5, [0, "!"]] }],
  };
  assert.deepEqual(posts, [batch]);

  peer.receive({ type: "syncUpdates", version: 69, updates: batch.updates });
  assert.equal(text(), "fresh!");
  assert.deepEqual(posts, [batch]);
});

test("a mixed editor update posts the final batch for each eligible transaction", () => {
  const { posts, mount, update, text, currentState, dispatch } = createPeer();
  mount("ab", 41, 7);
  update({ selection: { anchor: 1 } });
  assert.deepEqual(posts, []);

  const remote = receiveUpdates(currentState(), decodeUpdates([
    { clientID: "host", changes: [[0, "H"], 2] },
  ]));
  const local = remote.state.update({ changes: { from: 2, insert: "x" } });
  const selection = local.state.update({ selection: { anchor: 2 } });
  dispatch(remote, local, selection);

  assert.equal(text(), "Haxb");
  const { clientID } = edit(posts[0]).updates[0];
  const batch: EditMessage = {
    type: "edit", version: 41, syncVersion: 8,
    updates: [{ clientID, changes: [2, [0, "x"], 1] }],
  };
  assert.deepEqual(posts, [batch, batch]);
});

test("an editor update whose changes cancel posts no edits", () => {
  const { mount, currentState, dispatch, posts } = createPeer();
  mount("ab", 41, 7);
  const insert = currentState().update({ changes: { from: 1, insert: "x" } });
  const remove = insert.state.update({ changes: { from: 1, to: 2 } });
  dispatch(insert, remove);
  assert.deepEqual(posts, []);
});

test("eager overlapping batches survive panel closure without duplicated edits", () => {
  const initial = "start\n";
  const authority = new CollaborationAuthority(initial, false);
  const previews = [createPeer(), createPeer()];
  const messages: EditMessage[] = [];
  for (const preview of previews) preview.mount(initial, 41, 0);

  for (let i = 0; i < 40; i++) {
    for (const [index, preview] of previews.entries()) {
      const label = index === 0 ? "A" : "B";
      preview.update({ changes: { from: preview.text().length, insert: `${label}${i} ` } });
      assert.equal(preview.posts.length, 1);
      messages.push(edit(preview.posts[0]));
      preview.posts.length = 0;
    }
  }

  // The previews can now close. The authority already has every posted batch.
  for (const message of messages) {
    authority.commit(authority.prepare(message.syncVersion, decodeUpdates(message.updates)));
  }
  const expected = authority.doc.toString();
  assert.equal(authority.version, 80);
  for (let i = 0; i < 40; i++) {
    for (const label of ["A", "B"]) assert.equal(expected.split(`${label}${i} `).length - 1, 1);
  }

  const updates = encodeUpdates(authority.updates);
  for (const preview of previews) {
    preview.peer.receive({ type: "syncUpdates", version: 121, updates });
    assert.equal(preview.text(), expected);
    assert.deepEqual(preview.posts, []);
  }
});
