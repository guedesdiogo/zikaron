// The operator's route and the call (#98): who may start a recovery, the body, the gate in the
// vault, the call's steps, the floor's refusals and the log. The test door stands in for Cloudflare's
// point-in-time recovery, which doesn't run here. Only synthetic data.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { MARKER_PATH } from "@zikaron/vault";
import type { FakeVaultBackend } from "@zikaron/vault/fake";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { replaceFirstSyncForTesting } from "../src/index.ts";
import type { MemoryWriteInput, NoteClaim } from "../src/notes.ts";
import type { RecoverResult } from "../src/recovery.ts";
import type { VaultEnv } from "../src/vault.ts";
import {
  AUD,
  type ClientName,
  IDS,
  mcp,
  OPERATOR,
  OPERATOR_AUD,
  personToken,
  runAlarm,
  send,
  signed,
  startIndexOver,
  useAccess,
  v1,
  vaultStub,
  vaultWith,
} from "./access.ts";
import { putBack, restart, save } from "./older-database.ts";
import { bookmarkAt, door, holdDoor } from "./recovery-door.ts";

const TOOL_AGENT: NoteClaim = { channel: "tool", source: "agent" };
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const CLIENTS: ClientName[] = ["reader", "builder", "claude-code", "other"];

const stub = () => vaultStub();

