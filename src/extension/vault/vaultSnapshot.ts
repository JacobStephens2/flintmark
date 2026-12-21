import type { NoteInput } from "./vaultIndex";
import { mapInCooperativeBatches } from "./cooperativeBatches";
import {
  WorkspaceIndexBuildCancelled,
  type WorkspaceIndexBuildContext,
  type WorkspaceIndexFile,
  type WorkspaceIndexPatch,
  type WorkspaceIndexUri,
} from "./workspaceIndexing";

const READ_CONCURRENCY = 32;
const decoder = new TextDecoder();
type NoteUri = Pick<WorkspaceIndexUri, "toString">;

export interface NoteSnapshotEntry<TUri> {
  readonly input: Readonly<NoteInput>;
  readonly uri: TUri;
}

/** Readable notes in insertion order, keyed by their exact URI strings. */
export interface NoteSnapshot<TUri> extends Iterable<NoteSnapshotEntry<TUri>> {
  get(key: string): NoteSnapshotEntry<TUri> | undefined;
}

export class VaultRootNoteSnapshot<TUri extends NoteUri> implements NoteSnapshot<TUri> {
  readonly #notes: ReadonlyMap<string, NoteSnapshotEntry<TUri>>;

  private constructor(notes: Map<string, NoteSnapshotEntry<TUri>>) {
    this.#notes = notes;
  }

  static empty<TUri extends NoteUri>(): VaultRootNoteSnapshot<TUri> {
    return new VaultRootNoteSnapshot<TUri>(new Map());
  }

  static async build<TUri extends NoteUri>(
    files: readonly WorkspaceIndexFile<TUri>[],
    context: WorkspaceIndexBuildContext<TUri>
  ): Promise<VaultRootNoteSnapshot<TUri>> {
    assertCurrent(context);
    const results = await mapInCooperativeBatches(files, READ_CONCURRENCY, async ({ uri }) => {
      const text = await readNoteText(uri, context);
      return text === undefined ? undefined : noteEntry(uri.toString(), text, uri);
    }, {
      assertCurrent: () => assertCurrent(context),
      // Keep a macrotask boundary even when all reads hit a hot cache.
      yieldNow: async () => {
        try {
          await context.yieldNow();
        } finally {
          assertCurrent(context);
        }
      },
    });
    assertCurrent(context);

    const notes = new Map<string, NoteSnapshotEntry<TUri>>();
    for (const entry of results) {
      if (entry) notes.set(entry.input.path, entry);
    }
    return new VaultRootNoteSnapshot(notes);
  }

  get(key: string): NoteSnapshotEntry<TUri> | undefined {
    return this.#notes.get(key);
  }

  [Symbol.iterator](): IterableIterator<NoteSnapshotEntry<TUri>> {
    return this.#notes.values();
  }

  /** Read only changed notes. An incomplete content patch requests a full scan. */
  async patch(
    patch: WorkspaceIndexPatch<TUri>,
    context: WorkspaceIndexBuildContext<TUri>
  ): Promise<VaultRootNoteSnapshot<TUri> | undefined> {
    assertCurrent(context);
    const notes = new Map(this.#notes);
    if (patch.mode === "paths") {
      for (const { uri } of patch.deleted) notes.delete(uri.toString());
    }
    for (const { uri } of patch.changed) {
      const key = uri.toString();
      if (patch.mode === "content" && !notes.has(key)) return undefined;
      const text = await readNoteText(uri, context);
      assertCurrent(context);
      if (text === undefined) {
        if (patch.mode === "content") return undefined;
        notes.delete(key);
      } else {
        notes.set(key, noteEntry(key, text, uri));
      }
    }
    assertCurrent(context);
    return new VaultRootNoteSnapshot(notes);
  }
}

function assertCurrent(context: Pick<WorkspaceIndexBuildContext<unknown>, "isCurrent">): void {
  if (!context.isCurrent()) throw new WorkspaceIndexBuildCancelled();
}

async function readNoteText<TUri>(
  uri: TUri,
  context: WorkspaceIndexBuildContext<TUri>
): Promise<string | undefined> {
  try {
    return decoder.decode(await context.readFile(uri));
  } catch {
    // The note may have disappeared since discovery.
    return undefined;
  }
}

function noteEntry<TUri>(key: string, text: string, uri: TUri): NoteSnapshotEntry<TUri> {
  return Object.freeze({ input: Object.freeze({ path: key, text }), uri });
}
