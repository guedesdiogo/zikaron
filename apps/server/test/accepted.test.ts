// A note counts as soon as Zikaron accepts it (#84, ADR-0010): every read path shows it at once,
// with the trust it will have after its commit, with GitHub answering or down. The data is
// synthetic, and the clients are the four of vitest.config.ts.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  gitBlobShaSync,
  LIFECYCLE_REPORT_PATH,
  MemoryIndex,
  memoryPath,
  noteVersionSync,
  placeOf,
  type ReaderPolicy,
  readNote,
} from "@zikaron/memory";
import { FakeVaultBackend } from "@zikaron/vault/fake";
import { describe, expect, it, vi } from "vitest";
import { replaceBackendForTesting } from "../src/index.ts";
import type { MemoryWriteInput, NoteClaim } from "../src/notes.ts";
import type { Vault } from "../src/vault.ts";

const CLIENTS = ["reader", "builder", "claude-code", "other"] as const;
type ClientName = (typeof CLIENTS)[number];
const DAY = 86_400_000;

const vault = (name: string) => env.VAULT.getByName(name);
type Stub = ReturnType<typeof vault>;

function vaultWith(files: Record<string, string> = {}): FakeVaultBackend {
  const backend = new FakeVaultBackend({ "README.md": "# Vault", ...files });
  replaceBackendForTesting(backend);
  return backend;
}

async function rows(stub: Stub, sql: string, ...bindings: unknown[]) {
  return runInDurableObject(stub, (_instance, state) =>
    state.storage.sql.exec(sql, ...bindings).toArray(),
  );
}

async function stateOf(stub: Stub, key: string): Promise<string | undefined> {
  const found = (await rows(stub, "SELECT value FROM state WHERE key = ?", key)) as {
    value: string;
  }[];
  return found[0]?.value;
}

const TOOL_AGENT: NoteClaim = { channel: "tool", source: "agent" };
const TOOL_EXTERNAL: NoteClaim = { channel: "tool", source: "external", evidence: "gmail:msg/1" };
/** "Said by the owner": owner-grade from `reader`, which has `ownerClaims`; pending from the rest. */
const PROVIDER_OWNER: NoteClaim = {
  channel: "provider",
  source: "owner",
  evidence: "telegram:msg/7",
};

async function written(
  stub: Stub,
  client: ClientName,
  claim: NoteClaim,
  input: MemoryWriteInput,
): Promise<{ path: string; version: string }> {
  const result = await stub.writeNote(client, claim, input);
  if (!result.ok) throw new Error(`not written: ${result.reason}`);
  return { path: result.path, version: result.version };
}

/** GitHub fails every call, as during an outage; the returned function brings it back. */
function githubDown(backend: FakeVaultBackend): () => void {
  const kept = {
    commit: backend.commit,
    branchHead: backend.branchHead,
    diff: backend.diff,
    snapshot: backend.snapshot,
    tree: backend.tree,
    read: backend.read,
  };
  const down = async () => {
    throw new Error("GitHub answered 503");
  };
  Object.assign(backend, {
    commit: down,
    branchHead: down,
    diff: down,
    snapshot: down,
    tree: down,
    read: down,
  });
  return () => Object.assign(backend, kept);
}

/** Only the commit fails: a sync still settles a push, and its result stays in the queue. */
function commitDown(backend: FakeVaultBackend): () => void {
  const kept = backend.commit;
  backend.commit = async () => {
    throw new Error("GitHub commit answered 502");
  };
  return () => {
    backend.commit = kept;
  };
}

/** Where a client finds a note: each read path, with the version the read by path shows. */
/** The paths of a core or a recall; these cases never start a rebuild, which answers none. */
function pathsOf(result: { paths: string[] } | { reason: string }): string[] {
  expect("reason" in result, JSON.stringify(result)).toBe(false);
  return "paths" in result ? result.paths : [];
}

async function seen(stub: Stub, client: ClientName, path: string, query: string) {
  const search = await stub.search(client, query, { k: 10 });
  const pending = await stub.pending(client);
  const read = await stub.readNote(client, path);
  return {
    core: pathsOf(await stub.core(client, 4_000)).includes(path),
    recall: pathsOf(await stub.recall(client, query, { budgetTokens: 8_000 })).includes(path),
    search: search.ok && search.notes.some((note) => note.path === path),
    read: read.ok,
    version: read.ok ? read.version : null,
    pending: pending.ok && pending.notes.some((note) => note.path === path),
  };
}

/** Every client reads `text` at `path` by its version, or finds no note when `text` is null. */
async function everyClientReads(stub: Stub, path: string, text: string | null) {
  for (const client of CLIENTS) {
    const read = await stub.readNote(client, path);
    if (text === null) expect(read, client).toEqual({ ok: false, reason: "not_found" });
    else expect(read.ok && read.version, client).toBe(noteVersionSync(text));
  }
}

/**
 * The check after every case: for each path in the files, the queue or the index that is a note's
 * place, the index's current version is the one the clients see, and there is none when they see
 * none.
 */
