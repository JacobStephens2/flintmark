import type { WorkspaceIndexBuildContext } from "../../src/extension/vault/workspaceIndexing";

type BuildControl<TUri> = Pick<WorkspaceIndexBuildContext<TUri>, "isCurrent" | "yieldNow">;

export function buildContext<TUri>(
  readFile: WorkspaceIndexBuildContext<TUri>["readFile"],
  control: Partial<BuildControl<TUri>> = {}
): WorkspaceIndexBuildContext<TUri> {
  return { generation: 1, isCurrent: () => true, yieldNow: async () => {}, readFile, ...control };
}

export function noteBuildContext<TUri>(
  notes: Iterable<readonly [TUri, string]>
): WorkspaceIndexBuildContext<TUri> {
  const encoder = new TextEncoder();
  const contents = new Map(Array.from(notes, ([uri, text]) => [uri, encoder.encode(text)]));
  return buildContext<TUri>(async (uri) => {
    const bytes = contents.get(uri);
    if (!bytes) throw new Error("unreadable");
    return bytes;
  });
}
