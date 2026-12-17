// The rebuild in steps (#103): after a new index schema, the alarm rebuilds the index a batch at a
// time, the memory answers `rebuilding` meanwhile, and the end is the index one rebuild gives.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { type IndexDump, MemoryIndex, type ReaderPolicy } from "@zikaron/memory";
import type { FakeVaultBackend } from "@zikaron/vault/fake";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { replaceRebuildForTesting } from "../src/index.ts";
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

const NOTES = 12;
const QUEUED_WORD = "jabuticabeira";
const ONE_WORD = "pitangueira";
const HELD = "memory/notes/held.md";
const CONFLICTED = "<<<<<<< HEAD\nLinha A.\n=======\nLinha Z.\n>>>>>>> x\n";

/**
 * Twelve notes the index takes, one with a frontmatter it can't read, and files it never takes: the
 * root, the report's folder and a persona. A held file with nothing before its conflict joins them.
 */
function files(): Record<string, string> {
  const notes: Record<string, string> = {
    "memory/_lint/report.md": "# Report\n",
    "agents/kelpie/SOUL.md": "# Persona\n",
    "memory/notes/broken.md": "---\nkind: [unclosed\n---\n# Quebrada\n\nMora em Lisboa.\n",
  };
  for (let at = 0; at < NOTES - 1; at += 1) {
    const extra = at === 5 ? ` Tem uma ${ONE_WORD}.` : "";
    notes[`memory/notes/n${String(at).padStart(2, "0")}.md`] =
      `---\naliases: [Apelido ${at}]\nentities: [Assunto ${at % 3}]\n---\n# Nota ${at}\n\nMora em Lisboa, ver [[n${String((at + 1) % (NOTES - 1)).padStart(2, "0")}]].${extra}\n`;
  }
  return notes;
}

async function sql(query: string, ...bindings: unknown[]): Promise<Record<string, unknown>[]> {
  return runInDurableObject(vaultStub(), (_instance, state) =>
    state.storage.sql.exec(query, ...bindings).toArray(),
  );
}

async function stateOf(key: string): Promise<string | undefined> {
  const found = (await sql("SELECT value FROM state WHERE key = ?", key)) as { value: string }[];
  return found[0]?.value;
}

const markers = async () => ({
  head: await stateOf("index_head"),
  commit: await stateOf("index_commit"),
  visible: await stateOf("index_visible"),
});

const alarmAt = () =>
  runInDurableObject(vaultStub(), (_instance, state) => state.storage.getAlarm());

const index = <T>(read: (index: MemoryIndex) => T): Promise<T> =>
  runInDurableObject(vaultStub(), (_instance, state) => read(new MemoryIndex(state.storage)));

const rebuilding = () => index((each) => each.rebuilding());
const currentCount = async () => (await index((each) => each.currentPaths())).length;

/** What a rebuild in steps and one in a go make differ: the commit ids and the ingestion times. */
function strip(dump: IndexDump) {
  return {
    versions: dump.versions.map(
      ({ commit, recordedAt, replacedAt, supersedes, replacedBy, ...rest }) => ({
        ...rest,
        supersedes: supersedes !== null,
        replaced: replacedBy !== null,
      }),
    ),
    entities: dump.entities.map(({ commit, ...rest }) => rest),
    aliases: dump.aliases.map(({ commit, ...rest }) => rest),
    links: dump.links.map(({ commit, ...rest }) => rest),
  };
}

const dump = async () => strip(await index((each) => each.dump()));

/** The paths a search finds for a word, as `reader` sees them. */
async function searched(query: string): Promise<string[]> {
  const { body } = await v1("reader", "search", { query, k: 10 });
  return (body.notes as { path: string }[]).map((note) => note.path).sort();
}

interface Prepared {
  backend: FakeVaultBackend;
  queued: string;
  reference: Awaited<ReturnType<typeof dump>>;
  before: Awaited<ReturnType<typeof markers>>;
  found: Record<string, string[]>;
}

/**
 * A synced vault with a queued note, the reference index (#84's catch-up over an emptied index),
 * then the start over that a new schema's deploy makes, with steps of 3 files.
 */
