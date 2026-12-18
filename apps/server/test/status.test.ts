// What needs the owner (#115): the status, its counts under each client's policy, and what the
// server records to answer it. Only synthetic data.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { coreBlock, MemoryIndex, ownTextUntainted } from "@zikaron/memory";
import type { FakeVaultBackend } from "@zikaron/vault/fake";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseClients, readerPolicy } from "../src/identity.ts";
import { replaceBackendForTesting, replaceRebuildForTesting } from "../src/index.ts";
import type { MemoryWriteInput, NoteClaim, VaultStatus } from "../src/notes.ts";
import { addUntainted } from "../src/vault.ts";
import {
  type ClientName,
  runAlarm,
  startIndexOver,
  tool,
  useAccess,
  v1,
  vaultStub,
  vaultWith,
} from "./access.ts";

const CLIENTS = ["reader", "builder", "other"] as const;
const TOOL_AGENT: NoteClaim = { channel: "tool", source: "agent" };
const TOOL_EXTERNAL: NoteClaim = { channel: "tool", source: "external", evidence: "web:pagina/1" };
const LINES = "Linha A.\n\nLinha B.\n\nLinha C.\n\nLinha D.\n\nLinha E.";
const MINUTE = 60_000;
const DAY = 86_400_000;

const stub = () => vaultStub();

beforeEach(async () => {
  await useAccess();
});

async function sql<T = Record<string, unknown>>(query: string, ...bindings: unknown[]) {
  return runInDurableObject(
    stub(),
    (_instance, state) => state.storage.sql.exec(query, ...bindings).toArray() as T[],
  );
}

const setState = (key: string, value: string) =>
  sql("INSERT OR REPLACE INTO state (key, value) VALUES (?, ?)", key, value);

async function status(client: ClientName): Promise<VaultStatus> {
  const result = await stub().status(client);
  if (!result.ok) throw new Error(`status refused: ${result.reason}`);
  return result;
}

async function written(client: ClientName, claim: NoteClaim, input: MemoryWriteInput) {
  const result = await stub().writeNote(client, claim, input);
  if (!result.ok) throw new Error(`not written: ${result.reason}`);
  return { path: result.path, version: result.version };
}

/** A vault after its first sync; the daily routine waits an hour unless a case says otherwise. */
async function started(): Promise<FakeVaultBackend> {
  const backend = vaultWith();
  await stub().read("README.md");
  await setState("lifecycle_after", `${Date.now() + 60 * MINUTE}`);
  return backend;
}

/** A note `client` wrote and committed. */
async function committed(
  backend: FakeVaultBackend,
  client: ClientName,
  claim: NoteClaim,
  title: string,
) {
  const note = await written(client, claim, { title, body: LINES, kind: "note" });
  await runAlarm(stub());
  return { ...note, text: backend.files()[note.path] ?? "" };
}

/**
 * A new version of a committed note, queued, which the owner's overlapping push then beats. The
 * first version is `agent`, so the client can read it to write over it; `claim` is the lost one's.
 */
async function lostToTheOwner(
  backend: FakeVaultBackend,
  client: ClientName,
  claim: NoteClaim,
  title: string,
) {
  const first = await committed(backend, client, TOOL_AGENT, title);
  await written(client, claim, {
    title,
    body: LINES.replace("Linha E.", "Linha E, revista."),
    kind: "note",
    path: first.path,
    version: first.version,
  });
  const commit = backend.commit;
  backend.commit = async () => {
    throw new Error("GitHub commit answered 502");
  };
  backend.push({
    [first.path]: first.text
      .replace(/^updated: .*$/m, "updated: 2026-12-01T00:00:00.000Z")
      .replace("Linha E.", "Linha E, do dono."),
  });
  await runAlarm(stub());
  backend.commit = commit;
  await runAlarm(stub());
  return first.path;
}

/** The owner pushes a committed note with conflict markers. */
const withMarkers = (text: string) =>
  text.replace("Linha C.", "<<<<<<< HEAD\nLinha C, do dono.\n=======\nLinha C, outra.\n>>>>>>> x");

