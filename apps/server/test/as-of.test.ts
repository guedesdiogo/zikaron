// Questions about the past (#110, #165): what the memory held at an instant, only for an exposed reader.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { replaceBackendForTesting } from "../src/index.ts";
import { flush, tool, useAccess, v1, vaultWith } from "./access.ts";

const NOT_FOUND = { status: 200, body: { ok: false, reason: "not_found" } };
const BEFORE_HISTORY = { status: 200, body: { ok: false, reason: "before_history" } };
const AS_OF_NOT_ALLOWED = { status: 200, body: { ok: false, reason: "as_of_not_allowed" } };
const REFUSED = {
  isError: true,
  text: "Refused (as_of_not_allowed): Only a client that reads outside content (exposed) can ask about the past. Ask again without asOf.",
};
const NOT_EXEMPT = ["builder", "claude-code", "other"] as const;
const DAY = 24 * 60 * 60 * 1000;

beforeEach(async () => {
  await useAccess();
  vi.useFakeTimers({ toFake: ["Date"] });
  // Later than any real clock, so every commit of the test is recorded at the clock it sets.
  vi.setSystemTime(Date.parse("2030-01-10T12:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

/** Moves the clock on, so the next commits are recorded later. */
const later = (days: number) => vi.setSystemTime(Date.now() + days * DAY);

type Client = "reader" | "builder" | "claude-code" | "other";
type Hits = { ok: boolean; text: string; notes: { path: string; version: string | null }[] };

const searched = async (client: Client, query: string, extra = {}) =>
  (await v1(client, "search", { query, k: 10, ...extra })).body as unknown as Hits;
const found = async (client: Client, query: string, extra = {}) =>
  (await searched(client, query, extra)).notes.map((note) => note.path);

/** A note written through `/v1/write`, as an agent's own note unless `extra` says otherwise. */
async function written(client: Client, title: string, body: string, extra = {}): Promise<string> {
  const answer = await v1(client, "write", {
    source: "agent",
    kind: "note",
    title,
    body,
    ...extra,
  });
  expect(answer.body.ok).toBe(true);
  return answer.body.path as string;
}

/** Writes over the note at `path`, from the version its reader sees now. */
async function rewritten(client: Client, path: string, title: string, body: string, extra = {}) {
  const read = await v1(client, "read", { path });
  return written(client, title, body, { path, version: read.body.version, ...extra });
}

const textOf = async (client: Client, path: string, asOf?: string) =>
  (await v1(client, "read", asOf === undefined ? { path } : { path, asOf })).body.text as string;

describe("a question about the past (#110)", () => {
  it("answers with the version the memory held then, through the routes and the tools", async () => {
    vaultWith();
    const path = await written("builder", "Horário da padaria", "A padaria abre às seis.");
    await flush();
    later(2);
    const feira = await written("builder", "Feira de janeiro", "A feira de janeiro abre cedo.");
    await rewritten(
      "builder",
      path,
      "Horário da padaria",
      `A padaria abre às sete. Ver [[${feira.slice(0, -3)}]].`,
    );
    await flush();
    later(2);

    const now = await v1("builder", "read", { path });
    expect(now.body.text).toContain("abre às sete");
    expect(now.body.text).toContain("Links:");

    const then = await v1("reader", "read", { path, asOf: "2030-01-11" });
    expect(then.body).toMatchObject({ ok: true, version: null });
    expect(then.body.text).toContain("abre às seis");
    expect(then.body.text).toContain(" · replaced since");
    expect(then.body.text).not.toContain("abre às sete");
    expect(then.body.text).not.toContain("Links:");

    const evening = await v1("reader", "read", { path, asOf: "2030-01-12T20:00:00-03:00" });
    expect(evening.body.text).toContain("abre às sete");
    expect(evening.body.text).not.toContain("Links:");
    expect(evening.body.version).toBe(now.body.version);

    const past = await searched("reader", "padaria", { asOf: "2030-01-11" });
    expect(past.notes.map((note) => note.path)).toEqual([path]);
    expect(past.notes[0]?.version).toBeNull();
    expect(past.text).toContain("replaced since");

    // A search of the past drops month names from its words.
    expect(await found("builder", "janeiro")).toContain(feira);
    expect(await found("reader", "janeiro", { asOf: "2030-01-13" })).toEqual([]);

    const read = await tool("reader", "memory_read", { path, asOf: "2030-01-11" });
    expect(read.text).toContain("abre às seis");
    expect(read.text).toContain("replaced since");

    const both = await tool("builder", "memory_search", { query: "abre", k: 10 });
    expect(both.text).toContain("Horário da padaria");
    expect(both.text).toContain("Feira de janeiro");
    const before = await tool("reader", "memory_search", {
      query: "abre",
      k: 10,
      asOf: "2030-01-11",
    });
    expect(before.text).toContain("Horário da padaria");
    expect(before.text).not.toContain("Feira de janeiro");

    expect((await searched("builder", "padaria", { asOf: null })).notes).toEqual(
      (await searched("builder", "padaria")).notes,
    );
    // A read's fence is new each time, so a read of now is told by its version and its links.
    const ofNow = await v1("builder", "read", { path, asOf: null });
    expect(ofNow.body.version).toBe(now.body.version);
    expect(ofNow.body.text).toContain("Links:");

    const archived = await v1("builder", "archive", { path, version: now.body.version });
    expect(archived.body.ok).toBe(true);
    await flush();
    expect(await textOf("reader", path, "2030-01-11")).toContain("abre às seis");
    expect(await found("reader", "padaria", { asOf: "2030-01-11" })).not.toContain(path);
    expect(
      await found("reader", "padaria", { asOf: "2030-01-11", includeArchived: true }),
    ).toContain(path);
  });

  it("leaves a note forgotten since out of the past, before its commit and when a new note takes its path", async () => {
    vaultWith();
    const path = await written("builder", "Cor da cerca", "A cerca é azul.");
    await flush();
    later(2);
    expect(await found("reader", "cerca azul", { asOf: "2030-01-11" })).toContain(path);

    expect((await v1("builder", "forget", { path })).body).toEqual({ ok: true, path });
    // Before the commit.
    expect(await found("reader", "cerca azul", { asOf: "2030-01-11" })).toEqual([]);
    expect(await v1("reader", "read", { path, asOf: "2030-01-11" })).toEqual(NOT_FOUND);
    await flush();
    later(2);
    expect(await v1("reader", "read", { path, asOf: "2030-01-11" })).toEqual(NOT_FOUND);
    expect(await found("reader", "cerca azul", { asOf: "2030-01-11" })).toEqual([]);

    expect(await written("builder", "Cor da cerca", "A cerca é verde.")).toBe(path);
    await flush();
    expect(await v1("reader", "read", { path, asOf: "2030-01-11" })).toEqual(NOT_FOUND);
    expect(await found("reader", "cerca azul", { asOf: "2030-01-11" })).toEqual([]);
    expect(await textOf("builder", path)).toContain("verde");
  });

  it("refuses asOf to `builder` and `other` for a note hidden from them, as for a missing path", async () => {
    vaultWith();
    const path = await written("reader", "Recado da Ana", "A Ana mandou um recado.", {
      source: "external",
    });
    await flush();
    later(2);
    await rewritten("reader", path, "Recado da Ana", "A Ana mandou outro recado.");
    await flush();
    later(2);

    for (const client of ["builder", "other"] as const) {
      for (const asOf of ["2030-01-11", "2030-01-13"]) {
        expect(await v1(client, "read", { path, asOf })).toEqual(AS_OF_NOT_ALLOWED);
        expect(await v1(client, "read", { path: "memory/notes/nao-existe.md", asOf })).toEqual(
          AS_OF_NOT_ALLOWED,
        );
        expect(await v1(client, "search", { query: "recado Ana", k: 10, asOf })).toEqual(
          AS_OF_NOT_ALLOWED,
        );
        expect(await tool(client, "memory_read", { path, asOf })).toEqual(REFUSED);
      }
    }
    const first = await textOf("reader", path, "2030-01-11");
    expect(first).toContain("origin: reader, from outside, pending");
    expect(first).toContain("replaced since");
    expect(await textOf("reader", path, "2030-01-13")).toContain("inherited taint");
  });

  it("refuses asOf to `claude-code` and `other` for a note they see now, as for a missing path", async () => {
    vaultWith();
    const path = await written("builder", "Placa do portão", "A placa do portão é verde.");
    await flush();
    later(2);
    for (const client of ["claude-code", "other"] as const) {
      expect(await textOf(client, path)).toContain("é verde");
      expect(await v1(client, "read", { path, asOf: "2030-01-11" })).toEqual(AS_OF_NOT_ALLOWED);
      expect(
        await v1(client, "read", { path: "memory/notes/nao-existe.md", asOf: "2030-01-11" }),
      ).toEqual(AS_OF_NOT_ALLOWED);
      expect(
        await tool(client, "memory_search", { query: "placa portão", asOf: "2030-01-11" }),
      ).toEqual(REFUSED);
    }
  });

  it("refuses an asOf that isn't valid or is in the future, and answers before_history outside the horizon", async () => {
    vaultWith();
    // The client is checked first, before the value.
    expect(
      await v1("builder", "read", { path: "memory/notes/nao-existe.md", asOf: "ontem" }),
    ).toEqual(AS_OF_NOT_ALLOWED);
    expect(await v1("builder", "search", { query: "padaria", asOf: "2030-01-10" })).toEqual(
      AS_OF_NOT_ALLOWED,
    );
    const asOf = "2030-01-10";
    expect(await v1("reader", "search", { query: "padaria", asOf })).toEqual(BEFORE_HISTORY);
    expect(await v1("reader", "read", { path: "memory/notes/nao-existe.md", asOf })).toEqual(
      BEFORE_HISTORY,
    );
    expect(await tool("reader", "memory_search", { query: "padaria", asOf })).toEqual({
      isError: true,
      text: "Refused (before_history): The memory's history doesn't reach that instant: it keeps at most the last 7 days, and starts again after a rebuild.",
    });

    const path = await written("builder", "Horário da feira", "A feira abre às oito.");
    await flush();

    const future = await v1("reader", "search", { query: "feira", asOf: "2030-02-01" });
    expect(future.status).toBe(400);
    expect(future.body.reason).toBe("invalid");
    expect(future.body.problems).toContain("`asOf` can't be in the future");
    expect((await tool("reader", "memory_read", { path, asOf: "2030-02-01" })).text).toBe(
      "Refused (invalid): `asOf` can't be in the future",
    );

    for (const value of ["ontem", "2030-01-10T12:00:00", "2030-02-30"]) {
      const answer = await v1("reader", "read", { path, asOf: value });
      expect(answer.status).toBe(400);
      expect(answer.body.reason).toBe("invalid");
      expect(answer.body.problems).toContain(
        "`asOf` must be a date (YYYY-MM-DD) or a date-time with its offset",
      );
    }

    later(10);
    expect(await v1("reader", "read", { path, asOf: "2030-01-11" })).toEqual(BEFORE_HISTORY);
    expect((await v1("reader", "read", { path, asOf: "2030-01-14" })).body.ok).toBe(true);
  });

  it("puts a version read with asOf through the same secret filter as a read of now, and refuses the past to a reader a taint hides from", async () => {
    const backend = vaultWith();
    // Secrets go before a version reaches the index, so the past shows what a read of now showed.
    const wifi = await written("builder", "Wifi do escritório", "A senha do wifi é Xyz98765!");
    await flush();
    const shownThen = await textOf("builder", wifi);
    expect(shownThen).not.toContain("Xyz98765");
    expect(shownThen).toContain("[REDACTED:");
    later(2);
    await rewritten("builder", wifi, "Wifi do escritório", "O wifi mudou de senha.");
    await flush();
    later(2);
    const past = await textOf("reader", wifi, "2030-01-11");
    expect(past).toContain("[REDACTED:");
    expect(past).not.toContain("Xyz98765");
    const hits = await searched("reader", "wifi escritório", { asOf: "2030-01-11" });
    expect(hits.notes.map((note) => note.path)).toEqual([wifi]);
    expect(hits.text).not.toContain("Xyz98765");

    // The taint is read per version: a version from outside stays hidden from `builder`, though the
    // owner's later edit made the note one it sees now.
    const recado = await written("reader", "Recado do síndico", "O síndico mandou um recado.", {
      source: "external",
    });
    await flush();
    expect(await v1("builder", "read", { path: recado })).toEqual(NOT_FOUND);
    later(2);
    backend.push({ [recado]: "# Recado do síndico\n\nO dono reescreveu o recado.\n" });
    await flush();
    later(2);
    expect(await textOf("builder", recado)).toContain("O dono reescreveu");
    expect(await v1("builder", "read", { path: recado, asOf: "2030-01-15" })).toEqual(
      AS_OF_NOT_ALLOWED,
    );
    expect(
      await v1("builder", "search", { query: "recado síndico", k: 10, asOf: "2030-01-15" }),
    ).toEqual(AS_OF_NOT_ALLOWED);
    expect(await textOf("reader", recado, "2030-01-15")).toContain("from outside");
  });

  it("refuses every lookup of the past from a reader that isn't exposed, before anything else", async () => {
    vaultWith();
    const outside = await written("reader", "Recado da Ana", "A Ana mandou um recado.", {
      source: "external",
    });
    const own = await written("builder", "Placa do portão", "A placa do portão é verde.");
    await flush();
    later(2);
    const paths = [
      outside,
      own,
      "memory/notes/nao-existe.md",
      `memory/notes/${"a".repeat(300)}.md`,
    ];
    const values = ["2030-01-11", "ontem", "2030-02-01", "2030-01-01"];
    for (const client of NOT_EXEMPT) {
      for (const asOf of values) {
        for (const path of paths) {
          expect(await v1(client, "read", { path, asOf })).toEqual(AS_OF_NOT_ALLOWED);
          expect(await tool(client, "memory_read", { path, asOf })).toEqual(REFUSED);
        }
        for (const query of ["Recado Ana", "placa portão", "zzz"]) {
          expect(await v1(client, "search", { query, k: 10, asOf })).toEqual(AS_OF_NOT_ALLOWED);
          expect(await tool(client, "memory_search", { query, asOf })).toEqual(REFUSED);
        }
      }
    }
    // The vault's state comes after the client: with the vault off, only the exposed reader gets it.
    replaceBackendForTesting(null);
    for (const client of NOT_EXEMPT) {
      expect(await v1(client, "search", { query: "Recado Ana", asOf: "2030-01-11" })).toEqual(
        AS_OF_NOT_ALLOWED,
      );
      expect(await v1(client, "read", { path: own, asOf: "2030-01-11" })).toEqual(
        AS_OF_NOT_ALLOWED,
      );
    }
    expect(await v1("reader", "search", { query: "Recado Ana", asOf: "2030-01-11" })).toEqual({
      status: 503,
      body: { ok: false, reason: "vault_off" },
    });
  }, 60_000);
});
