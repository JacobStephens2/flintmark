import { collab, getSyncedVersion, receiveUpdates, sendableUpdates } from "@codemirror/collab";
import { Annotation, Transaction, type EditorState } from "@codemirror/state";
import { decodeUpdates, encodeUpdates } from "../shared/collaboration";
import type { HostMsg, WebviewMsg } from "../shared/protocol";

interface PeerAdapter {
  getEditor(): { readonly state: EditorState; dispatch(transaction: Transaction): void } | null;
  post(message: WebviewMsg): void;
}

type SessionVersions = Pick<Extract<HostMsg, { type: "init" }>, "version" | "syncVersion">;
type SynchronizationMessage = Extract<HostMsg, { type: "syncUpdates" | "applyEdit" | "replaceAll" | "flush" }>;
type HistoryIntent = "requestUndo" | "requestRedo";

// Keep host changes from echoing back to the TextDocument authority (ADR-0002).
const hostOrigin = Annotation.define<boolean>();

export function createLivePreviewPeerSynchronization({ getEditor, post }: PeerAdapter) {
  let hostVersion = 0;
  const pendingHistory: HistoryIntent[] = [];

  function drainHistory(pendingUpdates: number): void {
    // Native history must see the acknowledged edits in the TextDocument.
    if (pendingUpdates) return;
    for (const type of pendingHistory.splice(0)) post({ type });
  }

  function flushUpdates(): void {
    const editor = getEditor();
    if (!editor) return;
    const updates = sendableUpdates(editor.state);

    // Post cumulative batches immediately. The authority deduplicates them,
    // and a panel can close before the host acknowledges its earlier edits.
    if (updates.length) {
      post({
        type: "edit",
        version: hostVersion,
        syncVersion: getSyncedVersion(editor.state),
        updates: encodeUpdates(updates),
      });
    }
    drainHistory(updates.length);
  }

  return {
    beginSession({ version, syncVersion }: SessionVersions) {
      hostVersion = version;
      pendingHistory.length = 0;
      return collab({ startVersion: syncVersion });
    },
    observeEditorUpdate(update: { docChanged: boolean; transactions: readonly Transaction[] }): void {
      if (!update.docChanged) return;
      // Eligibility is per transaction, with the document-change gate on the batch.
      for (const transaction of update.transactions) {
        if (!transaction.annotation(hostOrigin) && !transaction.annotation(Transaction.remote)) {
          flushUpdates();
        }
      }
    },
    receive(message: SynchronizationMessage): void {
      if (message.type === "flush") {
        // The host's ordered channel sees this receipt after the pending edits.
        flushUpdates();
        post({ type: "flushed", requestId: message.requestId });
        return;
      }

      const editor = getEditor();
      if (!editor) return;

      if (message.type === "syncUpdates") {
        editor.dispatch(receiveUpdates(editor.state, decodeUpdates(message.updates)));
        hostVersion = message.version;
        drainHistory(sendableUpdates(editor.state).length);
        return;
      }

      hostVersion = message.version;
      const changes = message.type === "applyEdit"
        ? message.changes
        : { from: 0, to: editor.state.doc.length, insert: message.text };
      editor.dispatch(editor.state.update({
        changes,
        annotations: [hostOrigin.of(true), Transaction.remote.of(true)],
      }));
    },
    requestSave(): void {
      flushUpdates();
      post({ type: "requestSave" });
    },
    requestHistory(type: HistoryIntent): void {
      pendingHistory.push(type);
      flushUpdates();
    },
  };
}
