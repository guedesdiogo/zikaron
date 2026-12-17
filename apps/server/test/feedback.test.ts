// Feedback on a note (#112): a client says helpful, stale or wrong about a note it sees, kept
// outside the vault, one per client, note and version, and changing nothing by itself.
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { flush, tool, useAccess, v1, vaultStub, vaultWith } from "./access.ts";

beforeEach(async () => {
  await useAccess();
});

const NOT_FOUND = { status: 200, body: { ok: false, reason: "not_found" } };
const NOTE = { source: "agent", kind: "note" };

const rowsOf = () =>
  runInDurableObject(vaultStub(), (_instance, state) =>
    state.storage.sql
      .exec("SELECT client, path, version, signal FROM feedback ORDER BY client")
      .toArray(),
  );

/** Puts the daily routine off, so no alarm of the test commits its report (as in accepted.test.ts). */
const putOff = () =>
  runInDurableObject(vaultStub(), (_instance, state) => {
    state.storage.sql.exec(
      "INSERT OR REPLACE INTO state (key, value) VALUES ('lifecycle_after', ?)",
      `${Date.now() + 10 * 86_400_000}`,
    );
  });

/** A note `builder` writes through /v1/write: its path and version. */
async function bakery(): Promise<{ path: string; version: string }> {
  const written = await v1("builder", "write", {
    ...NOTE,
    title: "Horário da padaria",
    body: "A padaria abre às seis.",
  });
  expect(written.body.ok).toBe(true);
  await flush();
  return { path: written.body.path as string, version: written.body.version as string };
}

describe("feedback on a note (#112)", () => {
  it("records a signal, with or without the version, once per client per version", async () => {
    vaultWith();
    const { path, version } = await bakery();
    expect(await v1("builder", "feedback", { path, signal: "helpful" })).toEqual({
      status: 200,
      body: { ok: true, path, version, signal: "helpful" },
    });
    expect(await tool("builder", "memory_feedback", { path, signal: "stale", version })).toEqual({
      text: `Recorded: stale for ${path}, version ${version}.`,
      isError: false,
    });
    expect(await v1("other", "feedback", { path, signal: "wrong", version: "" })).toEqual({
      status: 200,
      body: { ok: true, path, version, signal: "wrong" },
    });
    expect(await rowsOf()).toEqual([
      { client: "builder", path, version, signal: "stale" },
      { client: "other", path, version, signal: "wrong" },
    ]);
    // An archived note is read by its path, so it takes signals too.
    const archived = await v1("builder", "archive", { path, version });
    expect(archived.body.ok).toBe(true);
    const newer = archived.body.version as string;
    expect(newer).not.toBe(version);
    expect(await v1("builder", "feedback", { path, signal: "stale" })).toEqual({
      status: 200,
      body: { ok: true, path, version: newer, signal: "stale" },
    });
  });

  it("refuses an old version, a scheduled routine and the problems of a signal", async () => {
    vaultWith();
    const { path, version } = await bakery();
    const rewritten = await v1("builder", "write", {
      ...NOTE,
      path,
      version,
      title: "Horário da padaria",
      body: "A padaria abre às sete.",
    });
    expect(rewritten.body.ok).toBe(true);
    await flush();
    expect(await v1("builder", "feedback", { path, signal: "wrong", version })).toEqual({
      status: 200,
      body: { ok: false, reason: "changed" },
    });
    expect(await tool("builder", "memory_feedback", { path, signal: "wrong", version })).toEqual({
      text: "Refused (changed): The note changed since that version: read it again, or send the signal without a version.",
      isError: true,
    });
    const refused = async (body: Record<string, unknown>, problem: string) => {
      const answer = await v1("builder", "feedback", body);
      expect(answer.status).toBe(400);
      expect(answer.body.reason).toBe("invalid");
      expect((answer.body.problems as string[]).join("; ")).toContain(problem);
    };
    await refused(
      { path, signal: "wrong", version: "xyz" },
      "`version` must be the 12 letters and digits memory_read or memory_search showed, as shown",
    );
    await refused({ path, signal: "useful" }, "`signal` must be helpful, stale or wrong");
    await refused({ path: 1, signal: "wrong" }, "`path` must be a string");
    const missing = await tool("builder", "memory_feedback", { path });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("`signal` is required");
    expect(await v1("builder", "feedback", { path, signal: "wrong", context: "cron" })).toEqual({
      status: 200,
      body: { ok: false, reason: "cron" },
    });
    expect(
      await tool("builder", "memory_feedback", { path, signal: "wrong", context: "cron" }),
    ).toEqual({
      text: "Refused (cron): Scheduled routines do not write to the memory.",
      isError: true,
    });
    for (const other of ["memory/notes/nao-existe.md", "a".repeat(301)]) {
      expect(await v1("builder", "feedback", { path: other, signal: "wrong" })).toEqual(NOT_FOUND);
    }
    expect(await vaultStub().noteFeedback("nobody", path, "wrong")).toEqual({
      ok: false,
      reason: "unauthorized",
    });
    expect(await rowsOf()).toEqual([]);
  });

  it("answers a note the client doesn't see like a missing path, and stores nothing", async () => {
    vaultWith();
    const written = await v1("reader", "write", {
      title: "Recado da Ana",
      body: "A Ana mandou um recado.",
      kind: "note",
      source: "external",
    });
    expect(written.body.ok).toBe(true);
    const path = written.body.path as string;
    await flush();
    const missing = "memory/notes/nao-existe.md";
    for (const client of ["builder", "other"] as const) {
      expect(await v1(client, "feedback", { path, signal: "wrong" })).toEqual(
        await v1(client, "feedback", { path: missing, signal: "wrong" }),
      );
    }
    expect(await tool("builder", "memory_feedback", { path, signal: "wrong" })).toEqual(
      await tool("builder", "memory_feedback", { path: missing, signal: "wrong" }),
    );
    expect(await rowsOf()).toEqual([]);
    expect((await v1("reader", "feedback", { path, signal: "wrong" })).body.ok).toBe(true);
  });

  it("changes nothing in the note, its ranking or the recall", async () => {
    const backend = vaultWith();
    const first = await v1("builder", "write", {
      ...NOTE,
      title: "Pão de queijo",
      body: "Receita de pão de queijo.",
    });
    expect(first.body.ok).toBe(true);
    const path = first.body.path as string;
    await putOff();
    for (const [title, body] of [
      ["Pão de milho", "Receita de pão de milho."],
      ["Pão francês", "Receita de pão francês."],
    ]) {
      expect((await v1("builder", "write", { ...NOTE, title, body })).body.ok).toBe(true);
    }
    await flush();
    const taken = async () => ({
      search: (await v1("builder", "search", { query: "pão", k: 10 })).body.notes,
      recall: (await v1("builder", "recall", { question: "receita de pão" })).body.paths,
      files: backend.files(),
      commits: backend.commitRequests.length,
    });
    const before = await taken();
    for (const client of ["builder", "reader", "other"] as const) {
      expect((await v1(client, "feedback", { path, signal: "wrong" })).body.ok).toBe(true);
    }
    await flush();
    expect(await taken()).toEqual(before);
  });
});
