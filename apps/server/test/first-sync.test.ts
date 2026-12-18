// The first sync in steps (#173): the first call lists the vault, the alarm reads it a few files at
// a time into the vault's database, and nothing answers from a partial copy until the step that
// completes it. A backend counts GitHub's calls by kind. Only synthetic data.
import { runInDurableObject } from "cloudflare:test";
import { MemoryIndex } from "@zikaron/memory";
import { gitBlobSha, MARKER_PATH, type VaultBackend } from "@zikaron/vault";
import { FakeVaultBackend } from "@zikaron/vault/fake";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { replaceBackendForTesting, replaceFirstSyncForTesting } from "../src/index.ts";
import { runAlarm, tool, useAccess, v1, vaultStub } from "./access.ts";

const stub = () => vaultStub();
const REBUILDING = { status: 503, body: { ok: false, reason: "rebuilding" } };
const UNAVAILABLE = { status: 503, body: { ok: false, reason: "unavailable" } };

/** README.md and `count - 1` notes: the `count` entries a first sync lists. */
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

/**
 * The fake behind a backend that counts GitHub's calls by kind. A read can fail by its number,
 * leave a path out, or wait for the test; so can a listing.
 */
function counting(
  fake: FakeVaultBackend,
  hooks: {
    failRead?: (attempt: number) => boolean;
    leaveOut?: string;
    held?: Promise<void>;
    heldTree?: Promise<void>;
  } = {},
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
    tree: async (commit) => {
      calls.push("tree");
      if (hooks.heldTree !== undefined) await hooks.heldTree;
      return fake.tree(commit);
    },
    read: async (commit, entries) => {
      calls.push("read");
      attempts += 1;
      if (hooks.held !== undefined) await hooks.held;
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

const count = async (query: string) => (await sql<{ n: number }>(query))[0]?.n ?? 0;

/** The working copy, path by path. */
async function workingCopy(): Promise<Record<string, string>> {
  const rows = await sql<{ path: string; content: string }>("SELECT path, content FROM files");
  return Object.fromEntries(rows.map((row) => [row.path, row.content]));
}

const currentPaths = () =>
  runInDurableObject(stub(), (_instance, state) => new MemoryIndex(state.storage).currentPaths());

/** The paths a search finds for a word, as `reader` sees them. */
async function searched(query: string): Promise<string[]> {
  const { body } = await v1("reader", "search", { query, k: 10 });
  return (body.notes as { path: string }[]).map((note) => note.path).sort();
}

const searchLisboa = () => v1("reader", "search", { query: "Lisboa" });

/** Runs the alarm's steps until the first sync completes; how many ran. */
async function stepsUntilSynced(): Promise<number> {
  for (let steps = 1; steps <= 20; steps += 1) {
    await runAlarm(stub());
    if ((await stateOf("head")) !== null) return steps;
  }
  throw new Error("the first sync didn't complete");
}

/** What no step before the last may change: the working copy, the floor, the queue, the routine. */
async function heldStill() {
  return {
    head: await stateOf("head"),
    files: await count("SELECT count(*) AS n FROM files"),
    erasedAt: await stateOf("erased_at"),
    erasing: await stateOf("erasing"),
    queue: await count("SELECT count(*) AS n FROM queue"),
    lifecycleAfter: await stateOf("lifecycle_after"),
  };
}

/** A promise the test resolves, to hold a GitHub call. */
function gate(): { held: Promise<void>; release: () => void } {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { held, release };
}

/** Time for calls sent meanwhile to reach the object and queue behind the held one. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

/** Runs `work` with the console's warnings kept out of the test's output. */
async function hushed<T>(work: () => Promise<T>): Promise<T> {
  const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    return await work();
  } finally {
    quiet.mockRestore();
  }
}

/** Runs `work` with the console's errors kept out of the test's output. */
async function quietly<T>(work: () => Promise<T>): Promise<T> {
  const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    return await work();
  } finally {
    quiet.mockRestore();
  }
}

beforeEach(async () => {
  await useAccess();
  // Steps of two reads of two files: 4 rows fit in a step, and 5 don't.
  replaceFirstSyncForTesting({ reads: 2, readSize: 2 });
});

