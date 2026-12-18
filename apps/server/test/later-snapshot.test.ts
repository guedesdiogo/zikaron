// A snapshot after the first sync (#175): a rewritten history, or a diff too large to list, reads
// only the blobs the working copy lacks, keyed by the blob SHA, and lands the same working copy as
// a snapshot that reads everything. A backend counts GitHub's calls by kind. Only synthetic data.
import { runInDurableObject } from "cloudflare:test";
import { MemoryIndex } from "@zikaron/memory";
import { gitBlobSha, type VaultBackend } from "@zikaron/vault";
import { FakeVaultBackend } from "@zikaron/vault/fake";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { replaceBackendForTesting } from "../src/index.ts";
import { runAlarm, useAccess, vaultStub } from "./access.ts";

const stub = () => vaultStub();
const LOG = "Vault: a snapshot read the blobs it lacked";

/** README.md and `count - 1` notes, each with its own text. */
function notes(count: number): Record<string, string> {
  const files: Record<string, string> = { "README.md": "# Vault\n" };
  for (let at = 0; at < count - 1; at += 1) {
    files[`memory/notes/n${at}.md`] = `# Nota ${at}\n\nMora em Lisboa.\n`;
  }
  return files;
}

type Kind = "defaultBranch" | "branchHead" | "snapshot" | "tree" | "read" | "diff" | "commit";

interface Counted {
  calls: Kind[];
  /** Each read that answered: its commit and the paths the fake gave. */
  reads: { commit: string; paths: string[] }[];
  count(kind: Kind): number;
}

/** The fake behind a backend that counts GitHub's calls by kind; a read can fail or leave a path out. */
function counting(
  fake: FakeVaultBackend,
  hooks: { failRead?: (attempt: number) => boolean; leaveOut?: string } = {},
): Counted {
  const calls: Kind[] = [];
  const reads: Counted["reads"] = [];
  let attempts = 0;
  const backend: VaultBackend = {
    defaultBranch: () => {
      calls.push("defaultBranch");
      return fake.defaultBranch();
    },
    branchHead: (branch) => {
      calls.push("branchHead");
      return fake.branchHead(branch);
    },
    snapshot: (commit) => {
      calls.push("snapshot");
      return fake.snapshot(commit);
    },
    tree: (commit) => {
      calls.push("tree");
      return fake.tree(commit);
    },
    read: async (commit, entries) => {
      calls.push("read");
      attempts += 1;
      if (hooks.failRead?.(attempts)) throw new Error("GitHub read files answered 502");
      const files = await fake.read(commit, entries);
      reads.push({ commit, paths: files.map((file) => file.path) });
      return files.filter((file) => file.path !== hooks.leaveOut);
    },
    diff: (from, to) => {
      calls.push("diff");
      return fake.diff(from, to);
    },
    commit: (request) => {
      calls.push("commit");
      return fake.commit(request);
    },
  };
  replaceBackendForTesting(backend);
  return { calls, reads, count: (kind) => calls.filter((each) => each === kind).length };
}

async function sql<T = Record<string, unknown>>(query: string, ...bindings: unknown[]) {
  return runInDurableObject(
    stub(),
    (_instance, state) => state.storage.sql.exec(query, ...bindings).toArray() as T[],
  );
}

async function stateOf(key: string): Promise<string | null> {
  const rows = await sql<{ value: string }>("SELECT value FROM state WHERE key = ?", key);
  return rows[0]?.value ?? null;
}

const setState = (key: string, value: string) =>
  sql("INSERT OR REPLACE INTO state (key, value) VALUES (?, ?)", key, value);

const currentPaths = () =>
  runInDurableObject(stub(), (_instance, state) => new MemoryIndex(state.storage).currentPaths());

/** Runs `work` with the console's errors kept out of the test's output. */
async function quietly<T>(work: () => Promise<T>): Promise<T> {
  const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    return await work();
  } finally {
    quiet.mockRestore();
  }
}

/** Runs `work` with the console's warnings (a rewritten history's) kept out of the output. */
async function hushed<T>(work: () => Promise<T>): Promise<T> {
  const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    return await work();
  } finally {
    quiet.mockRestore();
  }
}

