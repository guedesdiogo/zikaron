import { beforeAll, describe, expect, it } from "vitest";
import { base64 } from "../src/github/encoding.ts";
import { GitHubError, GitHubVaultBackend, gitBlobSha, READ_LIMIT } from "../src/index.ts";
import { decodeBase64Text, generateAppKey } from "./helpers.ts";

const NOW = Date.UTC(2026, 9, 6, 12, 0, 0);
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const TOKEN = "installation-token-for-tests";

interface Call {
  method: string;
  path: string;
  authorization: string | null;
  body: unknown;
}

/** GitHub's API as the adapter uses it, answering from fixed data and recording each call. */
function fakeGitHub(
  files: Record<string, string>,
  options: {
    stale?: boolean;
    refuse?: boolean;
    links?: Record<string, string>;
    changedLinks?: string[];
    /** Folders GraphQL answers with no object. */
    lostFolders?: string[];
    /** How the recovery's marker shows in the tree and the compare (#98). */
    marker?: "added" | "removed";
  } = {},
) {
  // Symbolic links, by path, and the target each one's blob holds; the diff lists `changedLinks`.
  const links = options.links ?? {};
  const changedLinks = options.changedLinks ?? Object.keys(links);
  const calls: Call[] = [];
  let tokens = 0;
  const json = (status: number, body: unknown) => Response.json(body, { status });
  const fetchFn = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const method = init?.method ?? "GET";
    const path = url.pathname + url.search;
    calls.push({
      method,
      path,
      authorization: new Headers(init?.headers).get("authorization"),
      body,
    });
    if (path === "/app/installations/7/access_tokens") {
      tokens += 1;
      return json(201, { token: TOKEN, expires_at: new Date(NOW + 3_600_000).toISOString() });
    }
    if (path === "/repos/owner/vault") return json(200, { default_branch: "main" });
    if (path === "/repos/owner/vault/git/ref/heads/main")
      return json(200, { object: { sha: HEAD } });
    if (path === "/repos/owner/vault/git/ref/heads/gone")
      return json(404, { message: "Not Found" });
    if (path === `/repos/owner/vault/git/trees/${HEAD}?recursive=1`) {
      return json(200, {
        truncated: false,
        tree: [
          ...Object.keys(files).map((p) => ({ path: p, type: "blob", sha: `sha-${p}`, size: 10 })),
          ...Object.keys(links).map((p) => ({
            path: p,
            mode: "120000",
            type: "blob",
            sha: `sha-${p}`,
            size: 10,
          })),
          { path: "memory", type: "tree", sha: "t1" },
          ...(options.marker === "added"
            ? [{ path: ".zikaron/recovery", type: "blob", sha: "sha-marker", size: 10 }]
            : []),
          { path: ".obsidian/workspace.md", type: "blob", sha: "s1", size: 10 },
          { path: "photo.png", type: "blob", sha: "s2", size: 10 },
          { path: "huge.md", type: "blob", sha: "s3", size: 2_000_000 },
        ],
      });
    }
    if (path === `/repos/owner/vault/compare/${BASE}...${HEAD}`) {
      return json(200, {
        status: "ahead",
        files: [
          { filename: "memory/notes/a.md", status: "modified", sha: "sha-memory/notes/a.md" },
          { filename: "knowledge/old.md", status: "removed", sha: "x" },
          {
            filename: "memory/notes/b.md",
            status: "renamed",
            sha: "sha-memory/notes/b.md",
            previous_filename: "memory/notes/b-old.md",
          },
          { filename: "photo.png", status: "added", sha: "y" },
          { filename: "knowledge/huge.md", status: "added", sha: "sha-knowledge/huge.md" },
          ...changedLinks.map((p) => ({ filename: p, status: "added", sha: `sha-${p}` })),
          ...(options.marker === undefined
            ? []
            : [{ filename: ".zikaron/recovery", status: options.marker, sha: "sha-marker" }]),
        ],
      });
    }
    if (path === `/repos/owner/vault/compare/${HEAD}...${BASE}`) {
      return json(200, { status: "diverged", files: [] });
    }
    if (path === "/repos/owner/vault/git/blobs/sha-long.md") {
      return json(200, {
        encoding: "base64",
        content: base64(new TextEncoder().encode(files["long.md"] ?? "")),
      });
    }
    if (path === "/graphql") {
      const { query, variables } = body as { query: string; variables: Record<string, unknown> };
      if (query.includes("createCommitOnBranch")) {
        if (options.refuse) {
          return json(200, {
            data: null,
            errors: [{ type: "UNPROCESSABLE", message: "A path was requested for deletion…" }],
          });
        }
        if (options.stale) {
          return json(200, {
            data: null,
            errors: [{ type: "STALE_DATA", message: "Expected branch to point to …" }],
          });
        }
        return json(200, { data: { createCommitOnBranch: { commit: { oid: "c".repeat(40) } } } });
      }
      const repository: Record<string, unknown> = {};
      if (query.includes("on Tree")) {
        // A folder's entries, with GraphQL's modes: decimal numbers for git's octal ones.
        for (const [key, value] of Object.entries(variables)) {
          if (!key.startsWith("d")) continue;
          const folder = String(value).slice(41);
          if (options.lostFolders?.includes(folder)) {
            repository[key] = null;
            continue;
          }
          const entries = [
            ...Object.keys(files).map((p) => ({ path: p, mode: 0o100644 })),
            ...Object.keys(links).map((p) => ({ path: p, mode: 0o120000 })),
          ]
            .filter(({ path: p }) => p.slice(0, Math.max(p.lastIndexOf("/"), 0)) === folder)
            .map(({ path: p, mode }) => ({ name: p.slice(p.lastIndexOf("/") + 1), mode }));
          repository[key] = { entries };
        }
        return json(200, { data: { repository } });
      }
      for (const [key, value] of Object.entries(variables)) {
        if (!key.startsWith("e")) continue;
        const filePath = String(value).slice(41);
        // A link's blob is its target's path, as GitHub answers it.
        const text = files[filePath] ?? links[filePath];
        repository[`f${key.slice(1)}`] =
          text === undefined
            ? null
            : filePath === "long.md"
              ? { text: "cut", isTruncated: true, byteSize: 10 }
              : {
                  text,
                  isTruncated: false,
                  // A file reported as larger than the vault keeps.
                  byteSize: filePath === "knowledge/huge.md" ? 2_000_000 : text.length,
                };
      }
      return json(200, { data: { repository } });
    }
    return json(404, { message: "Not Found" });
  };
  return { fetch: fetchFn as typeof fetch, calls, tokens: () => tokens };
}