async function prepare(): Promise<Prepared> {
  const backend = vaultWith(files());
  const stub = vaultStub();
  await stub.read("README.md");
  backend.push({ [HELD]: CONFLICTED });
  await stub.requestSync("refs/heads/main");
  await runDurableObjectAlarm(stub);
  const written = await v1("builder", "write", {
    title: "Fila",
    body: `Escrita antes da reconstrução, sobre a ${QUEUED_WORD}.`,
    kind: "note",
    source: "agent",
  });
  expect(written.body.ok).toBe(true);
  await runInDurableObject(stub, (_instance, state) => {
    for (const table of ["versions", "commits", "links", "entities", "aliases"]) {
      state.storage.sql.exec(`DELETE FROM ${table}`);
    }
  });
  const found = {
    [QUEUED_WORD]: await searched(QUEUED_WORD),
    [ONE_WORD]: await searched(ONE_WORD),
  };
  const reference = await dump();
  expect(reference.versions.filter((version) => version.replaced === false)).toHaveLength(
    NOTES + 1,
  );
  const before = await markers();
  await startIndexOver(stub);
  replaceRebuildForTesting({ files: 3 });
  return { backend, queued: String(written.body.path), reference, before, found };
}

/** One step of the rebuild, or the alarm after it. */
const step = () => runAlarm(vaultStub());

/** Runs the alarm until the mark is gone; how many steps it took. */
async function finish(): Promise<number> {
  let steps = 0;
  while (await rebuilding()) {
    await step();
    steps += 1;
    expect(steps).toBeLessThan(20);
  }
  return steps;
}

beforeEach(async () => {
  await useAccess();
});

