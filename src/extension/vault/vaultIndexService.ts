// Vault Index · thin VS Code adapter (MAY import vscode).
//
// Publication ordering and queries live in vaultPublication.ts; WorkspaceIndex
// owns scanning and watching. This adapter wires up root note snapshots and
// converts VS Code query arguments to opaque URI strings.
// Typical use:
//   const svc = new VaultIndexService();
//   await svc.initialize();
//   context.subscriptions.push(svc);
//   const uri = svc.resolveLinkUri("Some Note");

import * as vscode from "vscode";
import type { NoteEntry } from "./vaultIndex";
import { VaultPublication } from "./vaultPublication";
import type { VaultData } from "../../shared/protocol";
import { waitForVaultBuildGate } from "./vaultBuildGate";
import { VaultRootNoteSnapshot } from "./vaultSnapshot";
import type {
  WorkspaceIndex,
  WorkspaceIndexDisposable,
  WorkspaceIndexHandle,
} from "./workspaceIndexing";
import { createVscodeWorkspaceIndex } from "./workspaceIndexHost";

const MD_GLOB = "**/*.{md,markdown}";
const REBUILD_DEBOUNCE_MS = 50;
type VaultRootSnapshot = VaultRootNoteSnapshot<vscode.Uri>;

export class VaultIndexService implements vscode.Disposable {
  private readonly index: WorkspaceIndex<vscode.Uri>;
  private readonly ownsIndex: boolean;
  private readonly handle: WorkspaceIndexHandle<VaultRootSnapshot, vscode.Uri>;
  private readonly publication: VaultPublication<vscode.Uri>;
  private readonly refreshSub: WorkspaceIndexDisposable;

  /** Fires after every publication so views can refresh (e.g. push
   *  fresh autocomplete data to webviews). */
  private readonly _onDidChange = new vscode.EventEmitter<void>();
  readonly onDidChange = this._onDidChange.event;

  constructor(index?: WorkspaceIndex<vscode.Uri>) {
    this.index = index ?? createVscodeWorkspaceIndex();
    this.ownsIndex = index === undefined;
    this.handle = this.index.register<VaultRootSnapshot>({
      kind: "note",
      include: MD_GLOB,
      debounceMs: REBUILD_DEBOUNCE_MS,
      watchContent: true,
      notReady: VaultRootNoteSnapshot.empty,
      build: async (_root, files, context) => {
        await waitForVaultBuildGate(process.env.FLINTMARK_TEST_VAULT_BUILD_GATE);
        return VaultRootNoteSnapshot.build(files, context);
      },
      patchSnapshot: (_root, snapshot, patch, context) => snapshot.patch(patch, context),
    });
    this.publication = new VaultPublication({
      snapshot: (root) => this.handle.snapshot(root),
      snapshots: () => this.handle.snapshots().map(({ snapshot }) => snapshot),
      requestRefresh: (root, reason) => this.handle.requestRefresh(root, reason, true),
    }, {
      onDidChange: () => this._onDidChange.fire(),
      onError: (error) => console.error("[ofm] vault index rebuild failed", error),
    });
    this.refreshSub = this.handle.onDidRefresh((event) => {
      if (event.mode === "content") {
        this.publication.refreshContent(event.root, event.changedUris.map((uri) => uri.toString()));
      } else this.publication.requestRebuild();
    });
  }

  /** Scan the workspace and start watching. Safe to await once at activation. */
  async initialize(): Promise<void> {
    await this.index.initialize();
    await this.publication.waitForCurrentBuild();
  }

  // ----- queries (delegate straight to the pure core) --------------------

  getAllNotes(): NoteEntry[] {
    return this.publication.getAllNotes();
  }
  getBacklinks(uri: vscode.Uri): string[] {
    return this.publication.getBacklinks(uri.toString());
  }
  getOutgoingLinks(uri: vscode.Uri): string[] {
    return this.publication.getOutgoingLinks(uri.toString());
  }
  getUnresolvedLinks(uri: vscode.Uri): string[] {
    return this.publication.getUnresolvedLinks(uri.toString());
  }
  getTagged(tag: string): string[] {
    return this.publication.getTagged(tag);
  }
  getAllTags(): string[] {
    return this.publication.getAllTags();
  }

  /** Compact data for webview autocomplete: deduped note names + all tags. */
  getVaultData(): VaultData {
    return this.publication.getVaultData();
  }

  /** Resolve a wikilink target name → Note path string, or null. */
  resolveLink(name: string): string | null {
    return this.publication.resolveLink(name);
  }

  /** Resolve a wikilink target name → openable Uri, or undefined. */
  resolveLinkUri(name: string): vscode.Uri | undefined {
    return this.publication.resolveLinkUri(name);
  }

  dispose(): void {
    this.publication.dispose();
    this.refreshSub.dispose();
    this.handle.dispose();
    this._onDidChange.dispose();
    if (this.ownsIndex) this.index.dispose();
  }
}
