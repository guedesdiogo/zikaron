// The recall counts (#172): a recall that packed a note counts it, with the time, so the daily
// report's cold notes use Kelpie's formula. Only paths, counts and times, never who or what.
import { runInDurableObject } from "cloudflare:test";
import { gitBlobShaSync } from "@zikaron/memory";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flush, send, useAccess, v1, vaultStub, vaultWith } from "./access.ts";

const CAFE = "memory/notes/cafe.md";
const CAFE_TEXT = "# Reunião de café\n\nA reunião de café é às terças.\n";
const QUESTION = "Quando é a reunião de café?";

beforeEach(async () => {
  await useAccess();
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** The vault's recall counts, by path. */
const counts = () =>
  runInDurableObject(vaultStub(), (_instance, state) =>
    state.storage.sql.exec("SELECT path, count, last_at FROM recalls ORDER BY path").toArray(),
  );

describe("the recall counts (#172)", () => {
  it("a recall counts the notes it packed", async () => {
    vaultWith({ [CAFE]: CAFE_TEXT });
    const before = Date.now();
    for (let turn = 0; turn < 2; turn += 1) {
      const recall = await v1("builder", "recall", { question: QUESTION });
      expect(recall.body.status).toBe("ok");
      expect(recall.body.paths).toEqual([CAFE]);
    }
    const rows = (await counts()) as { path: string; count: number; last_at: number }[];
    expect(rows).toEqual([{ path: CAFE, count: 2, last_at: expect.any(Number) }]);
    expect(rows[0]?.last_at).toBeGreaterThanOrEqual(before);
    expect(rows[0]?.last_at).toBeLessThanOrEqual(Date.now());
    // Only the path, the number and the last time: never who recalled, or what was asked.
    const columns = await runInDurableObject(vaultStub(), (_instance, state) =>
      state.storage.sql
        .exec("SELECT name FROM pragma_table_info('recalls') ORDER BY cid")
        .toArray()
        .map((row) => row.name),
    );
    expect(columns).toEqual(["path", "count", "last_at"]);
  });

  describe("what a recall doesn't count", () => {
    it("an empty question", async () => {
      vaultWith({ [CAFE]: CAFE_TEXT });
      expect((await v1("builder", "recall", { question: "" })).body.status).toBe(
        "nothing_to_search",
      );
      expect(await counts()).toEqual([]);
    });

    it("a question with no match", async () => {
      vaultWith({ [CAFE]: CAFE_TEXT });
      const recall = await v1("builder", "recall", { question: "Qual é a cor do carro?" });
      expect(recall.body.paths).toEqual([]);
      expect(await counts()).toEqual([]);
    });

    it("a client with no Access identity", async () => {
      vaultWith({ [CAFE]: CAFE_TEXT });
      const response = await send(null, "/v1/recall", {
        body: JSON.stringify({ question: QUESTION }),
      });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "unauthorized" });
      expect(await counts()).toEqual([]);
    });

    it("a note the reader can't see", async () => {
      vaultWith();
      const written = await v1("reader", "write", {
        source: "external",
        title: "Horário da academia",
        body: "A academia abre às seis.",
        kind: "note",
      });
      expect(written.body.ok).toBe(true);
      await flush();
      const asked = { question: "Que horas abre a academia?" };
      expect((await v1("builder", "recall", asked)).body.paths).toEqual([]);
      expect(await counts()).toEqual([]);
      // The same question does pack it for the client that sees it.
      expect((await v1("reader", "recall", asked)).body.paths).toEqual([written.body.path]);
      expect(await counts()).toEqual([
        { path: written.body.path, count: 1, last_at: expect.any(Number) },
      ]);
    });

    it("a note the client excluded", async () => {
      vaultWith({ [CAFE]: CAFE_TEXT });
      // `exclude` holds the versions a session was given (#124).
      const recall = await v1("builder", "recall", {
        question: QUESTION,
        exclude: [gitBlobShaSync(CAFE_TEXT).slice(0, 12)],
      });
      expect(recall.body.status).toBe("ok");
      expect(recall.body.paths).toEqual([]);
      expect(await counts()).toEqual([]);
    });

    it("a count that fails, and the recall still answers", async () => {
      vaultWith({ [CAFE]: CAFE_TEXT });
      await runInDurableObject(vaultStub(), (_instance, state) => {
        state.storage.sql.exec("DROP TABLE recalls");
      });
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      const recall = await v1("builder", "recall", { question: QUESTION });
      expect(recall.body.status).toBe("ok");
      expect(recall.body.paths).toEqual([CAFE]);
      expect(errors.mock.calls).toContainEqual([
        "Vault: counting a recall failed",
        expect.stringMatching(/^\w+$/),
      ]);
      expect(JSON.stringify(errors.mock.calls)).not.toContain("café");
    });
  });
});