describe("the rebuild in steps (#103)", () => {
  it("applies one batch per alarm and ends in five steps with the index of one rebuild", async () => {
    const { backend, queued, reference, found } = await prepare();
    const commits = backend.commitRequests.length;
    const head = await stateOf("head");
    const counts: number[] = [];
    for (let at = 1; at <= 4; at += 1) {
      await step();
      counts.push(await currentCount());
      expect(await rebuilding()).toBe(true);
      // A push and its webhook between two steps: nothing syncs, commits or writes the report.
      if (at === 2) {
        backend.push({
          "memory/notes/pushed.md": "# Empurrada\n\nChegou durante a reconstrução.\n",
        });
        await vaultStub().requestSync("refs/heads/main");
      }
      expect(await stateOf("head")).toBe(head);
      expect(backend.commitRequests).toHaveLength(commits);
    }
    expect(counts).toEqual([3, 6, 9, 12]);
    await step();
    expect(await rebuilding()).toBe(false);
    expect(await dump()).toEqual(reference);
    // The last step moved the markers: the index counts as at the head.
    const last = await index((each) => each.lastCommit()?.sha);
    expect(await markers()).toEqual({ head, commit: last, visible: last });
    expect(await stateOf("rebuild_failures")).toBe("0");

    // The memory answers again, with what it answered before.
    expect(await searched(QUEUED_WORD)).toEqual(found[QUEUED_WORD]);
    expect(await searched(ONE_WORD)).toEqual(found[ONE_WORD]);
    expect(
      (
        await v1("reader", "write", {
          title: "Depois",
          body: "Nova.",
          kind: "note",
          source: "agent",
        })
      ).body.ok,
    ).toBe(true);
    // The frozen flush and sync run: the queued write reaches git, and the push is synced.
    await step();
    expect(backend.files()[queued]).toContain(QUEUED_WORD);
    expect(await searched("Chegou")).toEqual(["memory/notes/pushed.md"]);
  });

  it("answers `rebuilding` to every read, and none answers an empty result", async () => {
    await prepare();
    const path = "memory/notes/n01.md";
    const routes: [string, Record<string, unknown>][] = [
      ["core", {}],
      ["recall", { question: "Onde mora a Nota 1?" }],
      ["search", { query: "Lisboa" }],
      ["read", { path }],
      ["pending", {}],
    ];
    for (const [route, body] of routes) {
      expect(await v1("reader", route, body), route).toEqual({
        status: 503,
        body: { ok: false, reason: "rebuilding" },
      });
    }
    const tools: [string, Record<string, unknown>][] = [
      ["memory_search", { query: "Lisboa" }],
      ["memory_read", { path }],
      ["memory_pending", {}],
    ];
    for (const [name, args] of tools) {
      const answer = await tool("reader", name, args);
      expect(answer.isError, name).toBe(true);
      expect(answer.text, name).toMatch(/^Refused \(rebuilding\): /);
    }
    expect(await rebuilding()).toBe(true);
    // A value that isn't valid is refused first, during a rebuild too (#110).
    const early = await v1("reader", "search", { query: "Lisboa", asOf: "ontem" });
    expect(early.status).toBe(400);
    expect(early.body.reason).toBe("invalid");
    // A reader that isn't exposed is refused first, during a rebuild too (#165).
    for (const client of ["builder", "claude-code", "other"] as const) {
      for (const route of ["search", "read"] as const) {
        const body = route === "search" ? { query: "Lisboa" } : { path: "memory/notes/a.md" };
        expect(await v1(client, route, { ...body, asOf: "ontem" })).toEqual({
          status: 200,
          body: { ok: false, reason: "as_of_not_allowed" },
        });
      }
      const answer = await tool(client, "memory_read", {
        path: "memory/notes/a.md",
        asOf: "ontem",
      });
      expect(answer.text).toMatch(/^Refused \(as_of_not_allowed\): /);
    }
  });

  it("answers `rebuilding` to every write, and nothing is queued or committed", async () => {
    const { backend } = await prepare();
    const commits = backend.commitRequests.length;
    const queue = await sql("SELECT id, path FROM queue ORDER BY id");
    const path = "memory/notes/n01.md";
    expect(
      await v1("reader", "write", { title: "Nova", body: "Texto.", kind: "note", source: "agent" }),
    ).toEqual({ status: 503, body: { ok: false, reason: "rebuilding" } });
    expect(
      await v1("reader", "edit", { path, version: "0123456789ab", edit: "append", text: "a" }),
    ).toEqual({ status: 503, body: { ok: false, reason: "rebuilding" } });
    expect(await v1("reader", "feedback", { path, signal: "wrong" })).toEqual({
      status: 503,
      body: { ok: false, reason: "rebuilding" },
    });
    const tools: [ClientName, string, Record<string, unknown>][] = [
      ["reader", "memory_write", { title: "Nova", body: "Texto.", kind: "note", source: "agent" }],
      ["reader", "memory_archive", { path, version: "0123456789ab" }],
      ["reader", "memory_forget", { path }],
      ["reader", "memory_feedback", { path, signal: "wrong" }],
      ["reader", "memory_edit", { path, version: "0123456789ab", edit: "append", text: "a" }],
    ];
    for (const [client, name, args] of tools) {
      expect((await tool(client, name, args)).text, name).toMatch(/^Refused \(rebuilding\): /);
    }
    // A refusal the request earns on its own comes first, as docs/api.md says.
    const note = { title: "Nova", body: "Texto.", kind: "note", source: "agent" };
    for (const [extra, reason] of [
      [{ aliases: ["Outro nome"] }, "aliases"],
      [{ pinned: true }, "pinned"],
      [{ context: "cron" }, "cron"],
    ] as const) {
      expect((await v1("reader", "write", { ...note, ...extra })).body, reason).toEqual({
        ok: false,
        reason,
      });
    }
    expect((await v1("reader", "feedback", { path, signal: "useful" })).status).toBe(400);
    expect(
      (await v1("reader", "edit", { path, version: "0123456789ab", edit: "move", text: "a" }))
        .status,
    ).toBe(400);
    expect(await sql("SELECT id, path FROM queue ORDER BY id")).toEqual(queue);
    expect(backend.commitRequests).toHaveLength(commits);
  });

  it("resumes on a new index over the same storage", async () => {
    const { reference } = await prepare();
    await step();
    await step();
    expect(await rebuilding()).toBe(true);
    expect(await currentCount()).toBe(6);
    expect(await finish()).toBe(3);
    expect(await dump()).toEqual(reference);
  });

  it("never takes a partial index as complete, even with the mark gone", async () => {
    const { reference, before } = await prepare();
    await step();
    await step();
    expect(await markers()).toEqual(before);
    expect(await index((each) => each.lastCommit()?.sha)).not.toBe(before.commit);
    // A server without this code ignores the mark: it completes the index before it reads.
    await sql("DELETE FROM meta WHERE key = 'rebuild'");
    expect((await v1("reader", "search", { query: "Lisboa" })).status).toBe(200);
    expect(await dump()).toEqual(reference);
  });

  it("retries a failed step on its own counter, and a request or a webhook doesn't cut it short", async () => {
    await prepare();
    await sql(
      "INSERT OR REPLACE INTO state (key, value) VALUES ('failures', '0'), ('retry_at', '0')",
    );
    replaceRebuildForTesting({ files: 3, fail: 2 });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const waits: number[] = [];
    for (let failure = 1; failure <= 2; failure += 1) {
      const at = Date.now();
      await step();
      const alarm = (await alarmAt()) ?? 0;
      waits.push(alarm - at);
      expect(await stateOf("rebuild_failures")).toBe(`${failure}`);
      expect(await currentCount()).toBe(0);
      // Neither a request nor a push moves the backoff.
      expect((await v1("reader", "search", { query: "Lisboa" })).body.reason).toBe("rebuilding");
      await vaultStub().requestSync("refs/heads/main");
      expect(await alarmAt()).toBe(alarm);
    }
    expect(waits[0]).toBeGreaterThanOrEqual(4_000);
    expect(waits[0]).toBeLessThanOrEqual(6_000);
    expect(waits[1]).toBeGreaterThanOrEqual(9_000);
    expect(waits[1]).toBeLessThanOrEqual(11_000);
    const lines = JSON.stringify(logged.mock.calls);
    logged.mockRestore();
    expect(lines).toContain("a step of the index's rebuild failed");
    expect(lines).not.toContain("memory/");
    // GitHub's own backoff didn't move.
    expect([await stateOf("failures"), await stateOf("retry_at")]).toEqual(["0", "0"]);
    expect(await finish()).toBe(5);
    expect(await stateOf("rebuild_failures")).toBe("0");
  });

  it("runs its steps at once while a GitHub retry waits", async () => {
    await prepare();
    const retryAt = Date.now() + 2 * 60 * 60_000;
    await sql(
      "INSERT OR REPLACE INTO state (key, value) VALUES ('failures', '3'), ('retry_at', ?)",
      `${retryAt}`,
    );
    await step();
    expect(await currentCount()).toBe(3);
    // The next step is set for now, never for GitHub's retry.
    expect((await alarmAt()) ?? 0).toBeLessThan(retryAt);
    expect(await finish()).toBe(4);
    expect(await stateOf("retry_at")).toBe(`${retryAt}`);
  });

  it("sets the alarm to now on the first request that finds it pending", async () => {
    await prepare();
    await runInDurableObject(vaultStub(), (_instance, state) =>
      state.storage.setAlarm(Date.now() + 60 * 60_000),
    );
    expect((await v1("reader", "search", { query: "Lisboa" })).status).toBe(503);
    expect((await alarmAt()) ?? 0).toBeLessThanOrEqual(Date.now());
  });

  it("ends at once in a vault never synced", async () => {
    vaultWith(files());
    await runInDurableObject(vaultStub(), () => undefined);
    await startIndexOver(vaultStub());
    expect((await v1("reader", "search", { query: "Lisboa" })).status).toBe(503);
    await step();
    expect(await rebuilding()).toBe(false);
    expect((await v1("reader", "search", { query: "Lisboa" })).status).toBe(200);
  });
});