describe("the gate (#173, AC1)", () => {
  it("answers `rebuilding` from the first call to the step that completes, then opens on the whole copy", async () => {
    const fake = new FakeVaultBackend({ ...notes(9), [MARKER_PATH]: "marcador\n" });
    const github = counting(fake);
    expect(await searchLisboa()).toEqual(REBUILDING);
    expect(github.calls).toEqual(["defaultBranch", "branchHead", "tree"]);
    const status = await v1("reader", "status");
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({
      index: "rebuilding",
      pending: null,
      held: null,
      queued: null,
      sync: { lastSyncAt: null, failures: 0 },
    });

    // No call reaches GitHub until the first sync completes.
    const listed = github.calls.length;
    const path = "memory/notes/n1.md";
    const routes: [string, Record<string, unknown>][] = [
      ["core", {}],
      ["recall", { question: "Onde mora a Nota 1?" }],
      ["search", { query: "Lisboa" }],
      ["read", { path }],
      ["pending", {}],
      ["write", { title: "Nova", body: "Texto.", kind: "note", source: "agent" }],
      ["edit", { path, version: "0123456789ab", edit: "append", text: "a" }],
      ["feedback", { path, signal: "wrong" }],
    ];
    for (const [route, body] of routes) {
      expect(await v1("reader", route, body), route).toEqual(REBUILDING);
    }
    const tools: [string, Record<string, unknown>][] = [
      ["memory_search", { query: "Lisboa" }],
      ["memory_read", { path }],
      ["memory_write", { title: "Nova", body: "Texto.", kind: "note", source: "agent" }],
      ["memory_archive", { path, version: "0123456789ab" }],
      ["memory_forget", { path }],
    ];
    for (const [name, args] of tools) {
      expect((await tool("reader", name, args)).text, name).toMatch(
        /^Refused \(rebuilding\): The memory isn't ready: it is being rebuilt or synced for the first time/,
      );
    }
    // Called inside the object: a throw over RPC would reach the runtime as uncaught.
    await runInDurableObject(stub(), async (instance) => {
      await expect(instance.read("README.md")).rejects.toThrow("the first sync hasn't completed");
    });
    expect(
      await stub().write("builder", [{ path: "memory/notes/x.md", content: "# X\n" }], "x"),
    ).toEqual({ ok: false, reason: "unavailable" });
    expect(await stub().syncNow()).toEqual({ ok: false, reason: "rebuilding" });
    expect(await stub().forget([path])).toEqual({ ok: false, reason: "unavailable" });
    expect(await stub().recover({ to: Date.now() - 60_000 })).toEqual({
      ok: false,
      reason: "rebuilding",
    });
    expect(github.calls).toHaveLength(listed);

    // Two steps read 8 of the 9 files and change nothing the clients see.
    const before = await heldStill();
    expect(before).toEqual({
      head: null,
      files: 0,
      erasedAt: null,
      erasing: null,
      queue: 0,
      lifecycleAfter: null,
    });
    await runAlarm(stub());
    await runAlarm(stub());
    expect(await heldStill()).toEqual(before);
    expect(github.count("read")).toBe(4);
    expect(await count("SELECT count(*) AS n FROM first_sync WHERE content IS NULL")).toBe(1);

    // The third completes, and every operation answers.
    await runAlarm(stub());
    expect(await stateOf("head")).toBe(await fake.branchHead("main"));
    expect(Object.keys(await workingCopy())).toHaveLength(9);
    expect(await stateOf("erased_at")).not.toBeNull();
    expect(await stateOf("erasing")).toBeNull();
    expect(await stateOf("recovery_marker")).toBe(await gitBlobSha("marcador\n"));
    expect(await count("SELECT count(*) AS n FROM first_sync")).toBe(0);
    for (const key of ["first_sync_commit", "first_sync_marker", "first_sync_step"]) {
      expect(await stateOf(key), key).toBeNull();
    }
    expect((await v1("reader", "status")).body).toMatchObject({ index: "ready" });
    expect((await searched("Lisboa")).length).toBeGreaterThan(0);
    expect(await stub().read("README.md")).toBe("# Vault\n");
  });
});

