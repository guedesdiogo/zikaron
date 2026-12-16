// The sync that finds the database behind the vault (#98): the marker, the repair of the marks and
// of the queue, the floor of what was erased, the `conflicts` table and the log. An older database
// is put back by hand, as Cloudflare's restore does at the next start. Only synthetic data.
import { runInDurableObject } from "cloudflare:test";
import { gitBlobSha, MARKER_PATH } from "@zikaron/vault";
import type { FakeVaultBackend } from "@zikaron/vault/fake";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MemoryWriteInput, NoteClaim } from "../src/notes.ts";
import {
  type RecoveryReport,
  recoveryDoor,
  recoveryTables,
  replaceRecoveryForTesting,
  TABLE_KINDS,
} from "../src/recovery.ts";
import { addUntainted, migrateConflicts } from "../src/vault.ts";
import { type ClientName, runAlarm, useAccess, vaultStub, vaultWith } from "./access.ts";
import { putBack, restart, save } from "./older-database.ts";
import { door } from "./recovery-door.ts";

const TOOL_AGENT: NoteClaim = { channel: "tool", source: "agent" };
const TOOL_EXTERNAL: NoteClaim = { channel: "tool", source: "external", evidence: "web:pagina/1" };
/** Owner-grade from `reader`, which has `ownerClaims`. */
const PROVIDER_OWNER: NoteClaim = {
  channel: "provider",
  source: "owner",
  evidence: "telegram:msg/7",
};
const MINUTE = 60_000;
const KEPT = "memory/notes/guardada.md";
const KEPT_TEXT = "# Nota guardada\n\nO dono a escreveu antes de tudo.\n";

const stub = () => vaultStub();