describe("the owner's erasure during a rebuild (#103)", () => {
  it("completes the index before its sync, and ends the rebuild", async () => {
    const { backend, queued } = await prepare();
    await step();
    const kept = files();
    delete kept["memory/notes/n00.md"];
    backend.forcePush({ "README.md": "# Vault", ...kept });
    const logged = vi.spyOn(console, "log").mockImplementation(() => {});
    const forgot = await vaultStub().forget(["memory/notes/n00.md"]);
    logged.mockRestore();
    expect(forgot).toMatchObject({ ok: true, stillInVault: [] });
    expect(await rebuilding()).toBe(false);
    expect(await stateOf("rebuild_failures")).toBe("0");
    expect(await searched(QUEUED_WORD)).toEqual([queued]);
    expect(await index((each) => each.currentPaths())).not.toContain("memory/notes/n00.md");
    expect(await currentCount()).toBe(NOTES);
  });

  it("answers `unavailable` and keeps the mark when the completion fails, and a second call erases", async () => {
    await prepare();
    await step();
    const failing = vi.spyOn(MemoryIndex.prototype, "applyNow").mockImplementationOnce(() => {
      throw new Error("a synthetic failure");
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await vaultStub().forget(["memory/notes/n00.md"])).toEqual({
      ok: false,
      reason: "unavailable",
    });
    failing.mockRestore();
    logged.mockRestore();
    expect(await rebuilding()).toBe(true);
    const quiet = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await vaultStub().forget(["memory/notes/n00.md"])).toMatchObject({ ok: true });
    quiet.mockRestore();
    expect(await rebuilding()).toBe(false);
  });
});

describe("trust across a rebuild (#103)", () => {
  it("a note the server committed for an agent still doesn't count as the owner's", async () => {
    vaultWith(files());
    const stub = vaultStub();
    await stub.read("README.md");
    const written = await v1("builder", "write", {
      title: "Conclusão",
      body: "Uma conclusão do agente.",
      kind: "note",
      source: "agent",
    });
    const path = String(written.body.path);
    await runDurableObjectAlarm(stub);
    const policy: ReaderPolicy = {
      client: "reader",
      mode: "exposed",
      trusted: ["builder", "claude-code", "other"],
      ownerClaims: ["reader"],
    };
    expect(await index((each) => each.trust(path, policy)?.ownerGrade)).toBe(false);
    const authored = await sql("SELECT count(*) AS n FROM authored_blobs");
    await startIndexOver(stub);
    replaceRebuildForTesting({ files: 3 });
    expect(await sql("SELECT count(*) AS n FROM authored_blobs")).toEqual(authored);
    await finish();
    expect(await index((each) => each.trust(path, policy)?.ownerGrade)).toBe(false);
  });
});