describe("resuming (#173, AC2)", () => {
  it("counts a failed read as GitHub's failed round, and resumes without reading again what it saved", async () => {
    const github = counting(new FakeVaultBackend(notes(9)), {
      failRead: (attempt) => attempt === 3,
    });
    expect(await searchLisboa()).toEqual(REBUILDING);
    await runAlarm(stub());
    await quietly(() => runAlarm(stub()));
    expect(await stateOf("failures")).toBe("1");
    expect((await v1("reader", "status")).body).toMatchObject({
      index: "rebuilding",
      sync: { failures: 1, lastError: { code: "sync" } },
    });
    // The head is still the listed commit: no diff.
    expect(github.count("diff")).toBe(0);

    // Before `retry_at`, the alarm calls nothing and runs no routine.
    const calls = github.calls.length;
    await runAlarm(stub());
    expect(github.calls).toHaveLength(calls);
    expect(await stateOf("lifecycle_after")).toBeNull();

    await setState("retry_at", "0");
    expect(await stepsUntilSynced()).toBe(2);
    // 5 reads, and the one that failed.
    expect(github.count("read")).toBe(6);
    const read = github.reads.flatMap((each) => each.paths);
    expect(read).toHaveLength(9);
    expect(new Set(read).size).toBe(9);
    expect(await stateOf("failures")).toBe("0");
  });
});

describe("the calls (#173, AC3)", () => {
  it("lists once for concurrent calls", async () => {
    const listing = gate();
    const github = counting(new FakeVaultBackend(notes(9)), { heldTree: listing.held });
    const first = searchLisboa();
    await vi.waitFor(() => expect(github.count("tree")).toBe(1));
    const others = [searchLisboa(), v1("reader", "core")];
    await settle();
    listing.release();
    for (const answer of await Promise.all([first, ...others])) expect(answer).toEqual(REBUILDING);
    expect(github.count("tree")).toBe(1);
  });

  it("opens for a call that waited behind the step that completed", async () => {
    const listing = gate();
    const github = counting(new FakeVaultBackend(notes(4)), { heldTree: listing.held });
    const first = searchLisboa();
    await vi.waitFor(() => expect(github.count("tree")).toBe(1));
    const second = searchLisboa();
    await settle();
    listing.release();
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    expect(github.count("tree")).toBe(1);
  });

  it("fails once for concurrent calls, and calls nothing before the retry", async () => {
    const fake = new FakeVaultBackend(notes(9));
    fake.tree = async () => {
      throw new Error("GitHub tree answered 502");
    };
    const github = counting(fake);
    const answers = await quietly(() =>
      Promise.all([searchLisboa(), searchLisboa(), searchLisboa()]),
    );
    for (const answer of answers) expect(answer).toEqual(UNAVAILABLE);
    expect(github.count("tree")).toBe(1);
    expect(await stateOf("failures")).toBe("1");
    const calls = github.calls.length;
    expect(await quietly(() => searchLisboa())).toEqual(UNAVAILABLE);
    expect(github.calls).toHaveLength(calls);
    expect(await stateOf("failures")).toBe("1");
  });

  it("ends the failed round when a call's step goes through, and syncNow syncs once", async () => {
    const fake = new FakeVaultBackend(notes(3));
    const tree = fake.tree.bind(fake);
    let down = true;
    fake.tree = async (commit) => {
      if (down) throw new Error("GitHub tree answered 502");
      return tree(commit);
    };
    const github = counting(fake);
    expect(await quietly(async () => await stub().syncNow())).toEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(await stateOf("failures")).toBe("1");
    down = false;
    await setState("retry_at", "0");
    const before = github.count("branchHead");
    expect(await stub().syncNow()).toEqual({ ok: true, report: null });
    // The listing's and the completion's: no second sync after the gate's.
    expect(github.count("branchHead") - before).toBe(2);
    expect(await stateOf("failures")).toBe("0");
    expect(await stateOf("head")).not.toBeNull();
    expect(await count("SELECT count(*) AS n FROM sync_stops WHERE ended_at IS NULL")).toBe(0);
  });

  it("answers `rebuilding` while a step holds the queue", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const github = counting(new FakeVaultBackend(notes(9)), { held });
    expect(await searchLisboa()).toEqual(REBUILDING);
    const step = runAlarm(stub());
    await vi.waitFor(() => expect(github.count("read")).toBe(1));
    expect(await searchLisboa()).toEqual(REBUILDING);
    release();
    await step;
    expect(github.count("read")).toBe(2);
  });
});