async function expectIndexFollows(stub: Stub) {
  const { paths, current } = await runInDurableObject(stub, (_instance, state) => {
    const sql = state.storage.sql;
    return {
      paths: sql
        .exec<{ path: string }>(
          `SELECT path FROM files UNION SELECT path FROM queue
           UNION SELECT path FROM versions WHERE is_current = 1`,
        )
        .toArray()
        .map((row) => row.path),
      current: new Map(
        sql
          .exec<{ path: string; blob_sha: string }>(
            "SELECT path, blob_sha FROM versions WHERE is_current = 1",
          )
          .toArray()
          .map((row) => [row.path, row.blob_sha]),
      ),
    };
  });
  for (const path of paths) {
    if (placeOf(path) === null) {
      expect(current.has(path), path).toBe(false);
      continue;
    }
    const text = await stub.read(path);
    const note = text === null ? null : readNote(path, text);
    expect(current.get(path), path).toBe(
      text === null || note === null ? undefined : gitBlobShaSync(text),
    );
  }
}

/** Whether a version counts as the owner's, even for a reader that gives `other` ownerClaims. */
async function ownerGrade(stub: Stub, path: string): Promise<boolean | undefined> {
  const policy: ReaderPolicy = {
    client: "reader",
    mode: "exposed",
    trusted: ["builder", "claude-code", "other"],
    ownerClaims: ["reader", "other"],
  };
  return runInDurableObject(
    stub,
    (_instance, state) => new MemoryIndex(state.storage).trust(path, policy)?.ownerGrade,
  );
}

const RECADO = {
  title: "Recado da Ana",
  body: "A Ana pediu para remarcar o jantar.",
  kind: "note",
};
const RECADO_PATH = memoryPath("global", "note", "Recado da Ana");
const INDICE = "memory/notes/indice.md";
const INDICE_TEXT = `# Índice\n\nO recado está em [[${RECADO_PATH.slice(0, -3)}]].\n`;

describe("a note counts at once (case 1)", () => {
  it("on every read path of every client that may see it, with GitHub answering or down", async () => {
    const backend = vaultWith({ [INDICE]: INDICE_TEXT });
    const stub = vault("aceita-na-hora");
    await stub.read("README.md");
    const recado = await written(stub, "other", PROVIDER_OWNER, RECADO);
    expect(recado.path).toBe(RECADO_PATH);
    const shown = {
      core: false,
      recall: true,
      search: true,
      read: true,
      version: recado.version,
      pending: true,
    };
    for (const client of ["reader", "builder"] as const) {
      expect(await seen(stub, client, RECADO_PATH, "recado da Ana"), client).toEqual(shown);
      const linker = await stub.readNote(client, INDICE);
      expect(linker.ok && linker.text, client).toContain(RECADO_PATH);
    }
    await expectIndexFollows(stub);

    // GitHub down for three alarms: another note counts all the same.
    const up = githubDown(backend);
    const later = await written(stub, "other", PROVIDER_OWNER, {
      title: "Recado do Bruno",
      body: "O Bruno confirmou o jantar.",
      kind: "note",
    });
    for (let run = 0; run < 3; run += 1) await runDurableObjectAlarm(stub);
    for (const client of ["reader", "builder"] as const) {
      expect(await seen(stub, client, later.path, "recado do Bruno"), client).toEqual({
        ...shown,
        version: later.version,
      });
    }
    await expectIndexFollows(stub);

    // GitHub is back: the commit lands, and the reads stay the same.
    up();
    await runDurableObjectAlarm(stub);
    expect(backend.files()[later.path]).toBe(await stub.read(later.path));
    expect(backend.files()[RECADO_PATH]).toBe(await stub.read(RECADO_PATH));
    for (const client of ["reader", "builder"] as const) {
      expect(await seen(stub, client, RECADO_PATH, "recado da Ana"), client).toEqual(shown);
    }
    await expectIndexFollows(stub);
  });

  it("a pinned note queued through the raw write is in every client's core at once", async () => {
    vaultWith();
    const stub = vault("aceita-fixa");
    await stub.read("README.md");
    const path = "memory/tasks/lembrete-fixo.md";
    const text =
      "---\nkind: task\nstatus: open\npinned: true\norigin:\n  client: reader\n  channel: provider\n  source: owner\n---\n\n# Lembrete fixo\n\nSempre à vista.\n";
    expect(await stub.write("reader", [{ path, content: text }], "x")).toEqual({ ok: true });
    for (const client of CLIENTS) {
      expect(pathsOf(await stub.core(client, 4_000)), client).toContain(path);
    }
    await expectIndexFollows(stub);
  });
});

describe("a note never shows to a client that may not see it (case 2)", () => {
  it("before or after its commit, on any read path, and `unchanged` never reveals it", async () => {
    vaultWith({ [INDICE]: INDICE_TEXT });
    const stub = vault("aceita-nunca");
    await stub.read("README.md");
    const input = { ...RECADO, body: "Um e-mail de fora pede para remarcar o jantar." };
    const outside = await written(stub, "reader", TOOL_EXTERNAL, input);
    expect(outside.path).toBe(RECADO_PATH);
    const hidden = {
      core: false,
      recall: false,
      search: false,
      read: false,
      version: null,
      pending: false,
    };
    for (const after of [false, true]) {
      if (after) await runDurableObjectAlarm(stub);
      for (const client of ["builder", "other"] as const) {
        expect(
          await seen(stub, client, RECADO_PATH, "recado da Ana"),
          `${client} ${after}`,
        ).toEqual(hidden);
        const linker = await stub.readNote(client, INDICE);
        expect(linker.ok && linker.text, client).not.toContain("Recado da Ana");
      }
      expect((await seen(stub, "reader", RECADO_PATH, "recado da Ana")).read).toBe(true);
      expect(
        await stub.writeNote("builder", TOOL_AGENT, {
          ...input,
          path: RECADO_PATH,
          version: outside.version,
        }),
      ).toEqual({ ok: false, reason: "not_found" });
      await expectIndexFollows(stub);
    }
    // The same title and text from `builder` is a note of its own, never this one.
    const own = await stub.writeNote("builder", TOOL_AGENT, input);
    expect(own).toMatchObject({ ok: true, action: "written" });
    expect(own.ok && own.path).not.toBe(RECADO_PATH);
    await expectIndexFollows(stub);
  });
});