beforeEach(async () => {
  await useAccess();
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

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

function later(minutes: number): void {
  vi.setSystemTime(Date.now() + minutes * MINUTE);
}

/** A moment in the body's format. */
const moment = (at: number) => new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z");

/**
 * A vault after its first sync, whose floor is then 10 minutes old: a moment of the last minutes is
 * above it. The daily routine waits a day.
 */
async function started(files: Record<string, string> = {}): Promise<FakeVaultBackend> {
  const backend = vaultWith(files);
  await stub().read("README.md");
  await setState("lifecycle_after", `${Date.now() + DAY}`);
  later(10);
  return backend;
}

async function written(client: ClientName, input: MemoryWriteInput) {
  const result = await stub().writeNote(client, TOOL_AGENT, input);
  if (!result.ok) throw new Error(`not written: ${result.reason}`);
  return { path: result.path, version: result.version };
}

const note = (title: string) =>
  ({ title, body: "Uma linha.\n\nOutra linha.", kind: "note" }) as MemoryWriteInput;

/** A request to the operator's route with a JWT, or none: the status and the JSON body. */
async function operatorCall(
  body: unknown,
  token: string | null,
  init: { path?: string; method?: string; workerEnv?: VaultEnv; type?: string } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await send(
    null,
    init.path ?? "/operator/recovery",
    {
      method: init.method ?? "POST",
      ...(init.method === "GET"
        ? {}
        : { body: typeof body === "string" ? body : JSON.stringify(body) }),
      headers: {
        "Content-Type": init.type ?? "application/json",
        ...(token === null ? {} : { "Cf-Access-Jwt-Assertion": token }),
      },
    },
    init.workerEnv,
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const asOperator = async (body: unknown) => operatorCall(body, await personToken(OPERATOR));

async function recovered(result: RecoverResult) {
  if (!result.ok) throw new Error(`refused: ${result.reason}`);
  return result;
}

/** GitHub fails every call; the returned function brings it back. */
function githubDown(backend: FakeVaultBackend): () => void {
  const kept = { commit: backend.commit, branchHead: backend.branchHead };
  const down = async () => {
    throw new Error("GitHub answered 503");
  };
  Object.assign(backend, { commit: down, branchHead: down });
  return () => Object.assign(backend, kept);
}

const markerCommits = (backend: FakeVaultBackend) =>
  backend.commitRequests.filter((request) => request.writes.some((w) => w.path === MARKER_PATH));

describe("the gate at the edge (#98, cases 1 and 2)", () => {
  it("answers 404 to every request that is not the operator's, and calls nothing", async () => {
    const backend = await started();
    const body = { to: moment(Date.now() - MINUTE) };
    const tokens: [string, string | null][] = [
      ...(await Promise.all(
        CLIENTS.map(
          async (client) =>
            [client, await signed({ aud: [AUD], common_name: IDS[client] })] as [string, string],
        ),
      )),
      ["no credential", null],
      [
        "a service token on the operator's application",
        await signed({ aud: [OPERATOR_AUD], common_name: IDS.reader }),
      ],
      ["another person's login", await personToken("outra@exemplo.test")],
      ["the operator's login for the clients' audience", await personToken(OPERATOR, AUD)],
    ];
    for (const [label, token] of tokens) {
      expect(await operatorCall(body, token), label).toEqual({
        status: 404,
        body: { error: "not_found" },
      });
    }
    const operator = await personToken(OPERATOR);
    for (const init of [
      { method: "GET" },
      { path: "/operator" },
      { path: "/operator/other" },
      { path: "/operator/recovery/" },
    ]) {
      expect((await operatorCall(body, operator, init)).status, JSON.stringify(init)).toBe(404);
    }
    expect(door.calls).toEqual([]);
    expect(markerCommits(backend)).toEqual([]);

    const answer = await asOperator(body);
    expect(answer.status).toBe(200);
    expect(door.restores).toHaveLength(1);
  });

  it("answers 404 to the operator while either value is empty", async () => {
    await started();
    const body = { to: moment(Date.now() - MINUTE) };
    for (const empty of [{ ZIKARON_OPERATOR: "" }, { ACCESS_OPERATOR_AUD: "" }]) {
      const workerEnv = { ...env, ...empty } as VaultEnv;
      expect(
        (await operatorCall(body, await personToken(OPERATOR), { workerEnv })).status,
        JSON.stringify(empty),
      ).toBe(404);
    }
    expect(door.calls).toEqual([]);
  });

  it("gives the clients no tool and no route for it", async () => {
    await started();
    const listed = await mcp("reader", { id: 1, method: "tools/list" });
    const names = JSON.stringify(listed.body);
    expect(names).not.toMatch(/recover/i);
    for (const route of ["recover", "recovery", "syncNow"]) {
      expect((await v1("reader", route, { to: moment(Date.now() - MINUTE) })).status).toBe(404);
    }
    expect(door.calls).toEqual([]);
  });
});

describe("the body (#98, case 4)", () => {
  it.each<[string, unknown]>([
    ["no field", {}],
    ["two fields", { to: "2026-12-16T10:00:00Z", sync: true }],
    ["an array", []],
    ["a string", "texto"],
    ["not JSON", "{to"],
    ["sync false", { sync: false }],
    ["a moment with a space", { to: "2026-12-16 10:00:00Z" }],
    ["a moment without seconds", { to: "2026-12-16T10:00Z" }],
    ["a moment with milliseconds", { to: "2026-12-16T10:00:00.000Z" }],
    ["a day that doesn't exist", { to: "2026-02-30T10:00:00Z" }],
    ["an empty bookmark", { bookmark: "" }],
    ["a bookmark with a space", { bookmark: "b 1" }],
    ["a body over 4 KB", { bookmark: "b".repeat(5000) }],
    ["another field", { at: "2026-12-16T10:00:00Z" }],
  ])("refuses %s with invalid_input", async (_label, body) => {
    await started();
    expect(await asOperator(body)).toEqual({ status: 400, body: { error: "invalid_input" } });
    expect(door.calls).toEqual([]);
  });

  it("refuses a body that isn't sent as JSON, as a cross-site form would send it", async () => {
    await started();
    const operator = await personToken(OPERATOR);
    for (const type of ["text/plain", "application/x-www-form-urlencoded", ""]) {
      expect(await operatorCall({ sync: true }, operator, { type }), type).toEqual({
        status: 400,
        body: { error: "invalid_input" },
      });
    }
    expect(
      (await operatorCall({ sync: true }, operator, { type: "Application/JSON; charset=utf-8" }))
        .status,
    ).toBe(200);
    expect(door.calls).toEqual([]);
  });

  it("refuses a moment out of range, or one the door refuses, with invalid_moment", async () => {
    await started();
    for (const at of [Date.now() + MINUTE, Date.now() - 31 * DAY]) {
      expect(await asOperator({ to: moment(at) })).toEqual({
        status: 400,
        body: { error: "invalid_moment" },
      });
    }
    expect(door.calls).toEqual([]);
    door.refuseTime = true;
    expect(await asOperator({ to: moment(Date.now() - MINUTE) })).toEqual({
      status: 400,
      body: { error: "invalid_moment" },
    });
    expect(door.restores).toEqual([]);
  });
});

describe("the gate in the vault (#98, case 5)", () => {
  it("refuses writes while a call runs, and reads go on", async () => {
    const backend = await started();
    const own = await written("reader", note("Nota do reader"));
    await runAlarm(stub());
    // One context for the call and the test: workerd won't resolve a promise across two.
    const results = await runInDurableObject(stub(), async (instance) => {
      const held = holdDoor();
      const call = instance.recover({ to: Date.now() - MINUTE });
      await held.entered;
      const during = {
        write: await instance.write(
          "reader",
          [{ path: "memory/agent/reader/x.md", content: "x" }],
          "x",
        ),
        writeNote: await instance.writeNote("reader", TOOL_AGENT, note("Outra nota")),
        forgetNote: await instance.forgetNote("reader", own.path),
        archiveNote: await instance.archiveNote("reader", TOOL_AGENT, own.path, own.version),
        forget: await instance.forget([own.path]),
        read: (await instance.readNote("reader", own.path)).ok,
        search: await instance.search("reader", "Nota do reader", { k: 10 }),
      };
      door.refuseRestore = true;
      held.release();
      return { during, call: await call };
    });
    const unavailable = { ok: false, reason: "unavailable" };
    const { search, read, ...writes } = results.during;
    for (const [name, result] of Object.entries(writes)) expect(result, name).toEqual(unavailable);
    expect(read).toBe(true);
    expect(search.ok && search.notes.map((hit) => hit.path)).toContain(own.path);
    expect(await sql("SELECT id FROM queue")).toEqual([]);
    expect(results.call).toEqual({ ok: false, reason: "restore_refused" });
    // After a refusal, the gate opens.
    expect((await stub().writeNote("reader", TOOL_AGENT, note("Depois"))).ok).toBe(true);
    expect(markerCommits(backend)).toHaveLength(1);
  });

  it("refuses at the queue a write already past its first check", async () => {
    await started();
    const result = await runInDurableObject(stub(), async (instance) => {
      const write = instance.write(
        "reader",
        [{ path: "memory/agent/reader/y.md", content: "y" }],
        "y",
      );
      const call = instance.recover({ to: Date.now() - MINUTE });
      return { write: await write, call: await call };
    });
    expect(result.write).toEqual({ ok: false, reason: "unavailable" });
    expect(result.call.ok).toBe(true);
    expect(await sql("SELECT id FROM queue")).toEqual([]);
  });

  it("lets an alarm that started before the gate closed commit nothing, nor archive", async () => {
    const backend = await started({
      "memory/tasks/feita.md": "---\nkind: task\nstatus: done\n---\n\n# Feita\n\nAcabou.\n",
    });
    await written("reader", note("Na fila"));
    await setState("lifecycle_after", "0");
    const commits = backend.commitRequests.length;
    await runInDurableObject(stub(), async (instance) => {
      const alarm = instance.alarm();
      const call = instance.recover({ to: Date.now() - MINUTE });
      await alarm;
      expect((await call).ok).toBe(true);
    });
    // Only the marker's commit.
    expect(backend.commitRequests.length).toBe(commits + 1);
    expect(markerCommits(backend)).toHaveLength(1);
    expect(await sql("SELECT path FROM archived_tasks")).toEqual([]);
  });
});

describe("the gate in the daily routine (#98, case 5)", () => {
  it("ends a run the gate closes in its middle: no archive, and no failure", async () => {
    await started();
    await written("other", {
      title: "Lavar o carro",
      body: "Lavar o carro no sábado.",
      kind: "task",
      status: "done",
    } as MemoryWriteInput);
    await runAlarm(stub());
    await setState("lifecycle_after", "0");
    const logged = vi.spyOn(console, "log");
    const result = await runInDurableObject(stub(), async (instance) => {
      // The routine's first hash, as it rewrites the task, is where the gate closes.
      const digest = crypto.subtle.digest.bind(crypto.subtle);
      let call: Promise<RecoverResult> | undefined;
      const spy = vi.spyOn(crypto.subtle, "digest").mockImplementation((algorithm, data) => {
        call ??= instance.recover({ to: Date.now() - MINUTE });
        return digest(algorithm, data);
      });
      await instance.alarm();
      spy.mockRestore();
      return call === undefined ? null : await call;
    });
    expect(result?.ok).toBe(true);
    expect(await sql("SELECT path FROM archived_tasks")).toEqual([]);
    expect(await sql("SELECT id FROM queue")).toEqual([]);
    expect(await stateOf("last_error")).toBeNull();
    // The run ended at the gate: it didn't go on to count a failed task.
    expect(logged.mock.calls.map((call) => call[0])).not.toContain(
      "Vault: the daily routine looked at the tasks",
    );
    logged.mockRestore();
  });
});

describe("the call (#98, case 6)", () => {
  it("arms nothing when GitHub fails, or keeps moving", async () => {
    const backend = await started();
    const up = githubDown(backend);
    expect(await stub().recover({ to: Date.now() - MINUTE })).toEqual({
      ok: false,
      reason: "unavailable",
    });
    up();
    const commit = backend.commit;
    backend.commit = async () => ({ kind: "stale" });
    expect(await stub().recover({ to: Date.now() - MINUTE })).toEqual({
      ok: false,
      reason: "unavailable",
    });
    backend.commit = commit;
    expect(door.restores).toEqual([]);
    expect(backend.files()[MARKER_PATH]).toBeUndefined();
    expect(await stateOf("recovery_marker")).toBeNull();
  });

  it("answers unavailable for a marker that lands with its answer lost, and the next sync is not behind", async () => {
    const backend = await started();
    const commit = backend.commit.bind(backend);
    backend.commit = async (request) => {
      await commit(request);
      throw new Error("the connection dropped");
    };
    expect(await stub().recover({ to: Date.now() - MINUTE })).toEqual({
      ok: false,
      reason: "unavailable",
    });
    backend.commit = commit;
    expect(backend.files()[MARKER_PATH]).toBeDefined();
    await runAlarm(stub());
    expect(await stateOf("recovery_report")).toBeNull();
  });

  it("keeps the known marker when the commit fails before landing, so a later snapshot is not behind", async () => {
    const backend = await started();
    // An older marker lands: the door refuses that restore.
    door.refuseRestore = true;
    expect((await stub().recover({ to: Date.now() - MINUTE })).ok).toBe(false);
    door.refuseRestore = false;
    const known = await stateOf("recovery_marker");
    expect(known).not.toBeNull();
    const commit = backend.commit;
    backend.commit = async () => {
      throw new Error("GitHub answered 502");
    };
    expect(await stub().recover({ to: Date.now() - MINUTE })).toEqual({
      ok: false,
      reason: "unavailable",
    });
    backend.commit = commit;
    expect(await stateOf("recovery_marker")).toBe(known);
    // The owner rewrites the history: the sync takes a snapshot, which has the older marker.
    await written("reader", note("Na fila"));
    backend.forcePush({ ...backend.files(), "memory/notes/dono.md": "# Do dono\n\nNova.\n" });
    await runAlarm(stub());
    expect(await stateOf("recovery_report")).toBeNull();
    expect(await sql("SELECT reason FROM conflicts")).toEqual([]);
  });

  it("answers unavailable while the index is rebuilt in steps, and moves nothing", async () => {
    const backend = await started();
    const head = await stateOf("head");
    await startIndexOver(stub());
    expect(await stub().recover({ to: Date.now() - MINUTE })).toEqual({
      ok: false,
      reason: "unavailable",
    });
    backend.push({ "memory/notes/dono.md": "# Do dono\n\nNova.\n" });
    expect(await asOperator({ sync: true })).toEqual({
      status: 503,
      body: { error: "unavailable" },
    });
    expect(await stateOf("head")).toBe(head);
    expect(door.calls).toEqual([]);
    expect(markerCommits(backend)).toEqual([]);
  });

  it("refuses a target at the floor, and one that a rewritten history met by the retry lowers below it", async () => {
    const backend = await started();
    const first = await stub().recover({ bookmark: bookmarkAt(Date.now() - 20 * MINUTE) });
    expect(first).toMatchObject({ ok: false, reason: "erased_after", cause: "first_sync" });
    expect(markerCommits(backend)).toEqual([]);
    const commit = backend.commit.bind(backend);
    let calls = 0;
    backend.commit = async (request) => {
      calls += 1;
      if (calls === 1) {
        backend.forcePush({ ...backend.files(), "memory/notes/nova.md": "# Nova\n\nDo dono.\n" });
        return { kind: "stale" };
      }
      return commit(request);
    };
    const second = await stub().recover({ to: Date.now() - MINUTE });
    backend.commit = commit;
    expect(second).toMatchObject({ ok: false, reason: "erased_after", cause: "erasure" });
    // The marker landed on the retry, and this database knows it.
    expect(markerCommits(backend)).toHaveLength(1);
    expect(door.restores).toEqual([]);
  });

  it("arms the restore and restarts the object, and the sync answers the report", async () => {
    const backend = await started();
    await written("reader", note("Na fila"));
    const target = Date.now() - MINUTE;
    const answer = await asOperator({ to: moment(target) });
    expect(answer.status).toBe(200);
    const recovery = await stateOf("recovery_marker");
    expect(answer.body).toEqual({
      recovery,
      undo: bookmarkAt(Date.now()),
      left: 1,
    });
    expect(markerCommits(backend)).toHaveLength(1);
    expect(door.restores).toEqual([bookmarkAt(Math.floor(target / 1000) * 1000)]);
    expect(door.restarts).toBe(1);
    // The new object is not armed: a second call may run.
    expect((await stub().recover({ to: Date.now() - MINUTE })).ok).toBe(true);
    expect(await stub().recover({ to: Date.now() - MINUTE })).toEqual({
      ok: false,
      reason: "recovery_armed",
    });
    // The sync restarts the armed object first.
    const synced = await asOperator({ sync: true });
    expect(door.restarts).toBe(2);
    expect(synced).toEqual({ status: 200, body: { recovery: null } });
  });

  it("opens the gate when the door refuses the restore, and the next sync is not behind", async () => {
    await started();
    door.refuseRestore = true;
    expect(await asOperator({ to: moment(Date.now() - MINUTE) })).toEqual({
      status: 422,
      body: { error: "restore_refused" },
    });
    expect((await stub().writeNote("reader", TOOL_AGENT, note("Depois"))).ok).toBe(true);
    await runAlarm(stub());
    expect(await stateOf("recovery_report")).toBeNull();
    expect(door.restarts).toBe(0);
  });

  it("brings the waiting writes back set aside after an undo", async () => {
    const backend = await started();
    const first = await asOperator({ to: moment(Date.now() - MINUTE) });
    expect(first.status).toBe(200);
    expect(await asOperator({ sync: true })).toEqual({ status: 200, body: { recovery: null } });
    const waiting = await written("reader", note("Esperando"));
    const saved = await save(stub());
    later(1);
    const undo = await asOperator({ bookmark: first.body.undo });
    expect(undo.status).toBe(200);
    expect(undo.body.left).toBe(1);
    await putBack(stub(), saved);
    const synced = await asOperator({ sync: true });
    expect(synced.status).toBe(200);
    expect(synced.body).toMatchObject({ recovery: undo.body.recovery, queueSetAside: 1 });
    expect(await sql("SELECT client, path, reason FROM conflicts")).toEqual([
      { client: "reader", path: waiting.path, reason: "recovery" },
    ]);
    expect(markerCommits(backend)).toHaveLength(2);
  });
});

describe("a first sync in steps (#173, AC15)", () => {
  it("answers `rebuilding` to the sync and to a recovery while it runs, and 200 once it completes", async () => {
    // Steps of one read of one file: the three files don't fit the first call.
    replaceFirstSyncForTesting({ reads: 1, readSize: 1 });
    const backend = vaultWith({ "memory/notes/a.md": "# A\n", "memory/notes/b.md": "# B\n" });
    const rebuilding = { status: 503, body: { error: "rebuilding" } };
    expect(await asOperator({ sync: true })).toEqual(rebuilding);
    expect(await asOperator({ to: moment(Date.now() - MINUTE) })).toEqual(rebuilding);
    expect(await asOperator({ sync: true })).toEqual(rebuilding);
    expect(door.calls).toEqual([]);
    expect(markerCommits(backend)).toEqual([]);
    expect(await stateOf("head")).toBeNull();
    while ((await stateOf("head")) === null) await runAlarm(stub());
    expect(await asOperator({ sync: true })).toEqual({ status: 200, body: { recovery: null } });
  });

  it("answers `unavailable` when GitHub fails before the first sync lists anything", async () => {
    const backend = vaultWith({});
    backend.tree = async () => {
      throw new Error("GitHub answered 503");
    };
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await asOperator({ sync: true })).toEqual({
        status: 503,
        body: { error: "unavailable" },
      });
      expect(await asOperator({ to: moment(Date.now() - MINUTE) })).toEqual({
        status: 503,
        body: { error: "unavailable" },
      });
    } finally {
      quiet.mockRestore();
    }
    expect(door.calls).toEqual([]);
  });
});

describe("the floor's refusals (#98, case 11b)", () => {
  it("refuses a target before an erasure, a rewritten history or the first sync, or while pending", async () => {
    const backend = await started({ "memory/notes/apagar.md": "# Apagar\n\nDo dono.\n" });
    const synced = (await stateOf("erased_at")) ?? "";
    const beforeFirst = await stub().recover({ to: Date.now() - 20 * MINUTE });
    expect(beforeFirst).toEqual({
      ok: false,
      reason: "erased_after",
      after: moment(Date.now() - 10 * MINUTE),
      cause: "first_sync",
    });
    later(10);
    backend.push({ "memory/notes/apagar.md": null });
    expect((await stub().forget(["memory/notes/apagar.md"])).ok).toBe(true);
    expect(((await stateOf("erased_at")) ?? "") > synced).toBe(true);
    expect(await stub().recover({ to: Date.now() - MINUTE })).toMatchObject({
      reason: "erased_after",
      cause: "erasure",
    });
    later(10);
    backend.forcePush({ ...backend.files(), "memory/notes/outra.md": "# Outra\n\nDo dono.\n" });
    await runAlarm(stub());
    expect(await stub().recover({ to: Date.now() - MINUTE })).toMatchObject({
      reason: "erased_after",
      after: moment(Date.now()),
      cause: "erasure",
    });
    // The floor stays pending while its bookmark can't be read.
    await setState("erasing", "erasure");
    door.failBookmark = true;
    expect(await stub().recover({ bookmark: bookmarkAt(Date.now() + MINUTE) })).toEqual({
      ok: false,
      reason: "erased_after",
      after: null,
      cause: "pending",
    });
    door.failBookmark = false;
    backend.push({ "memory/notes/mais.md": "# Mais\n\nDo dono.\n" });
    await runAlarm(stub());
    expect(await stateOf("erasing")).toBeNull();
    later(10);
    expect((await stub().recover({ bookmark: bookmarkAt(Date.now() - MINUTE) })).ok).toBe(true);
    expect(door.restores).toEqual([bookmarkAt(Date.now() - MINUTE)]);
  });

  it("refuses the undo of a recovery after a forget", async () => {
    const backend = await started({ "memory/notes/apagar.md": "# Apagar\n\nDo dono.\n" });
    const first = await recovered(await stub().recover({ to: Date.now() - MINUTE }));
    await restart(stub());
    later(1);
    backend.push({ "memory/notes/apagar.md": null });
    expect((await stub().forget(["memory/notes/apagar.md"])).ok).toBe(true);
    expect(await stub().recover({ bookmark: first.undo })).toMatchObject({
      ok: false,
      reason: "erased_after",
      cause: "erasure",
    });
  });
});

describe("the log (#98, case 13b)", () => {
  it("says a recovery was set or refused with codes and counts only", async () => {
    const backend = await started();
    const secret = await written("reader", note("Título secreto da nota"));
    const lines: unknown[][] = [];
    for (const level of ["log", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        lines.push(args);
      });
    }
    const refused = await stub().recover({ bookmark: bookmarkAt(0) });
    const set = await recovered(await stub().recover({ to: Date.now() - 5 * MINUTE }));
    await stub().recover({ bookmark: bookmarkAt(Date.now()) });
    vi.restoreAllMocks();
    expect(refused.ok).toBe(false);
    expect(lines).toEqual([
      ["Vault: recovery refused", { reason: "erased_after", cause: "first_sync" }],
      ["Vault: recovery set", { target: "moment", minutesBack: 5, left: 1 }],
      ["Vault: recovery refused", { reason: "recovery_armed" }],
    ]);
    const all = JSON.stringify(lines);
    for (const text of [secret.path, "Título secreto", set.recovery, set.undo, "b-"]) {
      expect(all).not.toContain(text);
    }
    expect(markerCommits(backend)).toHaveLength(1);
  });
});