/** The working copy's rows, as a snapshot's files. */
async function rows(): Promise<{ path: string; content: string; blobSha: string }[]> {
  const found = await sql<{ path: string; content: string; blob_sha: string }>(
    "SELECT path, content, blob_sha FROM files ORDER BY path",
  );
  return found.map(({ path, content, blob_sha }) => ({ path, content, blobSha: blob_sha }));
}

/** What a snapshot that reads everything gives for the fake's head, read on the fake itself. */
async function everything(fake: FakeVaultBackend) {
  const head = (await fake.branchHead("main")) ?? "";
  const { files } = await fake.snapshot(head);
  return files
    .map(({ path, content, blobSha }) => ({ path, content, blobSha }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

const readPaths = (counted: Counted) => counted.reads.flatMap((each) => each.paths).sort();

/** Every file of the fake's head, with `text` appended to those `pick` takes. */
function appended(
  fake: FakeVaultBackend,
  pick: (path: string) => boolean,
  text = "\nOutra linha.\n",
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(fake.files()).map(([path, content]) => [
      path,
      pick(path) ? content + text : content,
    ]),
  );
}

const note = (at: number) => `memory/notes/n${at}.md`;
const between = (path: string, from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => note(from + i)).includes(path);

let fake: FakeVaultBackend;
let counted: Counted;

beforeEach(async () => {
  await useAccess();
  fake = new FakeVaultBackend(notes(151));
  counted = counting(fake);
  // The default step reads 500 entries: the first sync completes in this one call.
  expect(await stub().syncNow()).toEqual({ ok: true, report: null });
  counted.calls.length = 0;
  counted.reads.length = 0;
});

describe("a later snapshot reads only the blobs the working copy lacks (#175)", () => {
  it("AC1: lands the same working copy as a snapshot that reads everything, and keeps no erased text", async () => {
    const { [note(0)]: _erased, ...kept } = fake.files();
    fake.forcePush(kept);
    expect((await hushed(async () => await stub().syncNow())).ok).toBe(true);
    expect(counted.count("snapshot")).toBe(0);
    expect(counted.count("tree")).toBe(1);
    expect(counted.count("read")).toBe(0);
    expect(await rows()).toEqual(await everything(fake));
    expect((await rows()).map((row) => row.path)).not.toContain(note(0));
    expect(await currentPaths()).not.toContain(note(0));
  });

  it("AC2 and AC7: reads only what changed, and logs counts", async () => {
    fake.forcePush({
      ...appended(fake, (path) => between(path, 1, 60)),
      "memory/notes/nova.md": "# Nova\n\nMora em Braga.\n",
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect((await hushed(async () => await stub().syncNow())).ok).toBe(true);
      const lines = log.mock.calls.filter((call) => call[0] === LOG);
      expect(lines).toEqual([[LOG, { entries: 152, read: 61 }]]);
    } finally {
      log.mockRestore();
    }
    expect(counted.count("snapshot")).toBe(0);
    expect(counted.count("tree")).toBe(1);
    expect(counted.count("read")).toBe(2);
    const changed = [...Array.from({ length: 60 }, (_, i) => note(i + 1)), "memory/notes/nova.md"];
    expect(readPaths(counted)).toEqual(changed.sort());
    expect(await rows()).toEqual(await everything(fake));
  });

  it("AC3: reads nothing for a move past the diff's limit", async () => {
    fake.diffLimit = 1;
    const files = fake.files();
    const moves: Record<string, string | null> = {};
    for (let at = 0; at < 130; at += 1) {
      moves[note(at)] = null;
      moves[`memory/notes/moved/n${at}.md`] = files[note(at)] ?? "";
    }
    fake.push(moves);
    expect((await stub().syncNow()).ok).toBe(true);
    expect(counted.count("diff")).toBe(1);
    expect(counted.count("snapshot")).toBe(0);
    expect(counted.count("tree")).toBe(1);
    expect(counted.count("read")).toBe(0);
    const copy = new Map((await rows()).map((row) => [row.path, row]));
    for (let at = 0; at < 130; at += 1) {
      const text = files[note(at)] ?? "";
      expect(copy.get(`memory/notes/moved/n${at}.md`)).toEqual({
        path: `memory/notes/moved/n${at}.md`,
        content: text,
        blobSha: await gitBlobSha(text),
      });
      expect(copy.has(note(at))).toBe(false);
    }
  });

  it("AC4: reads again a row whose blob SHA is empty", async () => {
    await sql("UPDATE files SET blob_sha = '' WHERE path = ?", note(5));
    fake.forcePush(fake.files());
    expect((await hushed(async () => await stub().syncNow())).ok).toBe(true);
    expect(counted.count("snapshot")).toBe(0);
    expect(counted.count("tree")).toBe(1);
    expect(readPaths(counted)).toEqual([note(5)]);
    const [row] = await sql<{ blob_sha: string }>(
      "SELECT blob_sha FROM files WHERE path = ?",
      note(5),
    );
    expect(row?.blob_sha).toBe(await gitBlobSha(fake.files()[note(5)] ?? ""));
  });

  it("AC5: keeps a held file held, with its earlier version", async () => {
    const original = notes(151)[note(7)];
    fake.push({ [note(7)]: "<<<<<<< HEAD\nLinha A.\n=======\nLinha Z.\n>>>>>>> x\n" });
    expect((await stub().syncNow()).ok).toBe(true);
    const shown = () => runInDurableObject(stub(), (instance) => instance.read(note(7)));
    expect(await shown()).toBe(original);
    counted.calls.length = 0;
    counted.reads.length = 0;
    fake.forcePush(fake.files());
    expect((await hushed(async () => await stub().syncNow())).ok).toBe(true);
    expect(counted.count("snapshot")).toBe(0);
    expect(counted.count("read")).toBe(0);
    expect(await shown()).toBe(original);
    expect(await sql("SELECT path FROM held")).toEqual([{ path: note(7) }]);
  });

  it("AC6: fails the round on a failed read, landing nothing, and completes after the retry", async () => {
    let failing = true;
    const github = counting(fake, { failRead: () => failing });
    const before = await stateOf("head");
    const old = fake.files()[note(3)];
    fake.forcePush(appended(fake, (path) => path === note(3)));
    expect(await quietly(async () => await stub().syncNow())).toEqual({
      ok: false,
      reason: "unavailable",
    });
    await quietly(() => runAlarm(stub()));
    expect(await stateOf("failures")).toBe("1");
    expect(await stateOf("head")).toBe(before);
    const text = async () =>
      (await sql<{ content: string }>("SELECT content FROM files WHERE path = ?", note(3)))[0]
        ?.content;
    expect(await text()).toBe(old);
    failing = false;
    await setState("retry_at", "0");
    await hushed(() => runAlarm(stub()));
    // The alarm's daily routine may commit its report on top of the rewritten history.
    expect(await stateOf("head")).toBe(await fake.branchHead("main"));
    expect(await stateOf("head")).not.toBe(before);
    expect(await text()).toBe(`${old}\nOutra linha.\n`);
    expect(github.count("snapshot")).toBe(0);
    expect(github.count("tree")).toBe(3);
  });

  it("AC8: leaves out a file `read` leaves out", async () => {
    const github = counting(fake, { leaveOut: "memory/notes/grande.md" });
    fake.forcePush({ ...fake.files(), "memory/notes/grande.md": "# Grande\n" });
    expect((await hushed(async () => await stub().syncNow())).ok).toBe(true);
    expect(github.count("snapshot")).toBe(0);
    expect(readPaths(github)).toEqual(["memory/notes/grande.md"]);
    const paths = (await rows()).map((row) => row.path);
    expect(paths).not.toContain("memory/notes/grande.md");
    expect(paths).toHaveLength(151);
  });

  it("AC8: reads every file when it can reuse none", async () => {
    fake.forcePush(appended(fake, () => true));
    expect((await hushed(async () => await stub().syncNow())).ok).toBe(true);
    expect(counted.count("snapshot")).toBe(0);
    expect(counted.count("tree")).toBe(1);
    expect(counted.count("read")).toBe(4);
    expect(readPaths(counted)).toEqual(Object.keys(fake.files()).sort());
    expect(await rows()).toEqual(await everything(fake));
  });
});