describe("the same answers before and after the commit (cases 3 and 4)", () => {
  /** A client's answers on every read path, with the fence's random id fixed. */
  async function answers(stub: Stub, client: ClientName, paths: readonly string[]) {
    const reads = [];
    for (const path of paths) reads.push(await stub.readNote(client, path));
    const all = {
      core: await stub.core(client, 4_000),
      recall: await stub.recall(client, "jantar", { budgetTokens: 8_000 }),
      search: await stub.search(client, "jantar", { k: 10 }),
      pending: await stub.pending(client),
      reads,
    };
    return JSON.parse(JSON.stringify(all).replace(/[0-9a-f]{16}/g, "ID")) as unknown;
  }

  it("for each kind of note and every client", async () => {
    vaultWith();
    const stub = vault("aceita-igual");
    await stub.read("README.md");
    // The notes an archive and a removal start from, already committed.
    const archived = await written(stub, "other", TOOL_AGENT, {
      title: "Jantar antigo",
      body: "O jantar de setembro.",
      kind: "note",
    });
    const removed = await written(stub, "builder", TOOL_AGENT, {
      title: "Jantar cancelado",
      body: "O jantar de agosto não houve.",
      kind: "note",
    });
    await runDurableObjectAlarm(stub);

    const said = await written(stub, "reader", PROVIDER_OWNER, {
      title: "Jantar de sexta",
      body: "O dono marcou o jantar para sexta.",
      kind: "note",
    });
    const pending = await written(stub, "other", PROVIDER_OWNER, {
      title: "Jantar de sábado",
      body: "O dono talvez queira jantar no sábado.",
      kind: "note",
    });
    const concluded = await written(stub, "builder", TOOL_AGENT, {
      title: "Jantar e agenda",
      body: "O jantar cabe na agenda.",
      kind: "note",
    });
    const outside = await written(stub, "reader", TOOL_EXTERNAL, {
      title: "Convite de jantar",
      body: "Um convite de fora para jantar.",
      kind: "note",
    });
    const inherited = await written(stub, "reader", TOOL_AGENT, {
      title: "Convite de jantar",
      body: "Um convite de fora para jantar, respondido.",
      kind: "note",
      path: outside.path,
      version: outside.version,
    });
    expect(inherited.path).toBe(outside.path);
    expect(await stub.read(outside.path)).toContain("taint: inherited");
    expect(
      await stub.archiveNote("other", TOOL_AGENT, archived.path, archived.version),
    ).toMatchObject({ ok: true, action: "written" });
    expect(await stub.forgetNote("builder", removed.path)).toEqual({
      ok: true,
      path: removed.path,
    });

    // Case 4: before its commit, `other`'s "said by the owner" is marked as its own and pending.
    const read = await stub.readNote("reader", pending.path);
    expect(read.ok && read.text).toMatch(/origin: other, [^\n]*pending/);
    expect(await ownerGrade(stub, pending.path)).toBe(false);
    expect(await ownerGrade(stub, said.path)).toBe(true);

    const paths = [said, pending, concluded, outside, archived, removed].map((note) => note.path);
    const before = new Map<ClientName, unknown>();
    for (const client of CLIENTS) before.set(client, await answers(stub, client, paths));
    await expectIndexFollows(stub);
    await runDurableObjectAlarm(stub);
    expect(await rows(stub, "SELECT count(*) AS n FROM queue")).toEqual([{ n: 0 }]);
    for (const client of CLIENTS) {
      expect(await answers(stub, client, paths), client).toEqual(before.get(client));
    }
    expect(await ownerGrade(stub, pending.path)).toBe(false);
    await expectIndexFollows(stub);
  });

  it("a write equal to the owner's file leaves the owner's note the owner's", async () => {
    const path = "memory/notes/do-dono.md";
    const text = "# Do dono\n\nO jantar é na sexta.\n";
    vaultWith({ [path]: text });
    const stub = vault("aceita-igual-ao-dono");
    await stub.read("README.md");
    expect(await ownerGrade(stub, path)).toBe(true);
    expect(await stub.write("reader", [{ path, content: text }], "x")).toEqual({ ok: true });
    expect(await ownerGrade(stub, path)).toBe(true);
    await runDurableObjectAlarm(stub);
    expect(await ownerGrade(stub, path)).toBe(true);
    expect(
      await rows(
        stub,
        "SELECT count(*) AS n FROM authored_blobs WHERE blob_sha = ?",
        gitBlobShaSync(text),
      ),
    ).toEqual([{ n: 0 }]);
    await expectIndexFollows(stub);
  });
});

describe("the report's record of an owner's note a write replaced", () => {
  it("reads the committed version's trust, not the queued one's", async () => {
    const path = "memory/people/carla.md";
    vaultWith({ [path]: "# Carla\n\nMora em Braga.\n" });
    const stub = vault("aceita-dono-trocado");
    await stub.read("README.md");
    expect(
      await stub.write(
        "other",
        [
          {
            path,
            content:
              "---\norigin:\n  client: other\n  channel: tool\n  source: agent\n---\n\n# Carla\n\nMora no Porto.\n",
          },
        ],
        "x",
      ),
    ).toEqual({ ok: true });
    // The index shows the queued version, which isn't the owner's; the file still is.
    expect(await ownerGrade(stub, path)).toBe(false);
    await runDurableObjectAlarm(stub);
    expect(await rows(stub, "SELECT path, removed, client FROM owner_changes")).toEqual([
      { path, removed: 0, client: "other" },
    ]);
    await expectIndexFollows(stub);
  });
});

