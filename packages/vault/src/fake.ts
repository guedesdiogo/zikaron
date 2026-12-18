import type {
  CommitOutcome,
  CommitRequest,
  FileChange,
  VaultBackend,
  VaultDiff,
  VaultFile,
  VaultSnapshot,
  VaultTree,
} from "./backend.ts";
import { isVaultText, MARKER_PATH, READ_LIMIT } from "./backend.ts";
import { gitBlobSha } from "./blob-sha.ts";

interface Commit {
  parent: string | null;
  files: Map<string, string>;
}

/** An in-memory git repository behind the vault interface, for tests. */
export class FakeVaultBackend implements VaultBackend {
  readonly #commits = new Map<string, Commit>();
  readonly #branches = new Map<string, string>();
  /** Every commit request Kelpie made, accepted or not. */
  readonly commitRequests: CommitRequest[] = [];
  /** A diff with this many changes or more answers null, as GitHub's compare does past 300 files. */
  diffLimit = Number.POSITIVE_INFINITY;
  #count = 0;

  constructor(files: Record<string, string> = {}) {
    this.#branches.set("main", this.#add(null, new Map(Object.entries(files))));
  }

  #add(parent: string | null, files: Map<string, string>): string {
    this.#count += 1;
    const sha = this.#count.toString(16).padStart(40, "0");
    this.#commits.set(sha, { parent, files });
    return sha;
  }

  #commit(sha: string): Commit {
    const commit = this.#commits.get(sha);
    if (!commit) throw new Error(`no commit ${sha}`);
    return commit;
  }

  /** An edit made outside Kelpie, such as the owner's in Obsidian: a commit straight on a branch. */
  push(changes: Record<string, string | null>, branch = "main"): string {
    const head = this.#branches.get(branch);
    if (head === undefined) throw new Error(`no branch ${branch}`);
    const files = new Map(this.#commit(head).files);
    for (const [path, content] of Object.entries(changes)) {
      if (content === null) files.delete(path);
      else files.set(path, content);
    }
    const sha = this.#add(head, files);
    this.#branches.set(branch, sha);
    return sha;
  }

  /**
   * A rewritten history, as `git filter-repo` and a force-push leave it: the branch moves to a new
   * root commit with these files, which descends from nothing Kelpie has seen.
   */
  forcePush(files: Record<string, string>, branch = "main"): string {
    const sha = this.#add(null, new Map(Object.entries(files)));
    this.#branches.set(branch, sha);
    return sha;
  }

  /** The branches, in creation order. */
  branches(): string[] {
    return [...this.#branches.keys()];
  }

  /** The files at a branch's head. */
  files(branch = "main"): Record<string, string> {
    return Object.fromEntries(this.#commit(this.#branches.get(branch) ?? "").files);
  }

  async defaultBranch(): Promise<string> {
    return "main";
  }

  async branchHead(branch: string): Promise<string | null> {
    return this.#branches.get(branch) ?? null;
  }

  async snapshot(commit: string): Promise<VaultSnapshot> {
    const { entries, marker } = await this.tree(commit);
    const files: VaultFile[] = [];
    for (let start = 0; start < entries.length; start += READ_LIMIT) {
      files.push(...(await this.read(commit, entries.slice(start, start + READ_LIMIT))));
    }
    return { commit, files, ...(marker === undefined ? {} : { marker }) };
  }

  async tree(commit: string): Promise<VaultTree> {
    const all = this.#commit(commit).files;
    const entries = await Promise.all(
      [...all]
        .filter(([path]) => isVaultText(path))
        .map(async ([path, content]) => ({ path, blobSha: await gitBlobSha(content) })),
    );
    const marker = all.get(MARKER_PATH);
    return {
      commit,
      entries,
      ...(marker === undefined ? {} : { marker: await gitBlobSha(marker) }),
    };
  }

  async read(
    commit: string,
    entries: readonly { path: string; blobSha: string }[],
  ): Promise<VaultFile[]> {
    if (entries.length > READ_LIMIT) throw new Error(`a read takes at most ${READ_LIMIT} entries`);
    const files = this.#commit(commit).files;
    return entries.map(({ path, blobSha }) => {
      const content = files.get(path);
      // As GitHub answers a listed path with no object.
      if (content === undefined) throw new Error(`no file ${path} at ${commit}`);
      return { path, content, blobSha };
    });
  }

  /**
   * Drops a commit no branch reaches, as GitHub's garbage collection does after a force-push
   * (#173). It refuses a branch's head and another commit's parent, which a branch still reaches.
   */
  prune(commit: string): void {
    this.#commit(commit);
    if ([...this.#branches.values()].includes(commit)) {
      throw new Error(`commit ${commit} is a branch's head`);
    }
    if ([...this.#commits.values()].some(({ parent }) => parent === commit)) {
      throw new Error(`commit ${commit} is another commit's parent`);
    }
    this.#commits.delete(commit);
  }

  async diff(from: string, to: string): Promise<VaultDiff | "rewritten" | null> {
    let cursor: string | null = to;
    while (cursor !== null && cursor !== from) cursor = this.#commit(cursor).parent;
    if (cursor === null) return "rewritten";
    const before = this.#commit(from).files;
    const after = this.#commit(to).files;
    const changes: FileChange[] = [];
    for (const path of new Set([...before.keys(), ...after.keys()])) {
      if (!isVaultText(path) || before.get(path) === after.get(path)) continue;
      const content = after.get(path);
      changes.push(
        content === undefined
          ? { path, content: null }
          : { path, content, blobSha: await gitBlobSha(content) },
      );
    }
    if (changes.length >= this.diffLimit) return null;
    const marker = after.get(MARKER_PATH);
    return {
      from,
      to,
      changes: changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
      ...(marker === undefined || marker === before.get(MARKER_PATH)
        ? {}
        : { marker: await gitBlobSha(marker) }),
    };
  }

  async commit(request: CommitRequest): Promise<CommitOutcome> {
    this.commitRequests.push(request);
    const head = this.#branches.get(request.branch);
    if (head !== request.expectedHead) return { kind: "stale" };
    const files = new Map(this.#commit(head).files);
    // A binary file is kept as one character per byte, so a test reads it back as a string.
    for (const { path, content } of request.writes) {
      files.set(path, typeof content === "string" ? content : String.fromCharCode(...content));
    }
    for (const path of request.deletions) {
      // As GitHub does, a commit that removes a missing file is refused.
      if (!files.has(path)) return { kind: "refused", reason: "UNPROCESSABLE" };
      files.delete(path);
    }
    const sha = this.#add(head, files);
    this.#branches.set(request.branch, sha);
    return { kind: "committed", commit: sha };
  }

  async createBranch(name: string, from: string): Promise<void> {
    if (this.#branches.has(name)) throw new Error(`branch ${name} exists`);
    this.#commit(from);
    this.#branches.set(name, from);
  }

  async deleteBranch(name: string): Promise<void> {
    this.#branches.delete(name);
  }
}