/** GitHub refuses, on its own, every commit that writes `path`. */
function refusing(backend: FakeVaultBackend, path: string): void {
  const commit = backend.commit.bind(backend);
  backend.commit = async (request) =>
    request.writes.some((write) => write.path === path)
      ? { kind: "refused", reason: "UNPROCESSABLE" }
      : commit(request);
}

async function roundsUntil(test: () => Promise<boolean>, max = 15): Promise<void> {
  for (let round = 0; round < max && !(await test()); round += 1) await runAlarm(stub());
  expect(await test()).toBe(true);
}

const ZERO_LOST = { ownerWon: 0, refused: 0, recovery: 0, lastAt: null };

describe("the status (#115)", () => {
  it("1. answers a fresh vault with nothing waiting", async () => {
    await started();
    for (const client of CLIENTS) {
      const answer = await status(client);
      expect(answer).toMatchObject({
        ok: true,
        index: "ready",
        pending: 0,
        held: 0,
        queued: 0,
        lost: ZERO_LOST,
      });
      expect(answer.sync).toMatchObject({ stopped: false, failures: 0, lastError: null });
      expect(answer.sync.lastSyncAt).not.toBeNull();
    }
  });

  it("2. counts a write the owner's edit beat, for its writer only", async () => {
    const backend = await started();
    await lostToTheOwner(backend, "other", TOOL_AGENT, "Plano da viagem");
    const lost = (await status("other")).lost;
    expect([lost.ownerWon, lost.refused]).toEqual([1, 0]);
    expect(lost.lastAt).not.toBeNull();
    for (const client of ["reader", "builder"] as const) {
      expect((await status(client)).lost, client).toEqual(ZERO_LOST);
    }
  });

  it("3. counts a write GitHub refused on its own", async () => {
    const backend = await started();
    const bad = await written("other", TOOL_AGENT, { title: "Ruim", body: "Texto.", kind: "note" });
    await written("other", TOOL_AGENT, { title: "Boa", body: "Texto.", kind: "note" });
    refusing(backend, bad.path);
    await roundsUntil(async () => (await status("other")).lost.refused === 1);
    expect((await status("other")).queued).toBe(0);
  });

  it("4. shows a lone refused write as queued and stopped, until another write goes through", async () => {
    const backend = await started();
    const bad = await written("other", TOOL_AGENT, { title: "Ruim", body: "Texto.", kind: "note" });
    refusing(backend, bad.path);
    await runAlarm(stub());
    await runAlarm(stub());
    const stuck = await status("other");
    expect([stuck.queued, stuck.sync.stopped, stuck.lost.refused]).toEqual([1, true, 0]);
    await written("other", TOOL_AGENT, { title: "Boa", body: "Texto.", kind: "note" });
    await roundsUntil(async () => (await status("other")).lost.refused === 1);
    expect((await status("other")).queued).toBe(0);
  });

  it("5. counts a held file for the client whose version it shows, until the owner resolves it", async () => {
    const backend = await started();
    const note = await committed(backend, "other", TOOL_AGENT, "Retida");
    backend.push({ [note.path]: withMarkers(note.text) });
    await runAlarm(stub());
    expect((await status("other")).held).toBe(1);
    for (const client of ["reader", "builder"] as const) {
      expect((await status(client)).held, client).toBe(0);
    }
    const read = await stub().readNote("other", note.path);
    if (!read.ok) throw new Error("not read");
    await written("other", TOOL_AGENT, {
      title: "Retida",
      body: "Outra versão.",
      kind: "note",
      path: note.path,
      version: read.version,
    });
    expect([(await status("other")).held, (await status("other")).queued]).toEqual([1, 0]);
    backend.push({ [note.path]: note.text.replace("Linha C.", "Linha C, do dono.") });
    await runAlarm(stub());
    expect((await status("other")).held).toBe(0);
  });

  it("6. says the sync stopped after two failed rounds, or 30 minutes with no good sync", async () => {
    const backend = await started();
    const branchHead = backend.branchHead;
    backend.branchHead = async () => {
      throw new Error("GitHub answered 503");
    };
    await runAlarm(stub());
    expect((await status("reader")).sync).toMatchObject({ stopped: false, failures: 1 });
    await runAlarm(stub());
    for (const client of CLIENTS) {
      const { sync } = await status(client);
      expect([sync.stopped, sync.failures, sync.lastError?.code], client).toEqual([
        true,
        2,
        "sync",
      ]);
    }
    const before = (await status("reader")).sync.lastSyncAt;
    backend.branchHead = branchHead;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await runAlarm(stub());
    const after = (await status("reader")).sync;
    expect([after.stopped, after.failures, after.lastError?.code]).toEqual([false, 0, "sync"]);
    expect(after.lastSyncAt).not.toBe(before);
    expect(await sql("SELECT rounds, ended_at IS NOT NULL AS ended FROM sync_stops")).toEqual([
      { rounds: 2, ended: 1 },
    ]);

    await setState("synced_at", `${Date.now() - 31 * MINUTE}`);
    expect((await status("reader")).sync).toMatchObject({ stopped: true, failures: 0 });
    await sql("DELETE FROM state WHERE key = 'synced_at'");
    expect((await status("reader")).sync).toMatchObject({ stopped: false, lastSyncAt: null });
    await setState("synced_at", `${Date.now() - 120 * MINUTE}`);
    await runAlarm(stub());
    expect(
      await sql("SELECT rounds FROM sync_stops WHERE ended_at IS NOT NULL ORDER BY id"),
    ).toEqual([{ rounds: 2 }, { rounds: 0 }]);
    expect((await status("reader")).sync.stopped).toBe(false);
  });

  it("7. records the index's, the daily routine's and the rebuild's errors by their code", async () => {
    await started();
    await sql("DELETE FROM state WHERE key = 'index_head'");
    await sql("DROP TABLE versions");
    await runAlarm(stub());
    expect((await status("reader")).sync).toMatchObject({ failures: 0 });
    expect((await status("reader")).sync.lastError?.code).toBe("index");
  });

  it("7. records the daily routine's error", async () => {
    await started();
    await sql("DROP TABLE archived_tasks");
    await setState("lifecycle_after", "0");
    await runAlarm(stub());
    expect((await status("reader")).sync.lastError?.code).toBe("routine");
  });

  it("7. records a rebuild step's error", async () => {
    await started();
    await startIndexOver(stub());
    replaceRebuildForTesting({ fail: 1 });
    await runAlarm(stub());
    expect((await status("reader")).sync.lastError?.code).toBe("rebuild");
  });

  it("8. answers during a rebuild, with no count from the partial index", async () => {
    await started();
    await startIndexOver(stub());
    const answer = await v1("reader", "status");
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({
      index: "rebuilding",
      pending: null,
      held: null,
      queued: null,
    });
    expect((await v1("reader", "search", { query: "x" })).status).toBe(503);
  });

  it("9. answers with the index behind, and doesn't move it", async () => {
    await started();
    const commit = await sql<{ value: string }>(
      "SELECT value FROM state WHERE key = 'index_commit'",
    );
    await sql("DELETE FROM state WHERE key = 'index_visible'");
    const answer = await status("reader");
    expect([answer.index, answer.pending, answer.held, answer.queued]).toEqual([
      "behind",
      null,
      null,
      null,
    ]);
    expect(await sql("SELECT value FROM state WHERE key = 'index_commit'")).toEqual(commit);
  });

  it("10. never calls GitHub, and starts nothing on a vault never synced", async () => {
    const backend = await started();
    const calls = (
      ["defaultBranch", "branchHead", "snapshot", "tree", "read", "diff", "commit"] as const
    ).map((name) =>
      vi.spyOn(backend, name).mockImplementation(async () => {
        throw new Error("GitHub answered 503");
      }),
    );
    expect((await status("reader")).ok).toBe(true);
    for (const call of calls) expect(call).not.toHaveBeenCalled();

    const fresh = vaultWith();
    const spies = (
      ["defaultBranch", "branchHead", "snapshot", "tree", "read", "diff", "commit"] as const
    ).map((name) => vi.spyOn(fresh, name));
    const other = env.VAULT.getByName("nunca-sincronizado");
    const alarm = () => runInDurableObject(other, (_instance, state) => state.storage.getAlarm());
    expect(await alarm()).toBeNull();
    const answer = await other.status("reader");
    expect(answer).toMatchObject({ ok: true, index: "behind", sync: { lastSyncAt: null } });
    expect(await alarm()).toBeNull();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it("11. tells a privileged client nothing of a tainted note, and a plain one nothing of an exposed client's", async () => {
    const backend = await started();
    const outside = await written("reader", TOOL_EXTERNAL, {
      title: "De fora",
      body: "Texto.",
      kind: "note",
    });
    await written("builder", TOOL_AGENT, { title: "Do builder", body: "Texto.", kind: "note" });
    const builderList = await v1("builder", "pending");
    expect((await status("builder")).pending).toBe(1);
    expect((builderList.body.notes as unknown[]).length).toBe(1);
    const otherList = (await v1("other", "pending")).body.notes as { path: string }[];
    expect(otherList.map((note) => note.path)).not.toContain(outside.path);
    expect((await status("other")).pending).toBe(otherList.length);

    const tainted = await committed(backend, "builder", TOOL_EXTERNAL, "Externa do builder");
    const plain = await committed(backend, "other", TOOL_AGENT, "Do other");
    backend.push({
      [tainted.path]: withMarkers(tainted.text),
      [plain.path]: withMarkers(plain.text),
    });
    await runAlarm(stub());
    expect((await status("builder")).held).toBe(0);
    expect((await status("other")).held).toBe(1);

    const commit = backend.commit;
    backend.commit = async () => {
      throw new Error("GitHub commit answered 502");
    };
    await written("builder", TOOL_EXTERNAL, { title: "Na fila", body: "Texto.", kind: "note" });
    await written("other", TOOL_AGENT, { title: "Na fila do other", body: "Texto.", kind: "note" });
    expect((await status("builder")).queued).toBe(0);
    expect((await status("other")).queued).toBe(1);
    backend.commit = commit;
    await runAlarm(stub());

    await lostToTheOwner(backend, "builder", TOOL_EXTERNAL, "Perdida do builder");
    await lostToTheOwner(backend, "other", TOOL_AGENT, "Perdida do other");
    expect((await status("builder")).lost).toEqual(ZERO_LOST);
    expect((await status("other")).lost.ownerWon).toBe(1);

    // 15. Each row carries what its text says, and a row with no mark doesn't count for builder.
    const rows = await sql<{
      client: string;
      path: string;
      content: string | null;
      untainted: number;
    }>("SELECT client, path, content, untainted FROM conflicts");
    expect(rows.length).toBeGreaterThanOrEqual(2);
    for (const row of rows) {
      expect(row.untainted, row.client).toBe(
        ownTextUntainted(row.client, row.path, row.content) ? 1 : 0,
      );
    }
    await sql(
      "INSERT INTO conflicts (client, path, content, reason, at) VALUES ('builder', 'memory/notes/velha.md', NULL, 'refused', ?)",
      Date.now(),
    );
    expect((await status("builder")).lost).toEqual(ZERO_LOST);
  });

  it("12. refuses an unknown client, and answers 503 with the vault off", async () => {
    await started();
    expect(await stub().status("ninguem")).toEqual({ ok: false, reason: "unauthorized" });
    replaceBackendForTesting(null);
    expect(await stub().status("reader")).toEqual({ ok: false, reason: "vault_off" });
    expect(await v1("reader", "status")).toEqual({
      status: 503,
      body: { ok: false, reason: "vault_off" },
    });
  });

  it("13, 16. keeps every lost write (D1 a), and counts the server's for no client", async () => {
    await started();
    const at = Date.now() - 30 * DAY;
    await sql(
      `INSERT INTO conflicts (client, path, content, reason, at, untainted) VALUES
         ('other', 'memory/notes/antiga.md', NULL, 'owner_won', ?, 1),
         ('zikaron', 'memory/notes/do-servidor.md', NULL, 'refused', ?, 1)`,
      at,
      at,
    );
    const lost = (await status("other")).lost;
    expect([lost.ownerWon, lost.refused, lost.lastAt]).toEqual([1, 0, new Date(at).toISOString()]);
    for (const client of ["reader", "builder"] as const) {
      expect((await status(client)).lost, client).toEqual(ZERO_LOST);
    }
  });

  it("15. counts a write a recovery of the database set aside, and names it (#98)", async () => {
    await started();
    const at = Date.now() - DAY;
    await sql(
      `INSERT INTO conflicts (client, path, content, reason, at, untainted) VALUES
         ('other', 'memory/notes/na-janela.md', NULL, 'recovery', ?, 1)`,
      at,
    );
    expect((await status("other")).lost).toEqual({
      ownerWon: 0,
      refused: 0,
      recovery: 1,
      lastAt: new Date(at).toISOString(),
    });
    const line = (await tool("other", "memory_status", {})).text.split("\n").at(-1);
    expect(line).toMatch(
      /^Your writes that did not reach the vault: 1 \(the owner's edit won: 0; GitHub refused: 0; a recovery of the database set it aside: 1\)/,
    );
  });

  it("14. logs nothing", async () => {
    await started();
    const spies = (["log", "warn", "error", "info", "debug"] as const).map((level) =>
      vi.spyOn(console, level),
    );
    await status("reader");
    await v1("other", "status");
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it("17. adds the column and its index to a vault of today's shape, once", async () => {
    await started();
    await runInDurableObject(stub(), (_instance, state) => {
      const run = (query: string) => state.storage.sql.exec(query).toArray();
      run("DROP TABLE conflicts");
      run(`CREATE TABLE conflicts (
        id INTEGER PRIMARY KEY,
        client TEXT NOT NULL,
        path TEXT NOT NULL,
        content TEXT,
        reason TEXT NOT NULL CHECK (reason IN ('owner_won', 'refused')),
        at INTEGER NOT NULL
      )`);
      run(
        "INSERT INTO conflicts (client, path, content, reason, at) VALUES ('other', 'memory/notes/a.md', NULL, 'refused', 1)",
      );
      addUntainted(state.storage.sql);
      const shape = () => [
        run("SELECT name FROM pragma_table_info('conflicts') WHERE name = 'untainted'"),
        run("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'conflicts_listing'"),
        run("SELECT untainted FROM conflicts"),
      ];
      const once = shape();
      addUntainted(state.storage.sql);
      expect(shape()).toEqual(once);
      expect(once).toEqual([
        [{ name: "untainted" }],
        [{ name: "conflicts_listing" }],
        [{ untainted: null }],
      ]);
    });
  });
});

describe("the core's line (#115)", () => {
  const DETAILS = "memory_status or /v1/status has the details.";
  const PINNED = "---\npinned: true\n---\n\n# Lembrete fixo\n\nSempre à vista.\n";

  async function core(client: ClientName): Promise<{ text: string; paths: string[] }> {
    const answer = await stub().core(client);
    if ("reason" in answer) throw new Error(answer.reason);
    return answer;
  }
  const idOf = (text: string) => /^<memory-([0-9a-f]{16}) /.exec(text)?.[1] ?? "";
  const lineOf = async (client: ClientName) => {
    const { text } = await core(client);
    const second = text.split("\n")[1] ?? "";
    return second.startsWith("zikaron: ") ? second.replace(` [${idOf(text)}]`, "") : null;
  };
  /** The client's core, and `coreBlock` with no line over the same index, the ids replaced. */
  async function today(client: ClientName) {
    const clients = parseClients(env.ZIKARON_CLIENTS);
    const configured = [...clients.values()].find((each) => each.name === client);
    if (configured === undefined) throw new Error("no such client");
    const answer = await core(client);
    const expected = await runInDurableObject(stub(), (_instance, state) =>
      coreBlock(new MemoryIndex(state.storage), {
        agentId: client,
        budgetTokens: 1_000,
        now: Date.now(),
        reader: readerPolicy(configured, clients),
      }),
    );
    const plain = (text: string) => text.replaceAll(idOf(text), "x");
    return { got: plain(answer.text), expected: plain(expected.text) };
  }

  it("says the sync stopped, in every client's core", async () => {
    await started();
    await setState("failures", "2");
    for (const client of CLIENTS) {
      expect(await lineOf(client), client).toBe(
        `zikaron: the sync with GitHub stopped. ${DETAILS}`,
      );
    }
  });

  it("counts the pending notes the client sees, and is the whole block with no note", async () => {
    await started();
    for (const title of ["Primeira", "Segunda"]) {
      await written("other", TOOL_AGENT, { title, body: "Texto.", kind: "note" });
    }
    const { text, paths } = await core("other");
    expect(paths).toEqual([]);
    expect(text.split("\n")).toEqual([
      expect.stringMatching(/^<memory-[0-9a-f]{16} note=".*the server's, not a note: .*">$/),
      `zikaron: 2 notes you can see wait for the owner's "yes". ${DETAILS} [${idOf(text)}]`,
      `</memory-${idOf(text)}>`,
    ]);
  });

  it("joins the clauses, and says one held note in the singular", async () => {
    const backend = await started();
    const note = await committed(backend, "other", TOOL_AGENT, "Retida");
    backend.push({ [note.path]: withMarkers(note.text) });
    await runAlarm(stub());
    await written("other", TOOL_AGENT, { title: "Pendente", body: "Texto.", kind: "note" });
    await setState("failures", "2");
    expect(await lineOf("other")).toBe(
      `zikaron: the sync with GitHub stopped; 2 notes you can see wait for the owner's "yes"; 1 of your notes is held by a conflict the owner has to resolve. ${DETAILS}`,
    );
  });

  it("with nothing waiting, or when the counts fail, is today's core", async () => {
    vaultWith({ "memory/notes/lembrete.md": PINNED });
    await stub().read("README.md");
    await setState("lifecycle_after", `${Date.now() + 60 * MINUTE}`);
    const quiet = await today("other");
    expect(quiet.got).toBe(quiet.expected);
    expect(quiet.got).toContain("## Lembrete fixo");

    await written("other", TOOL_AGENT, { title: "Pendente", body: "Texto.", kind: "note" });
    expect(await lineOf("other")).not.toBeNull();
    await sql("DROP TABLE held");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = await today("other");
    expect(failing.got).toBe(failing.expected);
    expect(failing.got).not.toContain("zikaron:");
    expect(JSON.stringify(logged.mock.calls)).not.toContain("Pendente");
  });

  it("says the sync stopped to builder when a lone refused write of other's stopped the rounds", async () => {
    const backend = await started();
    const bad = await written("other", TOOL_AGENT, { title: "Ruim", body: "Texto.", kind: "note" });
    refusing(backend, bad.path);
    await runAlarm(stub());
    await runAlarm(stub());
    expect(await lineOf("builder")).toMatch(/^zikaron: the sync with GitHub stopped[;.]/);
  });

  it("gives builder no line for reader's tainted note or its own tainted held note", async () => {
    const backend = await started();
    await written("reader", TOOL_EXTERNAL, { title: "De fora", body: "Texto.", kind: "note" });
    const tainted = await committed(backend, "builder", TOOL_EXTERNAL, "Externa do builder");
    backend.push({ [tainted.path]: withMarkers(tainted.text) });
    await runAlarm(stub());
    expect(await lineOf("builder")).toBeNull();
    expect((await status("builder")).held).toBe(0);
  });
});