describe("one call (#173, AC4)", () => {
  it("syncs a vault that fits one step in its first call", async () => {
    counting(new FakeVaultBackend(notes(4)));
    expect((await searchLisboa()).status).toBe(200);
    expect(await stateOf("head")).not.toBeNull();
  });

  it("lists a vault that doesn't fit, and reads none of it in the first call", async () => {
    const github = counting(new FakeVaultBackend(notes(5)));
    expect(await searchLisboa()).toEqual(REBUILDING);
    expect(github.count("read")).toBe(0);
  });

  it("syncs an empty vault in its first call", async () => {
    counting(new FakeVaultBackend({}));
    expect((await searchLisboa()).status).toBe(200);
    expect(await stateOf("head")).not.toBeNull();
  });
});

describe("the head moves during the first sync (#173, AC5 to AC8)", () => {
  it("lands a push made during the window at the new head", async () => {
    const fake = new FakeVaultBackend(notes(9));
    const github = counting(fake);
    expect(await searchLisboa()).toEqual(REBUILDING);
    const pushed = fake.push({
      "memory/notes/nova.md": "# Nova\n\nMora em Braga.\n",
      "memory/notes/n1.md": "# Nota 1\n\nMudou para Coimbra.\n",
    });
    let last: Kind[] = [];
    while ((await stateOf("head")) === null) {
      const before = github.calls.length;
      await runAlarm(stub());
      last = github.calls.slice(before);
    }
    expect(last.filter((kind) => kind === "branchHead")).toHaveLength(1);
    expect(last.filter((kind) => kind === "diff")).toHaveLength(1);
    expect(await stateOf("head")).toBe(pushed);
    expect(await workingCopy()).toEqual(fake.files());
    expect(await searched("Coimbra")).toEqual(["memory/notes/n1.md"]);
    expect(await searched("Braga")).toEqual(["memory/notes/nova.md"]);
    expect((await v1("reader", "status")).body).toMatchObject({ index: "ready" });
  });

  it("starts over from a rewritten history, reads only the changed blobs, and keeps no erased text", async () => {
    const files = notes(9);
    files["memory/notes/n1.md"] = "# Nota 1\n\nGuarda o nome Cambuci.\n";
    const fake = new FakeVaultBackend(files);
    const github = counting(fake);
    expect(await searchLisboa()).toEqual(REBUILDING);
    await runAlarm(stub());
    expect(github.reads.flatMap((each) => each.paths)).toContain("memory/notes/n1.md");
    const { "memory/notes/n1.md": _erased, ...kept } = files;
    const rewritten = fake.forcePush({
      ...kept,
      "memory/notes/n0.md": "# Nota 0\n\nMudou para Olinda.\n",
    });
    const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await stepsUntilSynced();
    } finally {
      quiet.mockRestore();
    }
    expect(await stateOf("head")).toBe(rewritten);
    const fromNewHead = github.reads.filter((each) => each.commit === rewritten);
    expect(fromNewHead.flatMap((each) => each.paths)).toEqual(["memory/notes/n0.md"]);
    // The erased text is in no answer, file, index entry or row.
    expect(await workingCopy()).toEqual(fake.files());
    expect(await searched("Cambuci")).toEqual([]);
    expect(await searched("Olinda")).toEqual(["memory/notes/n0.md"]);
    const indexed = await runInDurableObject(stub(), (_instance, state) =>
      new MemoryIndex(state.storage).dump(),
    );
    expect(indexed.versions.filter((version) => version.path === "memory/notes/n1.md")).toEqual([]);
    expect(await count("SELECT count(*) AS n FROM first_sync")).toBe(0);
  });

  it("starts over when GitHub no longer has the listed commit", async () => {
    const fake = new FakeVaultBackend(notes(9));
    const github = counting(fake);
    const listed = (await fake.branchHead("main")) ?? "";
    expect(await searchLisboa()).toEqual(REBUILDING);
    await runAlarm(stub());
    const rewritten = fake.forcePush(fake.files());
    fake.prune(listed);
    const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await stepsUntilSynced();
    } finally {
      quiet.mockRestore();
    }
    expect(await stateOf("head")).toBe(rewritten);
    expect(github.count("diff")).toBe(1);
    expect(await stateOf("failures")).toBe("0");
    expect(await workingCopy()).toEqual(fake.files());
  });

  it("fails the step when a read fails again after it started over, and keeps the new list", async () => {
    const fake = new FakeVaultBackend(notes(9));
    let failing = false;
    counting(fake, { failRead: () => failing });
    const listed = (await fake.branchHead("main")) ?? "";
    expect(await searchLisboa()).toEqual(REBUILDING);
    await runAlarm(stub());
    await runAlarm(stub());
    const rewritten = fake.forcePush(fake.files());
    fake.prune(listed);
    failing = true;
    await hushed(() => quietly(() => runAlarm(stub())));
    expect(await stateOf("failures")).toBe("1");
    expect(await stateOf("first_sync_commit")).toBe(rewritten);
    failing = false;
    await setState("retry_at", "0");
    expect(await stepsUntilSynced()).toBe(1);
    expect(await stateOf("head")).toBe(rewritten);
  });

  it("fails a read while the listed commit is still the head, with no diff and no restart", async () => {
    const fake = new FakeVaultBackend(notes(9));
    const github = counting(fake, { failRead: (attempt) => attempt === 1 });
    const listed = await fake.branchHead("main");
    expect(await searchLisboa()).toEqual(REBUILDING);
    await quietly(() => runAlarm(stub()));
    expect(await stateOf("failures")).toBe("1");
    expect(github.count("diff")).toBe(0);
    // The listing's, and the one after the failed read.
    expect(github.count("branchHead")).toBe(2);
    expect(await stateOf("first_sync_commit")).toBe(listed);
  });

  it("starts over when the push is too large to list at completion, and pauses when the rest doesn't fit", async () => {
    const fake = new FakeVaultBackend(notes(9));
    const github = counting(fake);
    expect(await searchLisboa()).toEqual(REBUILDING);
    await runAlarm(stub());
    await runAlarm(stub());
    fake.diffLimit = 2;
    const pushed = fake.push({
      "memory/notes/n0.md": "# Nota 0\n\nMudou para Recife.\n",
      "memory/notes/n1.md": "# Nota 1\n\nMudou para Belém.\n",
      "memory/notes/n2.md": "# Nota 2\n\nMudou para Manaus.\n",
      "memory/notes/nova.md": "# Nova\n\nMora em Natal.\n",
    });
    // The step that starts over has one read left for four files: the next one completes.
    expect(await hushed(stepsUntilSynced)).toBe(2);
    expect(await stateOf("head")).toBe(pushed);
    const fromNewHead = github.reads.filter((each) => each.commit === pushed);
    expect(fromNewHead.flatMap((each) => each.paths).sort()).toEqual([
      "memory/notes/n0.md",
      "memory/notes/n1.md",
      "memory/notes/n2.md",
      "memory/notes/nova.md",
    ]);
    expect(await workingCopy()).toEqual(fake.files());
  });

  it("starts over once a step, and takes a second rewrite in the next step", async () => {
    const fake = new FakeVaultBackend({ ...notes(9), [MARKER_PATH]: "marcador\n" });
    const github = counting(fake);
    const listed = (await fake.branchHead("main")) ?? "";
    expect(await searchLisboa()).toEqual(REBUILDING);
    await runAlarm(stub());
    await runAlarm(stub());
    // GitHub drops the listed commit; listing the new head, the history is rewritten again.
    const first = fake.forcePush({ ...fake.files(), [MARKER_PATH]: "marcador 2\n" });
    fake.prune(listed);
    const tree = fake.tree.bind(fake);
    let second = "";
    fake.tree = async (commit) => {
      const entries = await tree(commit);
      if (commit === first && second === "") {
        second = fake.forcePush({
          ...fake.files(),
          "memory/notes/n0.md": "# Nota 0\n\nMudou para Maceió.\n",
          [MARKER_PATH]: "marcador 3\n",
        });
      }
      return entries;
    };
    expect(await hushed(stepsUntilSynced)).toBe(2);
    expect(await stateOf("head")).toBe(second);
    expect(github.reads.filter((each) => each.commit === first)).toHaveLength(1);
    const fromSecond = github.reads.filter((each) => each.commit === second);
    expect(fromSecond.flatMap((each) => each.paths)).toEqual(["memory/notes/n0.md"]);
    expect(await stateOf("recovery_marker")).toBe(await gitBlobSha("marcador 3\n"));
    expect(await searched("Maceió")).toEqual(["memory/notes/n0.md"]);
    expect(await stateOf("failures")).toBe("0");
  });

  it("fails a read with its own error when the head moved by a push, or can't be read", async () => {
    const fake = new FakeVaultBackend(notes(9));
    const github = counting(fake, { failRead: () => true });
    const listed = await fake.branchHead("main");
    expect(await searchLisboa()).toEqual(REBUILDING);
    fake.push({ "memory/notes/nova.md": "# Nova\n" });
    await quietly(() => runAlarm(stub()));
    expect(await stateOf("failures")).toBe("1");
    expect(github.count("diff")).toBe(1);
    expect(await stateOf("first_sync_commit")).toBe(listed);
    // The head lookup fails too: no restart either.
    fake.branchHead = async () => {
      throw new Error("GitHub branch answered 502");
    };
    await setState("retry_at", "0");
    await quietly(() => runAlarm(stub()));
    expect(await stateOf("failures")).toBe("2");
    expect(github.count("diff")).toBe(1);
    expect(github.count("tree")).toBe(1);
    expect(await stateOf("first_sync_commit")).toBe(listed);
  });
});

