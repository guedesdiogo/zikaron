// The contract between the server and the Claude Code client (clients/claude-code): the client
// passes the server's block only when it has the fence's shape, so the real blocks must have it,
// and must fit Claude Code's cap at the client's largest budget. Synthetic notes only.
import {
  isServerBlock,
  MAX_BUDGET_TOKENS,
  MAX_CONTEXT_CHARS,
  QUESTION_CHARS,
} from "@zikaron/claude-code";
import { beforeEach, describe, expect, it } from "vitest";
import { MAX_QUESTION_CHARS, RECALL_LIMIT } from "../src/notes.ts";
import { flush, useAccess, v1, vaultWith } from "./access.ts";

beforeEach(async () => {
  await useAccess();
});

type Block = { text: string; tokens: number; paths: string[] };

const block = async (route: "core" | "recall", body: Record<string, unknown> = {}) => {
  const { status, body: answer } = await v1("builder", route, body);
  expect(status).toBe(200);
  return answer as Block;
};

/** A body of exactly `chars` characters, from a sentence. */
const bodyOf = (sentence: string, chars: number) =>
  sentence.repeat(Math.ceil(chars / sentence.length)).slice(0, chars);

describe("the Claude Code client's contract", () => {
  it("cuts the question where the server stops reading", () => {
    expect(QUESTION_CHARS).toBe(MAX_QUESTION_CHARS);
  });

  it("accepts the real core and recall blocks", async () => {
    vaultWith({
      "memory/notes/lembrete-fixo.md":
        "---\npinned: true\n---\n\n# Lembrete fixo\n\nSempre à vista.\n",
      "memory/notes/ana.md": "# Ana mora no Porto\n\nA Ana mudou-se para o Porto em março.\n",
    });
    await flush();
    const core = await block("core");
    const recall = await block("recall", { question: "onde mora a Ana?" });
    expect(core.paths).toContain("memory/notes/lembrete-fixo.md");
    expect(recall.paths).toContain("memory/notes/ana.md");
    expect(isServerBlock(core.text)).toBe(true);
    expect(isServerBlock(recall.text)).toBe(true);
  });

  it("accepts a core with the server's line (#115)", async () => {
    vaultWith({
      "memory/notes/lembrete-fixo.md":
        "---\npinned: true\n---\n\n# Lembrete fixo\n\nSempre à vista.\n",
      "memory/notes/pendente.md":
        "---\norigin:\n  client: other\n  channel: tool\n  source: agent\n  review: pending\n---\n\n# Pendente\n\nEspera o sim.\n",
    });
    await flush();
    const withNotes = await block("core");
    expect(withNotes.paths).toContain("memory/notes/lembrete-fixo.md");
    expect(withNotes.text.split("\n")[1]).toMatch(/^zikaron: 1 note you can see waits/);
    expect(isServerBlock(withNotes.text)).toBe(true);
  });

  it("accepts a core with only the server's line (#115)", async () => {
    vaultWith({
      "memory/notes/pendente.md":
        "---\norigin:\n  client: other\n  channel: tool\n  source: agent\n  review: pending\n---\n\n# Pendente\n\nEspera o sim.\n",
    });
    await flush();
    const lineOnly = await block("core");
    expect(lineOnly.paths).toEqual([]);
    expect(lineOnly.text.split("\n")).toHaveLength(3);
    expect(isServerBlock(lineOnly.text)).toBe(true);
  });

  it("fits Claude Code's cap at the client's largest budget", async () => {
    const files: Record<string, string> = {};
    const notes = RECALL_LIMIT + 2;
    for (let n = 1; n <= notes; n += 1) {
      const answer = bodyOf("A jabuticaba da fazenda amadurece em outubro. ", 2_000);
      files[`memory/notes/jabuticaba-${n}.md`] = `# Jabuticaba da fazenda ${n}\n\n${answer}\n`;
      // The core takes notes whole: 2,000 characters would fit only 3 notes, under 7,000.
      const pinned = bodyOf("O portão da garagem fecha às dez da noite. ", 700);
      files[`memory/notes/portao-${n}.md`] =
        `---\npinned: true\n---\n\n# Portão da garagem ${n}\n\n${pinned}\n`;
    }
    vaultWith(files);
    await flush();
    const budget = { budgetTokens: MAX_BUDGET_TOKENS };
    const recall = await block("recall", { question: "quando amadurece a jabuticaba?", ...budget });
    const core = await block("core", budget);
    expect(recall.paths).toHaveLength(RECALL_LIMIT);
    expect(core.paths.length).toBeLessThan(notes);
    for (const { text } of [recall, core]) {
      expect(text.length).toBeLessThanOrEqual(MAX_CONTEXT_CHARS);
      expect(text.length).toBeGreaterThan(7_000);
      expect(isServerBlock(text)).toBe(true);
    }
  });

  it("brings an agent's pending note in the recall, with pending in its origin line", async () => {
    const path = "memory/notes/reunioes-curtas.md";
    const title = "A equipe de teste prefere reuniões curtas às terças";
    vaultWith({
      [path]: `---\norigin:\n  client: builder\n  channel: tool\n  source: agent\n  review: pending\n---\n\n# ${title}\n\nCombinado numa reunião sintética.\n`,
    });
    await flush();
    const recall = await block("recall", { question: title });
    expect(isServerBlock(recall.text)).toBe(true);
    expect(recall.paths).toContain(path);
    const id = /^<memory-([0-9a-f]{16})/.exec(recall.text)?.[1];
    const lines = recall.text.split("\n");
    const heading = lines.findIndex((line) => line.startsWith(`## ${title} (${path}) [${id}]`));
    expect(heading).toBeGreaterThan(0);
    expect(lines[heading + 1]).toBe(`origin: builder, conclusion, pending [${id}]`);
  });
});
