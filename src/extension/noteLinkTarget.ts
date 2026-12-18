/** Decode a local note target once, keeping glob characters literal. */
export function noteLinkTarget(target: string): string {
  const path = target.split("|")[0].split("#")[0].split("^")[0].trim();
  try {
    return decodeURIComponent(path).replace(/\\/g, "/");
  } catch {
    return path.replace(/\\/g, "/");
  }
}

/** Extensionless wikilinks support both note extensions without doubling .md. */
export function noteLinkCandidates(target: string): string[] {
  if (!target) return [];
  return /\.(md|markdown)$/i.test(target) ? [target] : [target + ".md", target + ".markdown"];
}

export interface WorkspacePath {
  readonly scheme: string;
  readonly authority?: string;
  readonly path: string;
}

/** True when `candidate` is `root` or a path-segment descendant of it.
 *  `..` is resolved first so a prefix match cannot hide an escape. File-scheme
 *  drive letters compare case-insensitively; the rest of the path does not. */
export function staysInWorkspace(root: WorkspacePath, candidate: WorkspacePath): boolean {
  if (root.scheme.toLowerCase() !== candidate.scheme.toLowerCase()) return false;
  if ((root.authority ?? "").toLowerCase() !== (candidate.authority ?? "").toLowerCase()) return false;
  const rootPath = lexicalPath(root.scheme, root.path);
  const candidatePath = lexicalPath(candidate.scheme, candidate.path);
  if (!rootPath || !candidatePath) return false;
  if (candidatePath === rootPath) return true;
  const prefix = rootPath === "/" ? "/" : `${rootPath}/`;
  return candidatePath.startsWith(prefix);
}

/** Collapse `.` and `..`. Undefined means the path climbed above its root. */
function lexicalPath(scheme: string, path: string): string | undefined {
  const slashed = path.replace(/\\/g, "/");
  const absolute = slashed.startsWith("/") || /^[A-Za-z]:(?:\/|$)/.test(slashed);
  const parts: string[] = [];
  for (const segment of slashed.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return undefined;
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  const body = parts.join("/");
  let normalized = absolute ? (body ? `/${body}` : "/") : body;
  if (!normalized) return undefined;
  if (scheme.toLowerCase() === "file") {
    normalized = normalized.replace(
      /^(\/?)([A-Za-z]):(?=\/|$)/,
      (_, slash: string, drive: string) => `${slash}${drive.toLowerCase()}:`,
    );
  }
  return normalized;
}