describe("twice in a row (case 5)", () => {
  it("each write returns the version the read then shows, and the commit carries the last", async () => {
    const backend = vaultWith();
    const stub = vault("aceita-duas-vezes");
    await stub.read("README.md");
    const v1 = await written(stub, "other", TOOL_AGENT, {
      title: "Lista do mercado",
      body: "Arroz.",
      kind: "note",
    });
    const first = await stub.read(v1.path);
    expect(v1.version).toBe(noteVersionSync(first ?? ""));
    const v2 = await written(stub, "other", TOOL_AGENT, {
      title: "Lista do mercado",
      body: "Arroz e feijão.",
      kind: "note",
      path: v1.path,
      version: v1.version,
    });
    const second = await stub.read(v1.path);
    expect(v2.version).toBe(noteVersionSync(second ?? ""));
    const read = await stub.readNote("builder", v1.path);
    expect(read.ok && read.version).toBe(v2.version);
    await runDurableObjectAlarm(stub);
    expect(backend.files()[v1.path]).toBe(second);
    expect(
      await rows(
        stub,
        "SELECT blob_sha, is_current FROM versions WHERE path = ? ORDER BY rowid",
        v1.path,
      ),
    ).toEqual([
      { blob_sha: gitBlobShaSync(first ?? ""), is_current: 0 },
      { blob_sha: gitBlobShaSync(second ?? ""), is_current: 1 },
    ]);
    await expectIndexFollows(stub);
  });
});

