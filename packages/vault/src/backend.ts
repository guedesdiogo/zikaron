// Where the vault lives (ADR-0005): one interface, with GitHub as its first adapter. Another backend
// is one more class behind the same interface, picked by configuration.

/** A file of the vault at one commit. */
export interface VaultFile {
  path: string;
  content: string;
  /** Git's blob SHA of the content. */
  blobSha: string;
}

/**
 * The file only a recovery of the server's database writes (#98): a hidden folder, so it never
 * enters the working copy. A new blob here tells the sync that its database went back.
 */
export const MARKER_PATH = ".zikaron/recovery";

export interface VaultSnapshot {
  commit: string;
  files: VaultFile[];
  /** The blob SHA of `MARKER_PATH` at this commit, when the tree has it. */
  marker?: string;
}

/** A file a diff added or changed (`content`), or removed (`content: null`). */
export interface FileChange {
  path: string;
  content: string | null;
  blobSha?: string;
}

export interface VaultDiff {
  from: string;
  to: string;
  changes: FileChange[];
  /** The blob SHA of a new version of `MARKER_PATH`, only when the diff lists one. */
  marker?: string;
}

export interface CommitRequest {
  branch: string;
  /** The head the commit must land on: if the branch moved, the commit is refused. */
  expectedHead: string;
  headline: string;
  /** Trailers go here, such as `Kelpie-Agent: <agent-id>` (ADR-0016). */
  body?: string;
  /** Text, written as UTF-8, or a binary file's bytes, such as a skill's font (ADR-0058 §5). */
  writes: readonly { path: string; content: string | Uint8Array }[];
  deletions: readonly string[];
}

/**
 * A commit landed, or the branch moved (`stale`: sync and try again), or GitHub refused this change
 * itself (`refused`: trying it again would fail the same way). Transport failures throw.
 */
export type CommitOutcome =
  | { kind: "committed"; commit: string }
  | { kind: "stale" }
  | { kind: "refused"; reason: string };

export interface VaultBackend {
  defaultBranch(): Promise<string>;
  /** The branch's head commit, or null when the branch doesn't exist. */
  branchHead(branch: string): Promise<string | null>;
  /** The vault's text files at a commit. */
  snapshot(commit: string): Promise<VaultSnapshot>;
  /**
   * What changed from one commit to a later one. `"rewritten"` when `to` doesn't descend from
   * `from` (a force-push, or `from` no longer exists), and null when the diff is too large to list:
   * the caller takes a snapshot for both.
   */
  diff(from: string, to: string): Promise<VaultDiff | "rewritten" | null>;
  commit(request: CommitRequest): Promise<CommitOutcome>;
}

/** The files the Context Store keeps: Markdown, outside hidden folders such as `.obsidian/`. */
export function isVaultText(path: string): boolean {
  return path.endsWith(".md") && !path.split("/").some((segment) => segment.startsWith("."));
}
