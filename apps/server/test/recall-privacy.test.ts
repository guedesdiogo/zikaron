// The question is neither stored nor logged: a recall's question and a search's query, through the
// routes, reach no console call and no row of the vault's Durable Object, on success and on
// failure. The marker word is in no note.
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { flush, tool, useAccess, v1, vaultStub, vaultWith } from "./access.ts";

const MARKER = "zqxprivado";
const METHODS = ["log", "info", "warn", "error", "debug"] as const;

const spies = {} as Record<(typeof METHODS)[number], MockInstance>;

beforeEach(async () => {
  await useAccess();
  for (const method of METHODS) {
    spies[method] = vi.spyOn(console, method).mockImplementation(() => {});
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** A logged error is read too: its name, message and stack. */
const replacer = (_key: string, value: unknown) =>
  value instanceof Error ? { name: value.name, message: value.message, stack: value.stack } : value;

/** The recall, the search and the tool, each with the marker in its question. */
async function ask() {
  return {
    recall: await v1("builder", "recall", { question: `${MARKER} café?` }),
    search: await v1("builder", "search", { query: `${MARKER} café` }),
    tool: await tool("builder", "memory_search", { query: `${MARKER} café` }),
  };
}

/** No console call and no row of the vault's tables holds the marker. */
async function expectNoMarker() {
  for (const method of METHODS) {
    expect(JSON.stringify(spies[method].mock.calls, replacer), method).not.toContain(MARKER);
  }
  await runInDurableObject(vaultStub(), async (_vault, state) => {
    const tables = state.storage.sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .toArray()
      .map((row) => row.name)
      .filter((name) => !name.startsWith("sqlite_") && !name.startsWith("_cf_"));
    expect(tables.length).toBeGreaterThan(0);
    for (const table of tables) {
      const rows = state.storage.sql.exec(`SELECT * FROM "${table}"`).toArray();
      expect(JSON.stringify(rows), table).not.toContain(MARKER);
    }
  });
}

describe("the question is neither stored nor logged", () => {
  it("on success", async () => {
    vaultWith({ "memory/notes/cafe.md": "# Café sem açúcar\n\nO dono toma café sem açúcar.\n" });
    await flush();
    const { recall, search, tool: found } = await ask();
    expect(recall.body.paths).toEqual(["memory/notes/cafe.md"]);
    expect(search.body.ok).toBe(true);
    expect(found.isError).toBe(false);
    await expectNoMarker();
  });

  it("on failure", async () => {
    const backend = vaultWith({});
    // The first sync lists the vault first (#173).
    backend.tree = async () => {
      throw new Error("falha de teste");
    };
    const { recall, search, tool: refused } = await ask();
    expect(recall).toEqual({
      status: 200,
      body: { text: "", tokens: 0, paths: [], versions: [], omitted: 0, status: "unavailable" },
    });
    expect(search).toEqual({ status: 503, body: { ok: false, reason: "unavailable" } });
    expect(refused.text.startsWith("Refused (unavailable)")).toBe(true);
    expect(spies.error).toHaveBeenCalled();
    await expectNoMarker();
  });
});