describe("an outside edit crosses a queued version (case 6)", () => {
  const LINES = "Linha A.\n\nLinha B.\n\nLinha C.\n\nLinha D.\n\nLinha E.";

  /** A note `other` wrote and committed, then a new version of it, queued. */
  async function queuedOver(stub: Stub, backend: FakeVaultBackend, claim: NoteClaim) {
    const v0 = await written(stub, "other", claim, {
      title: "Plano da viagem",
      body: LINES,
      kind: "note",
    });
    await runDurableObjectAlarm(stub);
    const v1 = await written(stub, "other", claim, {
      title: "Plano da viagem",
      body: LINES.replace("Linha E.", "Linha E, revista."),
      kind: "note",
      path: v0.path,
      version: v0.version,
    });
    return { v0, v1, committed: backend.files()[v0.path] ?? "" };
  }

  it("a push that doesn't overlap is merged, and counts as the owner's", async () => {
    const backend = vaultWith();
    const stub = vault("cruza-merge");
    await stub.read("README.md");
    const { v1 } = await queuedOver(stub, backend, TOOL_AGENT);
    const committed = backend.files()[v1.path] ?? "";
    commitDown(backend);
    backend.push({ [v1.path]: committed.replace("Linha A.", "Linha A, do dono.") });
    await runDurableObjectAlarm(stub);
    const merged = (await stub.read(v1.path)) ?? "";
    expect(merged).toContain("Linha A, do dono.");
    expect(merged).toContain("Linha E, revista.");
    const read = await stub.readNote("builder", v1.path);
    expect(read.ok && read.version).toBe(noteVersionSync(merged));
    expect(
      await stub.writeNote("other", TOOL_AGENT, {
        title: "Plano da viagem",
        body: "Outra coisa.",
        kind: "note",
        path: v1.path,
        version: noteVersionSync(merged),
      }),
    ).toEqual({ ok: false, reason: "owners_note" });
    await expectIndexFollows(stub);
  });

  it("a push that overlaps wins, and the queued write goes to the conflicts", async () => {
    const backend = vaultWith();
    const stub = vault("cruza-sobrepoe");
    await stub.read("README.md");
    const { v1, committed } = await queuedOver(stub, backend, PROVIDER_OWNER);
    commitDown(backend);
    // Over every line the queued write changed, its `updated` too: the owner's edit stays whole.
    const owners = committed
      .replace(/^updated: .*$/m, "updated: 2026-12-01T00:00:00.000Z")
      .replace("Linha E.", "Linha E, do dono.");
    backend.push({ [v1.path]: owners });
    await runDurableObjectAlarm(stub);
    await everyClientReads(stub, v1.path, owners);
    expect(
      await stub.writeNote("other", PROVIDER_OWNER, {
        title: "Plano da viagem",
        body: "Outra coisa.",
        kind: "note",
        path: v1.path,
        version: v1.version,
      }),
    ).toEqual({ ok: false, reason: "changed" });
    expect(await rows(stub, "SELECT reason FROM conflicts")).toEqual([{ reason: "owner_won" }]);
    await expectIndexFollows(stub);
  });

  it("two queued writes that a push overlaps both go to the conflicts", async () => {
    const backend = vaultWith();
    const stub = vault("cruza-duas");
    await stub.read("README.md");
    const { v1, committed } = await queuedOver(stub, backend, TOOL_AGENT);
    await written(stub, "other", TOOL_AGENT, {
      title: "Plano da viagem",
      body: LINES.replace("Linha E.", "Linha E, revista duas vezes."),
      kind: "note",
      path: v1.path,
      version: v1.version,
    });
    commitDown(backend);
    // Over every line the queued write changed, its `updated` too: the owner's edit stays whole.
    const owners = committed
      .replace(/^updated: .*$/m, "updated: 2026-12-01T00:00:00.000Z")
      .replace("Linha E.", "Linha E, do dono.");
    backend.push({ [v1.path]: owners });
    await runDurableObjectAlarm(stub);
    await everyClientReads(stub, v1.path, owners);
    expect(await rows(stub, "SELECT client, reason FROM conflicts")).toEqual([
      { client: "other", reason: "owner_won" },
      { client: "other", reason: "owner_won" },
    ]);
    await expectIndexFollows(stub);
  });

  it('a "yes" in the file to the committed version wins whole over a newer pending one', async () => {
    const backend = vaultWith();
    const stub = vault("cruza-sim");
    await stub.read("README.md");
    const { v1, committed } = await queuedOver(stub, backend, PROVIDER_OWNER);
    expect(committed).toContain("  review: pending\n");
    commitDown(backend);
    const yes = committed.replace("  review: pending\n", "");
    backend.push({ [v1.path]: yes });
    await runDurableObjectAlarm(stub);
    await everyClientReads(stub, v1.path, yes);
    expect(await rows(stub, "SELECT reason FROM conflicts")).toEqual([{ reason: "owner_won" }]);
    await expectIndexFollows(stub);
  });

  it("the owner's removal wins, and the queued write goes to the conflicts", async () => {
    const backend = vaultWith();
    const stub = vault("cruza-remove");
    await stub.read("README.md");
    const { v1 } = await queuedOver(stub, backend, TOOL_AGENT);
    commitDown(backend);
    backend.push({ [v1.path]: null });
    await runDurableObjectAlarm(stub);
    await everyClientReads(stub, v1.path, null);
    expect(await rows(stub, "SELECT reason FROM conflicts")).toEqual([{ reason: "owner_won" }]);
    await expectIndexFollows(stub);
  });

  it("a push with conflict markers shows the queued write, then the merge", async () => {
    const backend = vaultWith();
    const stub = vault("cruza-marcas");
    await stub.read("README.md");
    const { v1, committed } = await queuedOver(stub, backend, TOOL_AGENT);
    const queued = (await stub.read(v1.path)) ?? "";
    commitDown(backend);
    backend.push({
      [v1.path]: committed.replace(
        "Linha A.",
        "<<<<<<< HEAD\nLinha A.\n=======\nLinha Z.\n>>>>>>> x",
      ),
    });
    await runDurableObjectAlarm(stub);
    await everyClientReads(stub, v1.path, queued);
    await expectIndexFollows(stub);
    backend.push({ [v1.path]: committed.replace("Linha A.", "Linha A, do dono.") });
    await runDurableObjectAlarm(stub);
    const merged = (await stub.read(v1.path)) ?? "";
    expect(merged).toContain("Linha A, do dono.");
    expect(merged).toContain("Linha E, revista.");
    await everyClientReads(stub, v1.path, merged);
    await expectIndexFollows(stub);
  });

  it("the daily routine's archive loses to the owner's edit with no conflict, and isn't an owner's word", async () => {
    const backend = vaultWith();
    const stub = vault("cruza-rotina");
    await stub.read("README.md");
    const putOff = async (later: boolean) =>
      rows(
        stub,
        "INSERT OR REPLACE INTO state (key, value) VALUES ('lifecycle_after', ?)",
        later ? `${Date.now() + 10 * DAY}` : "0",
      );
    // 1. No alarm runs the routine before step 4.
    await putOff(true);
    // 2. A done task, said by the owner through the provider, committed.
    const task = await written(stub, "builder", PROVIDER_OWNER, {
      title: "Trocar a lâmpada",
      body: "Trocar a lâmpada da sala.",
      kind: "task",
      status: "done",
    });
    await runDurableObjectAlarm(stub);
    // 3. Its write is from more than a week ago, so no report lists it.
    await rows(
      stub,
      "UPDATE versions SET recorded_at = ? WHERE path = ? AND is_current = 1",
      Date.now() - 10 * DAY,
      task.path,
    );
    // 4. The routine runs at the end of a good alarm, and queues the archive and the report.
    await putOff(false);
    await runDurableObjectAlarm(stub);
    expect(await rows(stub, "SELECT path FROM archived_tasks")).toEqual([{ path: task.path }]);
    expect(await stub.read(task.path)).toContain("archived: true");
    // 5. The owner's edit crosses the queued archive while the commit fails.
    const restore = commitDown(backend);
    const owners = (backend.files()[task.path] ?? "").replace("da sala", "da cozinha");
    backend.push({ [task.path]: owners });
    await runDurableObjectAlarm(stub);
    await everyClientReads(stub, task.path, owners);
    expect(
      await rows(stub, "SELECT count(*) AS n FROM conflicts WHERE path = ?", task.path),
    ).toEqual([{ n: 0 }]);
    expect(await rows(stub, "SELECT path FROM archived_tasks")).toEqual([{ path: task.path }]);
    await expectIndexFollows(stub);
    // 6. The next routine writes the report, and the next alarm commits it.
    restore();
    // `retry_at` has passed: GitHub's retry alarm runs GitHub's round before the routine (#109).
    await rows(stub, "UPDATE state SET value = '0' WHERE key = 'retry_at'");
    await putOff(false);
    await runDurableObjectAlarm(stub);
    await runDurableObjectAlarm(stub);
    const report = backend.files()[LIFECYCLE_REPORT_PATH] ?? "";
    expect(report).toContain("# Memory report");
    expect(report).not.toContain("## Said by the owner, through the provider");
    await expectIndexFollows(stub);
  });
});