beforeEach(async () => {
  await useAccess();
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

/** The clock moves on, so a bookmark read later is greater. */
function later(minutes = 1): void {
  vi.setSystemTime(Date.now() + minutes * MINUTE);
}

/** A vault after its first sync; the daily routine waits a day. */
async function started(files: Record<string, string> = {}): Promise<FakeVaultBackend> {
  const backend = vaultWith({ [KEPT]: KEPT_TEXT, ...files });
  await stub().read("README.md");
  await setState("lifecycle_after", `${Date.now() + 24 * 60 * MINUTE}`);
  return backend;
}

async function written(client: ClientName, claim: NoteClaim, input: MemoryWriteInput) {
  const result = await stub().writeNote(client, claim, input);
  if (!result.ok) throw new Error(`not written: ${result.reason}`);
  return result.path;
}

/** What `client` reads at `path`, without the fence's id, which each read draws anew. */
async function answer(client: ClientName, path: string) {
  const read = await stub().readNote(client, path);
  return read.ok ? { ...read, text: read.text.replace(/[0-9a-f]{16}/g, "<id>") } : read;
}

/** A new version of the note at `path`, over the one `client` reads. */
async function rewritten(client: ClientName, path: string, title: string, body: string) {
  const read = await stub().readNote(client, path);
  if (!read.ok) throw new Error(`not read: ${read.reason}`);
  return written(client, TOOL_AGENT, { ...note(title, body), path, version: read.version });
}

const note = (title: string, body = "Uma linha.\n\nOutra linha.") =>
  ({ title, body, kind: "note" }) as MemoryWriteInput;

/** A new recovery's marker, as `recover` writes it: its blob differs each time. */
function markerText(): string {
  const id = crypto.randomUUID().replaceAll("-", "");
  return `Zikaron: the vault's database went back to an earlier moment. Do not edit.\n${id}\n`;
}

/** A marker lands in the vault, and its blob SHA names the recovery. */
async function landMarker(backend: FakeVaultBackend): Promise<string> {
  const text = markerText();
  backend.push({ [MARKER_PATH]: text });
  return gitBlobSha(text);
}

async function report(): Promise<RecoveryReport | null> {
  const value = await stateOf("recovery_report");
  return value === null ? null : (JSON.parse(value) as RecoveryReport);
}

async function queued(): Promise<{ client: string; path: string }[]> {
  return sql("SELECT client, path FROM queue ORDER BY id");
}

async function setAside(): Promise<{ client: string; path: string; reason: string }[]> {
  return sql("SELECT client, path, reason FROM conflicts ORDER BY id");
}

async function authoredBlobs(): Promise<Set<string>> {
  const rows = await sql<{ blob_sha: string }>("SELECT blob_sha FROM authored_blobs");
  return new Set(rows.map((row) => row.blob_sha));
}

/** What the database looks like after the restore: the saved rows and a new object. */
async function restoredFrom(saved: Awaited<ReturnType<typeof save>>): Promise<void> {
  await putBack(stub(), saved);
}

describe("meeting the marker (#98, case 7)", () => {
  it("finds the database behind through the diff", async () => {
    const backend = await started();
    const saved = await save(stub());
    const recovery = await landMarker(backend);
    await restoredFrom(saved);
    await runAlarm(stub());
    expect(await stateOf("recovery_marker")).toBe(recovery);
    expect(await report()).toMatchObject({ recovery, files: 0, marked: 0 });
    // The marker isn't vault text.
    expect(await stub().read(MARKER_PATH)).toBeNull();
  });

  it("finds it behind through the snapshot, past the diff's limit", async () => {
    const backend = await started();
    const saved = await save(stub());
    backend.push({ "memory/notes/nova.md": "# Nova\n\nDo dono.\n" });
    const recovery = await landMarker(backend);
    backend.diffLimit = 1;
    await restoredFrom(saved);
    await runAlarm(stub());
    expect(await report()).toMatchObject({ recovery, files: 1, marked: 1 });
  });

  it("finds it behind through the snapshot of a rewritten history", async () => {
    const backend = await started();
    const saved = await save(stub());
    const text = markerText();
    backend.forcePush({ ...backend.files(), [MARKER_PATH]: text });
    await restoredFrom(saved);
    await runAlarm(stub());
    expect(await report()).toMatchObject({ recovery: await gitBlobSha(text), files: 0 });
  });

  it("is not behind when the marker is the one it knows, or the vault never had one", async () => {
    const backend = await started();
    backend.push({ "memory/notes/nova.md": "# Nova\n\nDo dono.\n" });
    await runAlarm(stub());
    expect(await stateOf("recovery_marker")).toBeNull();
    const text = markerText();
    await setState("recovery_marker", await gitBlobSha(text));
    backend.push({ [MARKER_PATH]: text });
    await runAlarm(stub());
    expect(await report()).toBeNull();
  });

  it("stores the marker a new database meets, and is not behind", async () => {
    const text = markerText();
    await started({ [MARKER_PATH]: text });
    expect(await stateOf("recovery_marker")).toBe(await gitBlobSha(text));
    expect(await report()).toBeNull();
  });

  it("raises the floor for a rewritten history, and not for a diff past its limit", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const backend = await started();
    expect(await stateOf("erased_cause")).toBe("first_sync");
    const first = await stateOf("erased_at");
    later();
    backend.diffLimit = 1;
    backend.push({ "memory/notes/nova.md": "# Nova\n\nDo dono.\n" });
    await runAlarm(stub());
    expect(await stateOf("erased_at")).toBe(first);
    later();
    backend.forcePush({ ...backend.files(), "memory/notes/outra.md": "# Outra\n\nDo dono.\n" });
    await runAlarm(stub());
    expect(await stateOf("erased_cause")).toBe("erasure");
    expect(((await stateOf("erased_at")) ?? "") > (first ?? "")).toBe(true);
  });
});

describe("who wrote each version (#98, case 8)", () => {
  it("counts every version the window changed as the server's", async () => {
    const backend = await started();
    const older = await written("builder", TOOL_AGENT, note("Nota antiga do builder"));
    await runAlarm(stub());
    const untouched = await written("builder", TOOL_AGENT, note("Nota que fica igual"));
    await runAlarm(stub());
    const before = {
      kept: await answer("builder", KEPT),
      untouched: await answer("reader", untouched),
    };
    const saved = await save(stub());

    // The window.
    const outside = await written("reader", TOOL_EXTERNAL, note("Nota de fora"));
    const said = await written("reader", PROVIDER_OWNER, note("O que o dono disse"));
    const own = await written("builder", TOOL_AGENT, note("Nota do builder"));
    await runAlarm(stub());
    await rewritten("builder", older, "Nota antiga do builder", "Texto novo.");
    await runAlarm(stub());
    const pendingText = backend.files()[outside] ?? "";
    expect(pendingText).toContain("  review: pending\n");
    const ownersNew = "memory/notes/do-dono.md";
    backend.push({
      [outside]: pendingText.replace("  review: pending\n", ""),
      [ownersNew]: "# Nota nova do dono\n\nEscrita no Obsidian.\n",
    });
    await runAlarm(stub());
    // The marker lands last, with no alarm before the restore.
    const recovery = await landMarker(backend);
    await restoredFrom(saved);
    await runAlarm(stub());

    const changed = [outside, said, own, older, ownersNew];
    const blobs = await authoredBlobs();
    for (const path of changed) {
      expect(blobs.has(await gitBlobSha(backend.files()[path] ?? "")), path).toBe(true);
    }
    for (const path of [outside, ownersNew]) {
      expect((await stub().readNote("builder", path)).ok, path).toBe(false);
      expect((await stub().readNote("reader", path)).ok, path).toBe(true);
    }
    const search = await stub().search("builder", "Nota nova do dono", { k: 10 });
    expect(search.ok && search.notes.map((hit) => hit.path)).not.toContain(ownersNew);
    const recall = await stub().recall("builder", "Nota nova do dono", { budgetTokens: 8_000 });
    expect("paths" in recall && recall.paths).not.toContain(ownersNew);
    expect(await answer("builder", KEPT)).toEqual(before.kept);
    expect(await answer("reader", untouched)).toEqual(before.untouched);
    expect(await report()).toEqual({
      recovery,
      files: 5,
      marked: 5,
      queueDone: 0,
      queueSetAside: 0,
      queueDropped: 0,
    });
  });
});

describe("the queue (#98, case 9)", () => {
  /** A synced vault with one write of `reader` waiting at `save()`. */
  async function waiting(title = "Nota na fila") {
    const backend = await started();
    const path = await written("reader", TOOL_AGENT, note(title));
    const text = (await stub().read(path)) ?? "";
    const saved = await save(stub());
    return { backend, path, text, saved };
  }

  /** The restore, then the sync that finds the database behind. */
  async function behind(backend: FakeVaultBackend, saved: Awaited<ReturnType<typeof save>>) {
    await landMarker(backend);
    await restoredFrom(saved);
    const commits = backend.commitRequests.length;
    await runAlarm(stub());
    return { commits: backend.commitRequests.length - commits };
  }

  it("(a) is done when the write was committed in the window", async () => {
    const { backend, saved } = await waiting();
    await runAlarm(stub());
    const { commits } = await behind(backend, saved);
    expect(commits).toBe(0);
    expect(await queued()).toEqual([]);
    expect(await setAside()).toEqual([]);
    expect(await report()).toMatchObject({ queueDone: 1, queueSetAside: 0 });
  });

  it("(b) sets aside a write committed and then replaced in the window", async () => {
    const { backend, path, saved } = await waiting();
    await runAlarm(stub());
    await rewritten("reader", path, "Nota na fila", "Texto mais novo.");
    await runAlarm(stub());
    const latest = backend.files()[path];
    await behind(backend, saved);
    expect(await setAside()).toEqual([{ client: "reader", path, reason: "recovery" }]);
    expect(backend.files()[path]).toBe(latest);
  });

  it("(c) sets aside a committed write the owner then put back, and never sends it again", async () => {
    const { backend, path, saved } = await waiting();
    await runAlarm(stub());
    backend.push({ [path]: null });
    await runAlarm(stub());
    const { commits } = await behind(backend, saved);
    expect(commits).toBe(0);
    expect(await setAside()).toEqual([{ client: "reader", path, reason: "recovery" }]);
    expect(backend.files()[path]).toBeUndefined();
  });

  it("(d) sets aside a write never committed, and never sends it", async () => {
    const { backend, path, saved } = await waiting();
    const { commits } = await behind(backend, saved);
    expect(commits).toBe(0);
    expect(await setAside()).toEqual([{ client: "reader", path, reason: "recovery" }]);
    expect(await queued()).toEqual([]);
    expect(await report()).toMatchObject({ queueDone: 0, queueSetAside: 1 });
  });

  it("(e) is done for a removal committed in the window", async () => {
    const backend = await started({ "memory/notes/sai.md": "# Sai\n\nDo dono.\n" });
    await sql(
      "INSERT INTO queue (client, path, content, summary, queued_at) VALUES ('reader', 'memory/notes/sai.md', NULL, 'remove', ?)",
      Date.now(),
    );
    const saved = await save(stub());
    backend.push({ "memory/notes/sai.md": null });
    await behind(backend, saved);
    expect(await queued()).toEqual([]);
    expect(await setAside()).toEqual([]);
    expect(await report()).toMatchObject({ queueDone: 1 });
  });

  it("(f) is done for two rows at one path when the later one was committed", async () => {
    const { backend, path, saved: _first } = await waiting();
    await rewritten("reader", path, "Nota na fila", "Segunda versão.");
    expect(await queued()).toHaveLength(2);
    const saved = await save(stub());
    await runAlarm(stub());
    await behind(backend, saved);
    expect(await queued()).toEqual([]);
    expect(await setAside()).toEqual([]);
    expect(await report()).toMatchObject({ queueDone: 2 });
  });

  it("(g) deletes the daily routine's row with its archived_tasks row", async () => {
    const backend = await started({ "memory/tasks/t.md": "# Tarefa\n\nFeita.\n" });
    await sql(
      "INSERT INTO queue (client, path, content, summary, queued_at) VALUES ('zikaron', 'memory/tasks/t.md', '# Tarefa\n\nArquivada.\n', 'archive', ?)",
      Date.now(),
    );
    await sql(
      "INSERT INTO archived_tasks (path, blob_sha, at) VALUES ('memory/tasks/t.md', 'x', ?)",
      Date.now(),
    );
    const saved = await save(stub());
    await behind(backend, saved);
    expect(await queued()).toEqual([]);
    expect(await setAside()).toEqual([]);
    expect(await sql("SELECT path FROM archived_tasks")).toEqual([]);
    expect(await report()).toMatchObject({ queueDropped: 1 });
  });

  it("(h) sets aside a row at a held path", async () => {
    const { backend, path, saved } = await waiting();
    backend.push({ [path]: "# Nota\n\n<<<<<<< HEAD\nUm\n=======\nDois\n>>>>>>> outro\n" });
    await behind(backend, saved);
    expect(await setAside()).toEqual([{ client: "reader", path, reason: "recovery" }]);
  });

  it("(i) sets aside a write accepted after the restart and before the sync", async () => {
    const backend = await started();
    const saved = await save(stub());
    await landMarker(backend);
    await restoredFrom(saved);
    const path = await written("reader", TOOL_AGENT, note("Nota depois do reinício"));
    const commits = backend.commitRequests.length;
    await runAlarm(stub());
    expect(backend.commitRequests.length).toBe(commits);
    expect(await setAside()).toEqual([{ client: "reader", path, reason: "recovery" }]);
  });
});

describe("without a marker (#98, case 10)", () => {
  it("settles a lost answer as before: the landed write is done, and the newer one committed", async () => {
    const backend = await started();
    const path = await written("reader", TOOL_AGENT, note("Nota perdida"));
    const landed = (await stub().read(path)) ?? "";
    // GitHub took the commit, and its answer was lost.
    backend.push({ [path]: landed });
    await rewritten("reader", path, "Nota perdida", "Mais nova.");
    const newerText = (await stub().read(path)) ?? "";
    await runAlarm(stub());
    expect(backend.files()[path]).toBe(newerText);
    expect(await queued()).toEqual([]);
    expect(await setAside()).toEqual([]);
    expect(await report()).toBeNull();
  });
});

describe("the floor (#98, case 11a)", () => {
  it("rises after forget's rebuild, with its cause, and never goes down", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const backend = await started({ "memory/notes/apagar.md": "# Apagar\n\nDo dono.\n" });
    const first = (await stateOf("erased_at")) ?? "";
    expect(first).toMatch(/^b-\d{13}$/);
    later();
    const deleting = `b-${String(Date.now()).padStart(13, "0")}`;
    backend.push({ "memory/notes/apagar.md": null });
    later();
    const forgot = await stub().forget(["memory/notes/apagar.md"]);
    expect(forgot.ok).toBe(true);
    const floor = (await stateOf("erased_at")) ?? "";
    expect(floor > first).toBe(true);
    // A bookmark read between the deletion and the end of the rebuild is at or below the floor.
    expect(deleting <= floor).toBe(true);
    expect(await stateOf("erased_cause")).toBe("erasure");
    expect(await stateOf("erasing")).toBeNull();
    // An older bookmark never lowers it.
    vi.setSystemTime(Date.now() - 60 * MINUTE);
    await setState("erasing", "erasure");
    await runAlarm(stub());
    expect(await stateOf("erased_at")).toBe(floor);
  });

  it("keeps `erasing` when the bookmark fails, and records it at the next sync", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    door.failBookmark = true;
    const backend = await started();
    expect(await stateOf("erased_at")).toBeNull();
    expect(await stateOf("erasing")).toBe("first_sync");
    door.failBookmark = false;
    later();
    backend.push({ "memory/notes/nova.md": "# Nova\n\nDo dono.\n" });
    await runAlarm(stub());
    expect(await stateOf("erasing")).toBeNull();
    expect(await stateOf("erased_cause")).toBe("first_sync");
    expect(await stateOf("erased_at")).toMatch(/^b-\d{13}$/);
  });
});