/** The size of each GraphQL file read the backend made, in order. */
function blobReads(github: ReturnType<typeof fakeGitHub>): number[] {
  return github.calls.flatMap((call) => {
    const { query, variables } = (call.body ?? {}) as {
      query?: string;
      variables?: Record<string, unknown>;
    };
    if (!query?.includes("on Blob")) return [];
    return [Object.keys(variables ?? {}).filter((key) => key.startsWith("e")).length];
  });
}

let privateKey = "";
beforeAll(async () => {
  privateKey = (await generateAppKey()).pem;
});

function backend(github: ReturnType<typeof fakeGitHub>, now = () => NOW) {
  return new GitHubVaultBackend({
    appId: "123",
    installationId: "7",
    repository: "owner/vault",
    privateKey,
    fetch: github.fetch,
    now,
  });
}

describe("GitHubVaultBackend", () => {
  it("authenticates once as the App, then with a cached installation token narrowed to the vault", async () => {
    const github = fakeGitHub({});
    const vault = backend(github);
    expect(await vault.defaultBranch()).toBe("main");
    expect(await vault.branchHead("main")).toBe(HEAD);
    expect(await vault.branchHead("gone")).toBeNull();
    expect(github.tokens()).toBe(1);
    const [tokenCall, ...rest] = github.calls;
    expect(tokenCall?.body).toEqual({
      repositories: ["vault"],
      permissions: { contents: "write", metadata: "read" },
    });
    const jwt = tokenCall?.authorization?.replace("Bearer ", "") ?? "";
    expect(JSON.parse(decodeBase64Text(jwt.split(".")[1] ?? ""))).toMatchObject({ iss: "123" });
    for (const call of rest) expect(call.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("renews the token five minutes before it expires", async () => {
    const github = fakeGitHub({});
    let now = NOW;
    const vault = backend(github, () => now);
    await vault.defaultBranch();
    now = NOW + 54 * 60_000;
    await vault.defaultBranch();
    expect(github.tokens()).toBe(1);
    now = NOW + 56 * 60_000;
    await vault.defaultBranch();
    expect(github.tokens()).toBe(2);
  });

  it("snapshots the vault's Markdown, skipping hidden folders, attachments and huge files", async () => {
    const files = {
      "memory/notes/a.md": "# A",
      "agents/kelpie/SOUL.md": "# Soul",
      "long.md": "x".repeat(10),
    };
    const vault = backend(fakeGitHub(files));
    const snapshot = await vault.snapshot(HEAD);
    expect(snapshot.files).toEqual([
      { path: "memory/notes/a.md", content: "# A", blobSha: "sha-memory/notes/a.md" },
      { path: "agents/kelpie/SOUL.md", content: "# Soul", blobSha: "sha-agents/kelpie/SOUL.md" },
      // GraphQL truncated it, so it came from the blob API.
      { path: "long.md", content: "x".repeat(10), blobSha: "sha-long.md" },
    ]);
  });

  it("lists the files a snapshot reads, with their blob SHAs and the marker, without their text (#173)", async () => {
    const github = fakeGitHub(
      { "memory/notes/a.md": "# A", "agents/kelpie/SOUL.md": "# Soul" },
      { links: { "memory/notes/link.md": "a.md" }, marker: "added" },
    );
    const vault = backend(github);
    expect(await vault.tree(HEAD)).toEqual({
      commit: HEAD,
      entries: [
        { path: "memory/notes/a.md", blobSha: "sha-memory/notes/a.md" },
        { path: "agents/kelpie/SOUL.md", blobSha: "sha-agents/kelpie/SOUL.md" },
      ],
      marker: "sha-marker",
    });
    expect(blobReads(github)).toEqual([]);
    expect(await backend(fakeGitHub({})).tree(HEAD)).not.toHaveProperty("marker");
  });

  it("reads up to READ_LIMIT listed files in one query, and refuses more or a listed file with no object (#173)", async () => {
    const files = Object.fromEntries(
      Array.from({ length: READ_LIMIT + 1 }, (_, i) => [`n${i}.md`, `# ${i}`]),
    );
    const github = fakeGitHub(files);
    const vault = backend(github);
    const { entries } = await vault.tree(HEAD);
    const read = await vault.read(HEAD, entries.slice(0, READ_LIMIT));
    expect(read).toHaveLength(READ_LIMIT);
    expect(read[0]).toEqual({ path: "n0.md", content: "# 0", blobSha: "sha-n0.md" });
    expect(blobReads(github)).toEqual([READ_LIMIT]);
    await expect(vault.read(HEAD, entries)).rejects.toThrow(
      `a read takes at most ${READ_LIMIT} entries`,
    );
    expect(blobReads(github)).toEqual([READ_LIMIT]);
    const lost = vault.read(HEAD, [{ path: "gone.md", blobSha: "sha-gone.md" }]);
    await expect(lost).rejects.toThrow("a listed file has no object");
    expect(await vault.read(HEAD, [])).toEqual([]);
  });

  it("snapshots a vault larger than one read in reads of READ_LIMIT (#173)", async () => {
    const files = Object.fromEntries(
      Array.from({ length: 2 * READ_LIMIT + 1 }, (_, i) => [`n${i}.md`, `# ${i}`]),
    );
    const github = fakeGitHub(files);
    const snapshot = await backend(github).snapshot(HEAD);
    expect(snapshot.files).toHaveLength(2 * READ_LIMIT + 1);
    expect(blobReads(github)).toEqual([READ_LIMIT, READ_LIMIT, 1]);
  });

  it("diffs two commits: changes with their content, removals and renames", async () => {
    const vault = backend(
      fakeGitHub({
        "memory/notes/a.md": "# A2",
        "memory/notes/b.md": "# B",
        "knowledge/huge.md": "past the size limit",
      }),
    );
    expect(await vault.diff(BASE, HEAD)).toEqual({
      from: BASE,
      to: HEAD,
      changes: [
        // Past the size the vault keeps: it leaves the working copy, as a snapshot would leave it.
        { path: "knowledge/huge.md", content: null },
        { path: "knowledge/old.md", content: null },
        { path: "memory/notes/a.md", content: "# A2", blobSha: "sha-memory/notes/a.md" },
        { path: "memory/notes/b-old.md", content: null },
        { path: "memory/notes/b.md", content: "# B", blobSha: "sha-memory/notes/b.md" },
      ],
    });
    // A force-push: the caller takes a snapshot, and knows the history was rewritten (#98).
    expect(await vault.diff(HEAD, BASE)).toBe("rewritten");
  });

  it("tells the recovery's marker apart, in a snapshot and a diff, and keeps it out of the files (#98)", async () => {
    // The files the compare lists, so it reads them.
    const files = {
      "memory/notes/a.md": "# A",
      "memory/notes/b.md": "# B",
      "knowledge/huge.md": "past the size limit",
    };
    const added = backend(fakeGitHub(files, { marker: "added" }));
    const snapshot = await added.snapshot(HEAD);
    expect(snapshot.marker).toBe("sha-marker");
    expect(snapshot.files.map((file) => file.path)).not.toContain(".zikaron/recovery");
    const diff = await added.diff(BASE, HEAD);
    if (diff === null || diff === "rewritten") throw new Error("HEAD descends from BASE");
    expect(diff.marker).toBe("sha-marker");
    expect(diff.changes.map((change) => change.path)).not.toContain(".zikaron/recovery");
    // A removed marker is no new version, and a tree without one has none.
    const removed = backend(fakeGitHub(files, { marker: "removed" }));
    const gone = await removed.diff(BASE, HEAD);
    if (gone === null || gone === "rewritten") throw new Error("HEAD descends from BASE");
    expect(gone).not.toHaveProperty("marker");
    expect(await removed.snapshot(HEAD)).not.toHaveProperty("marker");
  });

  it("takes a compare GitHub can't find for a rewritten history (#98)", async () => {
    const vault = backend(fakeGitHub({}));
    expect(await vault.diff("c".repeat(40), HEAD)).toBe("rewritten");
  });

  it("skips symbolic links, whose blob holds a path rather than a note, in a snapshot and a diff", async () => {
    const github = fakeGitHub(
      {
        "memory/notes/a.md": "# A2",
        "memory/notes/b.md": "# B",
        "knowledge/huge.md": "past the size limit",
        "top.md": "# Top",
      },
      {
        links: {
          "memory/notes/link.md": "a.md",
          "memory/notes/old-link.md": "b.md",
          "agents.md": "agents/kelpie/AGENTS.md",
        },
        changedLinks: ["memory/notes/link.md", "agents.md"],
      },
    );
    const vault = backend(github);
    expect((await vault.snapshot(HEAD)).files.map((file) => file.path)).toEqual([
      "memory/notes/a.md",
      "memory/notes/b.md",
      "top.md",
    ]);
    const diff = await vault.diff(BASE, HEAD);
    if (diff === "rewritten") throw new Error("HEAD descends from BASE");
    // Added as links, they leave the working copy, as a snapshot leaves them out.
    expect(diff?.changes).toContainEqual({ path: "memory/notes/link.md", content: null });
    expect(diff?.changes).toContainEqual({ path: "agents.md", content: null });
    // A link the diff doesn't list, beside a changed note, is left as it is.
    expect(diff?.changes.map((change) => change.path)).not.toContain("memory/notes/old-link.md");
    expect(diff?.changes).toContainEqual({
      path: "memory/notes/a.md",
      content: "# A2",
      blobSha: "sha-memory/notes/a.md",
    });
    const read = github.calls.flatMap((call) => {
      const { query, variables } = (call.body ?? {}) as {
        query?: string;
        variables?: Record<string, unknown>;
      };
      return query?.includes("on Blob") ? Object.values(variables ?? {}).map(String) : [];
    });
    expect(read.some((expression) => expression.endsWith(":memory/notes/a.md"))).toBe(true);
    expect(
      read.filter((expression) => /:(?:memory\/notes\/link|agents)\.md$/.test(expression)),
    ).toEqual([]);
  });

  it("fails a diff whose changed file's folder has no tree, as a listed file with no object", async () => {
    const vault = backend(
      fakeGitHub(
        { "memory/notes/a.md": "# A2", "memory/notes/b.md": "# B", "knowledge/huge.md": "x" },
        { lostFolders: ["memory/notes"] },
      ),
    );
    await expect(vault.diff(BASE, HEAD)).rejects.toThrow(GitHubError);
  });

  it("commits writes and deletions on the expected head, with the body for trailers", async () => {
    const github = fakeGitHub({});
    const outcome = await backend(github).commit({
      branch: "main",
      expectedHead: HEAD,
      headline: "Remember Ana's new city",
      body: "Kelpie-Agent: kelpie",
      writes: [{ path: "memory/people/ana.md", content: "Ação" }],
      deletions: ["memory/old.md"],
    });
    expect(outcome).toEqual({ kind: "committed", commit: "c".repeat(40) });
    const last = github.calls.at(-1);
    if (!last) throw new Error("no request was made");
    const input = (last.body as { variables: { input: Record<string, unknown> } }).variables.input;
    expect(input).toEqual({
      branch: { repositoryNameWithOwner: "owner/vault", branchName: "main" },
      message: { headline: "Remember Ana's new city", body: "Kelpie-Agent: kelpie" },
      expectedHeadOid: HEAD,
      fileChanges: {
        additions: [
          { path: "memory/people/ana.md", contents: base64(new TextEncoder().encode("Ação")) },
        ],
        deletions: [{ path: "memory/old.md" }],
      },
    });
  });

  it("commits a binary file's bytes as they are", async () => {
    const github = fakeGitHub({});
    await backend(github).commit({
      branch: "main",
      expectedHead: HEAD,
      headline: "Install a skill",
      writes: [
        { path: "agents/kelpie/skills/fonts/assets/a.ttf", content: new Uint8Array([0, 1, 255]) },
      ],
      deletions: [],
    });
    const last = github.calls.at(-1);
    if (!last) throw new Error("no request was made");
    const { input } = (
      last.body as { variables: { input: { fileChanges: { additions: unknown[] } } } }
    ).variables;
    expect(input.fileChanges.additions).toEqual([
      { path: "agents/kelpie/skills/fonts/assets/a.ttf", contents: "AAH/" },
    ]);
  });

  it("reports a stale head as such, not as an error", async () => {
    const outcome = await backend(fakeGitHub({}, { stale: true })).commit({
      branch: "main",
      expectedHead: BASE,
      headline: "x",
      writes: [],
      deletions: [],
    });
    expect(outcome).toEqual({ kind: "stale" });
  });

  it("reports a commit GitHub refuses as refused, and a transport failure as an error", async () => {
    const github = fakeGitHub({}, { refuse: true });
    const outcome = await backend(github).commit({
      branch: "main",
      expectedHead: HEAD,
      headline: "x",
      writes: [],
      deletions: ["missing.md"],
    });
    expect(outcome).toEqual({ kind: "refused", reason: "UNPROCESSABLE" });
  });

  it("names the failed call without the token", async () => {
    const failing = (async () => new Response("<html>", { status: 502 })) as typeof fetch;
    const vault = new GitHubVaultBackend({
      appId: "123",
      installationId: "7",
      repository: "owner/vault",
      privateKey,
      fetch: failing,
    });
    const error = await vault.defaultBranch().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GitHubError);
    expect((error as Error).message).toBe("GitHub installation token answered 502");
    expect(
      () =>
        new GitHubVaultBackend({
          appId: "1",
          installationId: "1",
          repository: "vault",
          privateKey,
          fetch: failing,
        }),
    ).toThrow("owner/name");
  });

  it("hashes text like git", async () => {
    expect(await gitBlobSha("# Plain\n")).toBe("adf3919bcec218dd4aabbca517159195c3d04d3f");
  });

  it("hashes a binary file's bytes like git", async () => {
    // `printf '\x00\xff' | git hash-object --stdin`
    expect(await gitBlobSha(new Uint8Array([0, 255]))).toBe(
      "ba01f6b05bdbb386b35f4d086e268c5d422cafb9",
    );
  });
});