describe("a write GitHub refuses on its own (case 7)", () => {
  it("is set aside, and every client reads the version from before it", async () => {
    const backend = vaultWith();
    const stub = vault("aceita-recusada");
    await stub.read("README.md");
    const bad = await written(stub, "other", TOOL_AGENT, {
      title: "Nota recusada",
      body: "Antes.",
      kind: "note",
    });
    await runDurableObjectAlarm(stub);
    const before = (await stub.read(bad.path)) ?? "";
    const commit = backend.commit.bind(backend);
    backend.commit = async (request) =>
      request.writes.some((write) => write.path === bad.path)
        ? { kind: "refused", reason: "UNPROCESSABLE" }
        : commit(request);
    await written(stub, "other", TOOL_AGENT, {
      title: "Nota recusada",
      body: "Depois.",
      kind: "note",
      path: bad.path,
      version: bad.version,
    });
    const good = await written(stub, "other", TOOL_AGENT, {
      title: "Nota aceita",
      body: "Passa.",
      kind: "note",
    });
    for (let run = 0; run < 3; run += 1) await runDurableObjectAlarm(stub);
    await everyClientReads(stub, bad.path, before);
    expect(await rows(stub, "SELECT path, reason FROM conflicts")).toEqual([
      { path: bad.path, reason: "refused" },
    ]);
    expect(backend.files()[good.path]).toBe(await stub.read(good.path));
    await expectIndexFollows(stub);
  });
});

describe("the index catches up (cases 8 and 9)", () => {
  it("when it started over, with the first call a write", async () => {
    vaultWith({
      "memory/people/ana.md": "# Ana\n\nMora em Lisboa.\n",
      "memory/people/bruno.md": "# Bruno\n\nMora no Porto.\n",
    });
    const stub = vault("aceita-recomeca");
    await stub.read("README.md");
    const before = await stateOf(stub, "index_commit");
    // As a new schema leaves it: the triggers clear the search.
    const empty = await runInDurableObject(stub, (_instance, state) => {
      for (const table of ["versions", "commits", "links", "entities"]) {
        state.storage.sql.exec(`DELETE FROM ${table}`);
      }
      // The index itself, as a read would search it before catching up.
      return new MemoryIndex(state.storage).search("mora");
    });
    expect(empty).toEqual([]);
    const note = await written(stub, "other", TOOL_AGENT, {
      title: "Mudanças",
      body: "Quem mora onde.",
      kind: "note",
    });
    const found = await stub.search("reader", "mora", { k: 10 });
    expect(found.ok && found.notes.map((hit) => hit.path).sort()).toEqual(
      ["memory/people/ana.md", "memory/people/bruno.md", note.path].sort(),
    );
    const after = await stateOf(stub, "index_commit");
    expect(after).not.toBe(before);
    expect(await stateOf(stub, "index_visible")).toBe(after);
    await expectIndexFollows(stub);
  });

  it("when the previous code left it, without the queued versions", async () => {
    const ana = "memory/people/ana.md";
    vaultWith({ [ana]: "# Ana\n\nMora em Lisboa.\n" });
    const stub = vault("aceita-codigo-anterior");
    await stub.read("README.md");
    // A file whose blob SHA GitHub didn't give: the index hashes it.
    await rows(stub, "UPDATE files SET blob_sha = '' WHERE path = ?", ana);
    const note = await written(stub, "other", TOOL_AGENT, {
      title: "Antes do deploy",
      body: "Escrita antes da troca de código.",
      kind: "note",
    });
    const before = await stateOf(stub, "index_commit");
    await rows(stub, "DELETE FROM state WHERE key = 'index_visible'");
    const found = await stub.search("builder", "deploy", { k: 10 });
    expect(found.ok && found.notes.map((hit) => hit.path)).toEqual([note.path]);
    const after = await stateOf(stub, "index_commit");
    expect(after).not.toBe(before);
    expect(await stateOf(stub, "index_visible")).toBe(after);
    await expectIndexFollows(stub);
  });
});