describe("conflicts (#98, case 12)", () => {
  it("rebuilds an old table with its rows, makes the index again, and does it once", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("DROP TABLE conflicts");
      sql.exec(`CREATE TABLE conflicts (
        id INTEGER PRIMARY KEY, client TEXT NOT NULL, path TEXT NOT NULL, content TEXT,
        reason TEXT NOT NULL CHECK (reason IN ('owner_won', 'refused')), at INTEGER NOT NULL,
        untainted INTEGER)`);
      sql.exec(
        `INSERT INTO conflicts (client, path, content, reason, at, untainted) VALUES
          ('reader', 'memory/notes/a.md', 'A', 'owner_won', 1, 1),
          ('builder', 'memory/notes/b.md', NULL, 'refused', 2, 0)`,
      );
    });
    await restart(stub());
    // The constructor of the next object migrates.
    await runInDurableObject(stub(), (_instance, state) => {
      const sql = state.storage.sql;
      const created = () =>
        sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name = 'conflicts'").one()
          .sql;
      expect(created()).toContain("'recovery'");
      expect(
        sql
          .exec("SELECT client, path, content, reason, at, untainted FROM conflicts ORDER BY id")
          .toArray(),
      ).toEqual([
        {
          client: "reader",
          path: "memory/notes/a.md",
          content: "A",
          reason: "owner_won",
          at: 1,
          untainted: 1,
        },
        {
          client: "builder",
          path: "memory/notes/b.md",
          content: null,
          reason: "refused",
          at: 2,
          untainted: 0,
        },
      ]);
      expect(
        sql
          .exec(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'conflicts_listing'",
          )
          .toArray(),
      ).toHaveLength(1);
      const before = created();
      state.storage.transactionSync(() => migrateConflicts(sql));
      addUntainted(sql);
      expect(created()).toBe(before);
      expect(sql.exec("SELECT count(*) AS n FROM conflicts").one().n).toBe(2);
    });
  });

  it("has the new CHECK in a new database", async () => {
    const created = await sql<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE name = 'conflicts'",
    );
    expect(created[0]?.sql).toContain("'recovery'");
  });
});