describe("what a read leaves out, and the held files (#173, AC9 and AC10)", () => {
  it("deletes the row of a file a read leaves out, and completes without it", async () => {
    counting(new FakeVaultBackend(notes(9)), { leaveOut: "memory/notes/n3.md" });
    expect(await searchLisboa()).toEqual(REBUILDING);
    await stepsUntilSynced();
    const copy = await workingCopy();
    expect(Object.keys(copy)).toHaveLength(8);
    expect(copy).not.toHaveProperty("memory/notes/n3.md");
  });

  it("holds a note pushed with conflict markers, and indexes every other note", async () => {
    const files = notes(9);
    files["memory/notes/n2.md"] = "<<<<<<< HEAD\nLinha A.\n=======\nLinha Z.\n>>>>>>> x\n";
    counting(new FakeVaultBackend(files));
    expect(await searchLisboa()).toEqual(REBUILDING);
    await stepsUntilSynced();
    expect(await sql("SELECT path FROM held")).toEqual([{ path: "memory/notes/n2.md" }]);
    const notesSeen = Object.keys(files).filter(
      (path) => path.startsWith("memory/notes/") && path !== "memory/notes/n2.md",
    );
    expect(await currentPaths()).toEqual(notesSeen.sort());
  });
});

describe("a stopped step, and what a revert leaves (#173, AC11 and AC12)", () => {
  it("counts a step the isolate never finished as a failed round, and goes on after it", async () => {
    const github = counting(new FakeVaultBackend(notes(9)));
    expect(await searchLisboa()).toEqual(REBUILDING);
    await setState("first_sync_step", `${Date.now() - 60_000}`);
    await quietly(() => runAlarm(stub()));
    expect(await stateOf("failures")).toBe("1");
    expect(await stateOf("first_sync_step")).toBeNull();
    expect(github.count("read")).toBe(0);
    await setState("retry_at", "0");
    await stepsUntilSynced();
    expect(github.count("read")).toBe(5);
  });

  it("deletes a first sync's leftover rows and keys at the next sync", async () => {
    counting(new FakeVaultBackend(notes(3)));
    expect((await searchLisboa()).status).toBe(200);
    await sql(
      "INSERT INTO first_sync (path, blob_sha, content) VALUES ('memory/notes/velha.md', 'abc', 'Texto velho.')",
    );
    await setState("first_sync_commit", "f".repeat(40));
    await setState("first_sync_marker", "e".repeat(40));
    await setState("first_sync_step", "1");
    expect((await stub().syncNow()).ok).toBe(true);
    expect(await count("SELECT count(*) AS n FROM first_sync")).toBe(0);
    for (const key of ["first_sync_commit", "first_sync_marker", "first_sync_step"]) {
      expect(await stateOf(key), key).toBeNull();
    }
    expect((await v1("reader", "status")).body).toMatchObject({ index: "ready" });
  });
});