describe("an index step that throws (case 10)", () => {
  const throwOnce = () =>
    vi.spyOn(MemoryIndex.prototype, "applyNow").mockImplementationOnce(() => {
      throw new Error("the index failed");
    });

  it("rolls a write back whole, and the client gets `unavailable`", async () => {
    vaultWith();
    const stub = vault("passo-falha-escrita");
    await stub.read("README.md");
    const counts = () =>
      rows(stub, "SELECT (SELECT count(*) FROM queue) AS q, (SELECT count(*) FROM versions) AS v");
    const before = await counts();
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const thrown = throwOnce();
    expect(await stub.writeNote("other", TOOL_AGENT, { ...RECADO })).toEqual({
      ok: false,
      reason: "unavailable",
    });
    thrown.mockRestore();
    quiet.mockRestore();
    expect(await counts()).toEqual(before);
    await expectIndexFollows(stub);
  });

  it("leaves a sync in, and the next read catches up", async () => {
    const backend = vaultWith({ "memory/people/dora.md": "# Dora\n\nMora em Faro.\n" });
    const stub = vault("passo-falha-sync");
    await stub.read("README.md");
    const head = await stateOf(stub, "index_head");
    // The routine is put off: this test is about the sync's index step (#109).
    await rows(
      stub,
      "INSERT OR REPLACE INTO state (key, value) VALUES ('lifecycle_after', ?)",
      `${Date.now() + 10 * DAY}`,
    );
    backend.push({
      "memory/people/carla.md": "# Carla\n\nMora em Braga.\n",
      // A removal, and a new file with conflict markers, which nothing shows.
      "memory/people/dora.md": null,
      "memory/people/eva.md": "# Eva\n\n<<<<<<< HEAD\nBraga.\n=======\nPorto.\n>>>>>>> x\n",
    });
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const thrown = throwOnce();
    await runDurableObjectAlarm(stub);
    thrown.mockRestore();
    quiet.mockRestore();
    expect(
      await rows(stub, "SELECT path FROM files WHERE path = 'memory/people/carla.md'"),
    ).toEqual([{ path: "memory/people/carla.md" }]);
    expect(await stateOf(stub, "index_head")).toBe(head);
    const found = await stub.search("reader", "Braga", { k: 10 });
    expect(found.ok && found.notes.map((hit) => hit.path)).toEqual(["memory/people/carla.md"]);
    expect(await stub.readNote("reader", "memory/people/dora.md")).toEqual({
      ok: false,
      reason: "not_found",
    });
    await expectIndexFollows(stub);
  });

  it("rolls a forget of a note back, and the client gets `unavailable`", async () => {
    vaultWith();
    const stub = vault("passo-falha-esquece");
    await stub.read("README.md");
    const note = await written(stub, "other", TOOL_AGENT, { ...RECADO });
    await runDurableObjectAlarm(stub);
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const thrown = throwOnce();
    expect(await stub.forgetNote("other", note.path)).toEqual({ ok: false, reason: "unavailable" });
    thrown.mockRestore();
    quiet.mockRestore();
    expect((await stub.readNote("other", note.path)).ok).toBe(true);
    await expectIndexFollows(stub);
  });

  it("rolls a set-aside back, and the next alarm sets the write aside", async () => {
    const backend = vaultWith();
    const stub = vault("passo-falha-recusa");
    await stub.read("README.md");
    const commit = backend.commit.bind(backend);
    backend.commit = async (request) =>
      request.writes.some((write) => write.path.endsWith("recusada.md"))
        ? { kind: "refused", reason: "UNPROCESSABLE" }
        : commit(request);
    const bad = await written(stub, "other", TOOL_AGENT, {
      title: "Recusada",
      body: "Nunca passa.",
      kind: "note",
    });
    for (const title of ["Primeira", "Segunda"]) {
      await written(stub, "other", TOOL_AGENT, { title, body: "Passa.", kind: "note" });
    }
    const text = await stub.read(bad.path);
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const thrown = throwOnce();
    await runDurableObjectAlarm(stub);
    thrown.mockRestore();
    expect(await rows(stub, "SELECT count(*) AS n FROM queue WHERE path = ?", bad.path)).toEqual([
      { n: 1 },
    ]);
    expect(await rows(stub, "SELECT count(*) AS n FROM conflicts")).toEqual([{ n: 0 }]);
    for (const client of CLIENTS) {
      const read = await stub.readNote(client, bad.path);
      expect(read.ok && read.version, client).toBe(noteVersionSync(text ?? ""));
    }
    await expectIndexFollows(stub);
    await runDurableObjectAlarm(stub);
    quiet.mockRestore();
    expect(await rows(stub, "SELECT path, reason FROM conflicts")).toEqual([
      { path: bad.path, reason: "refused" },
    ]);
    await everyClientReads(stub, bad.path, null);
    await expectIndexFollows(stub);
  });
});

describe("two new notes with the same title at once (case 11)", () => {
  it("both land at different paths, or one is `unchanged` when they say the same", async () => {
    vaultWith();
    const stub = vault("aceita-mesmo-titulo");
    await stub.read("README.md");
    const title = "Ideia de presente";
    const pair = await Promise.all(
      ["Um livro.", "Um disco."].map((body) =>
        stub.writeNote("other", TOOL_AGENT, { title, body, kind: "note" }),
      ),
    );
    const own = memoryPath("global", "note", title);
    expect(pair.map((result) => result.ok && result.action)).toEqual(["written", "written"]);
    expect(pair.map((result) => result.ok && result.path).sort()).toEqual(
      [own, own.replace(/\.md$/, "-2.md")].sort(),
    );
    const found = await stub.search("other", "presente", { k: 10 });
    expect(found.ok && found.notes.length).toBe(2);
    await expectIndexFollows(stub);

    const same = await Promise.all(
      [0, 1].map(() =>
        stub.writeNote("other", TOOL_AGENT, {
          title: "Ideia de jantar",
          body: "Uma pizza.",
          kind: "note",
        }),
      ),
    );
    const sameOwn = memoryPath("global", "note", "Ideia de jantar");
    expect(same.map((result) => result.ok && result.action).sort()).toEqual([
      "unchanged",
      "written",
    ]);
    expect(same.map((result) => result.ok && result.path)).toEqual([sameOwn, sameOwn]);
    expect(await stub.read(sameOwn.replace(/\.md$/, "-2.md"))).toBeNull();
    await expectIndexFollows(stub);
  });
});