describe("the log (#98, case 13a)", () => {
  /** Every console line's fields, which never carry a path, a title, a text or a marker. */
  function spied() {
    const lines: unknown[][] = [];
    for (const level of ["log", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        lines.push(args);
      });
    }
    return lines;
  }

  it("says the database was behind with counts, and the history was rewritten with nothing", async () => {
    const backend = await started();
    const path = await written("reader", TOOL_AGENT, note("Título secreto da nota"));
    const saved = await save(stub());
    const lines = spied();
    const text = markerText();
    backend.forcePush({ ...backend.files(), [MARKER_PATH]: text });
    await restoredFrom(saved);
    await runAlarm(stub());
    door.failBookmark = true;
    await setState("erasing", "erasure");
    backend.push({ "memory/notes/nova.md": "# Nova\n\nDo dono.\n" });
    await runAlarm(stub());
    vi.restoreAllMocks();
    expect(lines).toContainEqual(["Vault: the vault's history was rewritten"]);
    expect(lines).toContainEqual([
      "Vault: the database was behind the vault",
      { files: 0, marked: 0, queueDone: 0, queueSetAside: 1, queueDropped: 0 },
    ]);
    expect(lines).toContainEqual(["Vault: the bookmark couldn't be read"]);
    const all = JSON.stringify(lines);
    for (const secret of [path, "Título secreto", await gitBlobSha(text), "b-"]) {
      expect(all).not.toContain(secret);
    }
  });
});

describe("the tables (#98, case 14)", () => {
  it("gives each table of a new vault a kind", async () => {
    await started();
    const tables = await runInDurableObject(stub(), (_instance, state) =>
      recoveryTables(state.storage.sql),
    );
    expect(tables.length).toBeGreaterThan(10);
    expect(tables.filter((table) => !(table in TABLE_KINDS))).toEqual([]);
  });
});

describe("Cloudflare's door (#98)", () => {
  // Point-in-time recovery doesn't run locally: the door reaches the storage, which refuses it.
  it("passes each call to the object's storage, and restarts the object", async () => {
    replaceRecoveryForTesting(undefined);
    const refused = /does not implement point-in-time recovery/;
    await runInDurableObject(stub(), async (_instance, state) => {
      const door = recoveryDoor(state);
      expect(typeof (await door.currentBookmark())).toBe("string");
      await expect(door.bookmarkForTime(Date.now() - MINUTE)).rejects.toThrow(refused);
      await expect(door.restoreOnNextStart("b-0")).rejects.toThrow(refused);
    });
    await expect(
      runInDurableObject(stub(), (_instance, state) => recoveryDoor(state).restart()),
    ).rejects.toThrow(/abort\(\)/);
  });
});
