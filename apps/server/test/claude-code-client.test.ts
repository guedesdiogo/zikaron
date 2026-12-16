// The contract between the server and the Claude Code client (clients/claude-code): the client
// passes the server's block only when it has the fence's shape, so the real blocks must have it,
// and must fit Claude Code's cap at the client's largest budget. Synthetic notes only.
import {
  FAILURE_STATUSES,
  isServerBlock,
  MAX_BUDGET_TOKENS,
  MAX_CONTEXT_CHARS,
  MAX_EXCLUDE,
  QUESTION_CHARS,
  QUIET_STATUSES,
  run,
  type Store,
} from "@zikaron/claude-code";
import { beforeEach, describe, expect, it } from "vitest";
import {
  MAX_QUESTION_CHARS,
  MAX_RECALL_EXCLUDE,
  MEMORY_STATUSES,
  RECALL_LIMIT,
} from "../src/notes.ts";
import { flush, useAccess, v1, vaultStub, vaultWith } from "./access.ts";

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

  it("knows each of the server's statuses (#119)", () => {
    expect([...FAILURE_STATUSES, ...QUIET_STATUSES].sort()).toEqual([...MEMORY_STATUSES].sort());
  });

  it("turns the server's answer to a client it doesn't know into its failure line", async () => {
    vaultWith();
    const stub = vaultStub();
    const answers = {
      core: await stub.core("ninguem"),
      recall: await stub.recall("ninguem", "onde mora a Ana?"),
    };
    const env = { ZIKARON_CLIENT_ID: "id-de-teste", ZIKARON_CLIENT_SECRET: "segredo-de-teste" };
    const lines = {
      core: "Zikaron: this session has no memory (unauthorized).",
      recall: "Zikaron: no memory for this prompt (unauthorized).",
    };
    for (const event of ["core", "recall"] as const) {
      const served = (async () =>
        new Response(JSON.stringify(answers[event]), {
          headers: { "content-type": "application/json" },
        })) as typeof fetch;
      const out = await run(
        [event, "https://zikaron.example"],
        JSON.stringify({ prompt: "onde mora a Ana?" }),
        env,
        served,
      );
      expect(JSON.parse(out).systemMessage).toBe(lines[event]);
    }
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

describe("a session's recall, through the client (#124)", () => {
  const ENV = { ZIKARON_CLIENT_ID: "id-de-teste", ZIKARON_CLIENT_SECRET: "segredo-de-teste" };
  const ADDRESS = "https://zikaron.example";
  const SESSION = "sessao-sintetica";
  const PATH = "memory/notes/ana.md";
  const PROMPT = JSON.stringify({ session_id: SESSION, prompt: "onde mora a Ana?" });

  /** The client's requests, answered by the server as builder. */
  const served = (async (input: string | URL | Request, init?: RequestInit) => {
    const route = new URL(String(input)).pathname.slice("/v1/".length);
    const { status, body } = await v1("builder", route, JSON.parse(String(init?.body)));
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  /** A store in memory, as cli.ts's file would keep it. */
  function memoryStore(): Store {
    const kept = new Map<string, string[]>();
    return {
      read: async (session) => kept.get(session) ?? [],
      add: async (session, versions) => {
        kept.set(session, [...(kept.get(session) ?? []), ...versions]);
      },
      reset: async (session) => {
        kept.delete(session);
      },
    };
  }

  const recall = (store: Store) => run(["recall", ADDRESS], PROMPT, ENV, served, store);

  beforeEach(async () => {
    vaultWith({ [PATH]: "# Ana mora no Porto\n\nA Ana mudou-se para o Porto em março.\n" });
    await flush();
  });

  it("does not bring again a note the session already recalled", async () => {
    const store = memoryStore();
    expect(await recall(store)).toContain(PATH);
    expect(await recall(store)).toBe("");
  });

  it("brings a note again once it is corrected", async () => {
    const backend = vaultWith({
      [PATH]: "# Ana mora no Porto\n\nA Ana mudou-se para o Porto em março.\n",
    });
    await flush();
    const store = memoryStore();
    expect(await recall(store)).toContain(PATH);
    expect(await recall(store)).toBe("");
    backend.push({ [PATH]: "# Ana mora em Braga\n\nA Ana mudou-se para Braga.\n" });
    await flush();
    const again = await recall(store);
    expect(again).toContain(PATH);
    expect(again).toContain("Braga");
  });

  it("starts the session over after /clear", async () => {
    const store = memoryStore();
    await recall(store);
    expect(await store.read(SESSION)).toHaveLength(1);
    const start = JSON.stringify({ session_id: SESSION, source: "clear" });
    await run(["core", ADDRESS], start, ENV, served, store);
    expect(await store.read(SESSION)).toEqual([]);
    expect(await recall(store)).toContain(PATH);
  });

  it("sends no more versions than the server takes", () => {
    expect(MAX_EXCLUDE).toBe(MAX_RECALL_EXCLUDE);
  });
});