describe("another write takes the path between the read and the queue", () => {
  /**
   * Runs an operation in the vault while a row lands in the queue for `path` just before the
   * operation's own transaction: the second time the index is asked for its last step, which is
   * the write's catch-up. The row bypasses the index, so a catch-up is forced afterwards.
   */
  async function racing<T>(
    stub: Stub,
    path: string,
    content: string,
    run: (instance: Vault) => Promise<T>,
  ): Promise<{ result: T; calls: number }> {
    const answer = await runInDurableObject(stub, async (instance, state) => {
      const original = MemoryIndex.prototype.lastCommit;
      let calls = 0;
      const spy = vi.spyOn(MemoryIndex.prototype, "lastCommit").mockImplementation(function (
        this: MemoryIndex,
      ) {
        calls += 1;
        if (calls === 2) {
          state.storage.sql.exec(
            "INSERT INTO queue (client, path, content, summary, queued_at) VALUES ('builder', ?, ?, 'x', ?)",
            path,
            content,
            Date.now(),
          );
        }
        return original.call(this);
      });
      try {
        return { result: await run(instance), calls };
      } finally {
        spy.mockRestore();
      }
    });
    await rows(stub, "DELETE FROM state WHERE key = 'index_visible'");
    await stub.search("reader", "x", { k: 1 });
    return answer;
  }

  it("a new note moves on to the next path", async () => {
    vaultWith();
    const stub = vault("corrida-nova");
    await stub.read("README.md");
    const taken = "# Recado da Ana\n\nOutro recado, de outro cliente.\n";
    const { result, calls } = await racing(stub, RECADO_PATH, taken, (instance) =>
      instance.writeNote("other", TOOL_AGENT, { ...RECADO }),
    );
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(result).toMatchObject({
      ok: true,
      action: "written",
      path: RECADO_PATH.replace(/\.md$/, "-2.md"),
    });
    expect(await stub.read(RECADO_PATH)).toBe(taken);
    await expectIndexFollows(stub);
  });

  it("a forget answers `changed`, and removes nothing", async () => {
    vaultWith();
    const stub = vault("corrida-esquece");
    await stub.read("README.md");
    const note = await written(stub, "other", TOOL_AGENT, { ...RECADO });
    await runDurableObjectAlarm(stub);
    const newer = `${(await stub.read(note.path)) ?? ""}\nMais um detalhe.\n`;
    const { result } = await racing(stub, note.path, newer, (instance) =>
      instance.forgetNote("other", note.path),
    );
    expect(result).toEqual({ ok: false, reason: "changed" });
    expect(await stub.read(note.path)).toBe(newer);
    await expectIndexFollows(stub);
  });
});

describe("the daily report (case 12)", () => {
  it("lists the owner's words that counted before their commit", async () => {
    const backend = vaultWith();
    const stub = vault("aceita-relatorio");
    await stub.read("README.md");
    const putOff = async (later: boolean) =>
      rows(
        stub,
        "INSERT OR REPLACE INTO state (key, value) VALUES ('lifecycle_after', ?)",
        later ? `${Date.now() + 10 * DAY}` : "0",
      );
    await putOff(true);
    const v1 = await written(stub, "reader", PROVIDER_OWNER, {
      title: "Horário do dentista",
      body: "Às nove.",
      kind: "note",
    });
    await written(stub, "reader", PROVIDER_OWNER, {
      title: "Horário do dentista",
      body: "Às dez.",
      kind: "note",
      path: v1.path,
      version: v1.version,
    });
    // Another, beaten by an overlapping owner's push before its commit.
    const restore = commitDown(backend);
    const beaten = await written(stub, "reader", PROVIDER_OWNER, {
      title: "Senha do portão nova",
      body: "Trocar o código do portão.",
      kind: "note",
    });
    backend.push({ [beaten.path]: "# Portão\n\nO dono decide depois.\n" });
    await runDurableObjectAlarm(stub);
    expect(await rows(stub, "SELECT reason FROM conflicts")).toEqual([{ reason: "owner_won" }]);
    restore();
    // `retry_at` has passed: GitHub's retry alarm runs GitHub's round before the routine (#109).
    await rows(stub, "UPDATE state SET value = '0' WHERE key = 'retry_at'");
    await putOff(false);
    await runDurableObjectAlarm(stub);
    await runDurableObjectAlarm(stub);
    const report = backend.files()[LIFECYCLE_REPORT_PATH] ?? "";
    const today = new Date().toISOString().slice(0, 10);
    expect(report).toContain(
      `### reader\n\n- [[${v1.path.slice(0, -3)}|Horário do dentista]]: ${today}\n- [[${beaten.path.slice(0, -3)}|Senha do portão nova]]: ${today}`,
    );
    await expectIndexFollows(stub);
  });
});

describe("an erasure with a queued note (case 13)", () => {
  it("keeps the queued note visible and marked", async () => {
    vaultWith({ "memory/people/erased.md": "# Apagada\n\nUm texto a apagar.\n" });
    const stub = vault("aceita-apagar");
    await stub.read("README.md");
    const queued = await written(stub, "other", PROVIDER_OWNER, RECADO);
    const logged = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await stub.forget(["memory/people/erased.md"])).toMatchObject({ ok: true });
    logged.mockRestore();
    for (const client of CLIENTS) {
      const found = await stub.search(client, "recado da Ana", { k: 10 });
      expect(found.ok && found.notes.map((hit) => hit.path), client).toEqual([queued.path]);
    }
    expect(await ownerGrade(stub, queued.path)).toBe(false);
    const last = await runInDurableObject(
      stub,
      (_instance, state) => new MemoryIndex(state.storage).lastCommit()?.sha,
    );
    expect(await stateOf(stub, "index_commit")).toBe(last);
    expect(await stateOf(stub, "index_visible")).toBe(last);
    await expectIndexFollows(stub);
  });
});
