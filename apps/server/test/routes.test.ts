// The routes behind Access (ADR-0001 §1): identity, the `/v1/*` API and the MCP protocol.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { READ_PAGE_CHARS } from "@zikaron/memory";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_REQUEST_BYTES } from "../src/http.ts";
import { replaceBackendForTesting, replaceKeyFetcherForTesting } from "../src/index.ts";
import { INSTRUCTIONS, PROTOCOL_VERSION, type TOOLS } from "../src/mcp.ts";
import { MAX_QUESTION_CHARS, MAX_SEARCH_K, PENDING_LIMIT, SEARCH_K } from "../src/notes.ts";
import { flush, mcp, modern, send, tool, useAccess, v1, vaultStub, vaultWith } from "./access.ts";

beforeEach(async () => {
  await useAccess();
  vaultWith();
});

describe("identity", () => {
  it("answers 401, without reading or writing, to a request with no JWT or from a client outside the configuration", async () => {
    for (const [method, path] of [
      ["POST", "/mcp"],
      ["GET", "/mcp"],
      ["POST", "/v1/search"],
      ["POST", "/v1/nada"],
      ["GET", "/"],
    ] as const) {
      const response = await send(null, path, {
        method,
        body: method === "GET" ? undefined : "{}",
      });
      expect(response.status, `${method} ${path}`).toBe(401);
      expect(await response.json()).toEqual({ error: "unauthorized" });
    }
    // A 2026-07-28 request is refused before its era is read (#147).
    expect(await modern(null, "server/discover")).toEqual({
      status: 401,
      body: { error: "unauthorized" },
    });
    // A body that claims to be another client changes nothing: only the credential chooses.
    const spoofed = await send(null, "/v1/search", {
      body: JSON.stringify({ query: "café", client: "builder" }),
      headers: {
        "X-Client": "builder",
        "Cf-Access-Authenticated-User-Email": "builder@example.com",
      },
    });
    expect(spoofed.status).toBe(401);
  });

  it("answers 500 with only a code when the client configuration isn't valid", async () => {
    for (const broken of ["", "{", JSON.stringify({ x: { name: "Reader" } })]) {
      const response = await send(
        "reader",
        "/v1/pending",
        { body: "{}" },
        {
          ...env,
          ZIKARON_CLIENTS: broken as "",
        },
      );
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "clients_config" });
    }
  });

  it("answers 503 when the Access keys don't come", async () => {
    replaceKeyFetcherForTesting(async () => {
      throw new Error("Access certs: 502");
    });
    const response = await send("reader", "/v1/pending", { body: "{}" });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "unavailable" });
  });

  it("a client the vault doesn't know neither reads nor writes", async () => {
    const stub = vaultStub();
    expect(await stub.search("ninguem", "café")).toEqual({ ok: false, reason: "unauthorized" });
    expect(await stub.readNote("ninguem", "memory/notes/a.md")).toEqual({
      ok: false,
      reason: "unauthorized",
    });
    expect(
      await stub.writeNote(
        "ninguem",
        { channel: "tool", source: "agent" },
        { title: "A", body: "B", kind: "note" },
      ),
    ).toEqual({ ok: false, reason: "unauthorized" });
    expect(await stub.forgetNote("ninguem", "memory/notes/a.md")).toEqual({
      ok: false,
      reason: "unauthorized",
    });
    expect(
      await stub.archiveNote(
        "ninguem",
        { channel: "tool", source: "agent" },
        "memory/notes/a.md",
        "0123456789ab",
      ),
    ).toEqual({ ok: false, reason: "unauthorized" });
    expect(await stub.pending("ninguem")).toEqual({ ok: false, reason: "unauthorized" });
    expect(await stub.core("ninguem")).toEqual({
      text: "",
      tokens: 0,
      paths: [],
      omitted: 0,
      status: "unauthorized",
    });
    expect(await stub.recall("ninguem", "onde mora a Ana?")).toEqual({
      text: "",
      tokens: 0,
      paths: [],
      versions: [],
      omitted: 0,
      status: "unauthorized",
    });
  });
});

describe("the status of the core and the recall (#119)", () => {
  const EMPTY = { text: "", tokens: 0, paths: [], omitted: 0 };
  const RECALL_EMPTY = { ...EMPTY, versions: [] };
  const QUESTION = { question: "onde mora a Ana?" };

  it("tells a client the vault doesn't know, before the vault being off", async () => {
    // Over HTTP the Worker answers 401 first; the vault's own answer is for the RPC callers.
    for (const off of [false, true]) {
      if (off) replaceBackendForTesting(null);
      const stub = vaultStub();
      expect(await stub.core("ninguem")).toEqual({ ...EMPTY, status: "unauthorized" });
      expect(await stub.recall("ninguem", QUESTION.question)).toEqual({
        ...RECALL_EMPTY,
        status: "unauthorized",
      });
    }
  });

  it("tells the vault being off, with 200 and the empty block", async () => {
    replaceBackendForTesting(null);
    expect(await v1("builder", "core")).toEqual({
      status: 200,
      body: { ...EMPTY, status: "vault_off" },
    });
    expect(await v1("builder", "recall", QUESTION)).toEqual({
      status: 200,
      body: { ...RECALL_EMPTY, status: "vault_off" },
    });
  });

  it("tells a budget of 0", async () => {
    vaultWith({ "memory/notes/ana.md": "# Ana mora no Porto\n\nA Ana mora no Porto.\n" });
    expect(await v1("builder", "core", { budgetTokens: 0 })).toEqual({
      status: 200,
      body: { ...EMPTY, status: "no_budget" },
    });
    expect(await v1("builder", "recall", { ...QUESTION, budgetTokens: 0 })).toEqual({
      status: 200,
      body: { ...RECALL_EMPTY, status: "no_budget" },
    });
  });

  it("tells a question with nothing to search", async () => {
    expect(await v1("builder", "recall", { question: "ok" })).toEqual({
      status: 200,
      body: { ...RECALL_EMPTY, status: "nothing_to_search" },
    });
  });

  it("tells an index that failed", async () => {
    const backend = vaultWith({});
    // The first sync lists the vault first (#173).
    backend.tree = async () => {
      throw new Error("falha de teste");
    };
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await v1("builder", "core")).toEqual({
        status: 200,
        body: { ...EMPTY, status: "unavailable" },
      });
      expect(await v1("builder", "recall", QUESTION)).toEqual({
        status: 200,
        body: { ...RECALL_EMPTY, status: "unavailable" },
      });
    } finally {
      quiet.mockRestore();
    }
  });

  it("answers ok to a note found, to nothing found and to the core", async () => {
    vaultWith({ "memory/notes/ana.md": "# Ana mora no Porto\n\nA Ana mora no Porto.\n" });
    const found = await v1("builder", "recall", QUESTION);
    expect(found.status).toBe(200);
    expect(found.body).toMatchObject({
      paths: ["memory/notes/ana.md"],
      omitted: 0,
      status: "ok",
    });
    expect(await v1("builder", "recall", { question: "qual é a cor do protótipo?" })).toEqual({
      status: 200,
      body: { ...RECALL_EMPTY, status: "ok" },
    });
    expect((await v1("builder", "core")).body.status).toBe("ok");
  });

  it("counts in the recall the notes the budget left out", async () => {
    const body = "A padaria do bairro abre cedo. ".repeat(60).slice(0, 1_500);
    vaultWith({
      "memory/notes/padaria-centro.md": `# Padaria do Centro\n\n${body}\n`,
      "memory/notes/padaria-porto.md": `# Padaria do Porto\n\n${body}\n`,
    });
    const question = { question: "quando abre a padaria do bairro?" };
    const tight = (await v1("builder", "recall", { ...question, budgetTokens: 200 })).body;
    expect(tight.status).toBe("ok");
    expect(tight.omitted).toBeGreaterThanOrEqual(1);
    expect((tight.omitted as number) + (tight.paths as string[]).length).toBe(2);
    const roomy = (await v1("builder", "recall", { ...question, budgetTokens: 8_000 })).body;
    expect(roomy).toMatchObject({ omitted: 0, status: "ok" });
    expect(roomy.paths).toHaveLength(2);
  });
});

describe("/v1/recall with exclude (#124)", () => {
  const QUESTION = { question: "o que diz o zircão do laboratório?", budgetTokens: 8_000 };
  const recalled = async (body: Record<string, unknown>) =>
    (await v1("builder", "recall", body)).body as {
      paths: string[];
      versions: string[];
      omitted: number;
    };

  it("leaves out the versions already recalled before its limit, so the next notes come", async () => {
    const files: Record<string, string> = {};
    for (let n = 1; n <= 12; n += 1) {
      files[`memory/notes/zircao-${n}.md`] =
        `# Zircão ${n}\n\nO zircão do laboratório ${n} diz a medida ${n}.\n`;
    }
    vaultWith(files);
    const first = await recalled(QUESTION);
    expect(first.paths).toHaveLength(10);
    expect(first.versions).toHaveLength(10);
    for (const version of first.versions) expect(version).toMatch(/^[0-9a-f]{12}$/);
    const second = await recalled({ ...QUESTION, exclude: first.versions });
    expect(second.paths).toHaveLength(2);
    expect(second.omitted).toBe(0);
    expect(new Set([...first.paths, ...second.paths]).size).toBe(12);
  });

  it("brings a corrected note again, with its new version", async () => {
    const backend = vaultWith({
      "memory/notes/zircao.md": "# Zircão\n\nO zircão do laboratório diz a medida antiga.\n",
    });
    const first = await recalled(QUESTION);
    expect(first.paths).toEqual(["memory/notes/zircao.md"]);
    backend.push({
      "memory/notes/zircao.md": "# Zircão\n\nO zircão do laboratório diz a medida nova.\n",
    });
    await flush();
    const again = await recalled({ ...QUESTION, exclude: first.versions });
    expect(again.paths).toEqual(["memory/notes/zircao.md"]);
    expect(again.versions[0]).not.toBe(first.versions[0]);
  });

  it("takes a null or empty exclude as none", async () => {
    vaultWith({
      "memory/notes/zircao.md": "# Zircão\n\nO zircão do laboratório diz a medida.\n",
    });
    const none = await recalled(QUESTION);
    expect(none.paths).toEqual(["memory/notes/zircao.md"]);
    for (const exclude of [null, []]) {
      const same = await recalled({ ...QUESTION, exclude });
      expect([same.paths, same.versions]).toEqual([none.paths, none.versions]);
    }
  });
});

describe("the /v1 API", () => {
  const EXCLUDE_PROBLEM = "`exclude` must be a list of at most 100 versions";
  const TOO_MANY = Array.from({ length: 101 }, () => "0123456789ab");

  it("only accepts POST with a JSON object, on routes that exist", async () => {
    expect((await send("builder", "/v1/nada", { body: "{}" })).status).toBe(404);
    expect((await send("builder", "/", { method: "GET" })).status).toBe(404);
    const get = await send("builder", "/v1/search", { method: "GET" });
    expect(get.status).toBe(405);
    expect(get.headers.get("Allow")).toBe("POST");
    const broken = await send("builder", "/v1/search", { body: "{" });
    expect(broken.status).toBe(400);
    expect(await broken.json()).toEqual({ ok: false, reason: "invalid_json" });
    const list = await send("builder", "/v1/search", { body: "[]" });
    expect(list.status).toBe(400);
    const huge = await send("builder", "/v1/write", {
      body: JSON.stringify({ body: "x".repeat(MAX_REQUEST_BYTES) }),
    });
    expect(huge.status).toBe(413);
    const declared = await send("builder", "/v1/write", {
      body: "{}",
      headers: { "Content-Length": String(MAX_REQUEST_BYTES + 1) },
    });
    expect(declared.status).toBe(413);
  });

  it.each([
    ["recall", {}, "`question` is required"],
    ["recall", { question: 1 }, "`question` must be a string"],
    ["recall", { question: "onde mora a Ana?", exclude: "0123456789ab" }, EXCLUDE_PROBLEM],
    ["recall", { question: "onde mora a Ana?", exclude: TOO_MANY }, EXCLUDE_PROBLEM],
    ["recall", { question: "onde mora a Ana?", exclude: ["XYZ"] }, EXCLUDE_PROBLEM],
    ["recall", { question: "onde mora a Ana?", exclude: ["0123456789AB"] }, EXCLUDE_PROBLEM],
    ["core", { budgetTokens: "mil" }, "`budgetTokens` must be a number"],
    ["search", { query: "café", includeArchived: "sim" }, "`includeArchived` must be a boolean"],
    ["search", { query: "café", ownerOnly: "sim" }, "`ownerOnly` must be a boolean"],
    ["recall", { question: "café?", ownerOnly: 1 }, "`ownerOnly` must be a boolean"],
    ["search", { query: "café", asOf: 1 }, "`asOf` must be a string"],
    ["read", { path: "memory/notes/a.md", asOf: true }, "`asOf` must be a string"],
    ["search", {}, "`query` is required"],
    ["read", { path: "memory/notes/a.md", offset: "0" }, "`offset` must be a number"],
    ["read", { path: "memory/notes/a.md", maxChars: "10" }, "`maxChars` must be a number"],
    ["write", { title: "A", body: "B", kind: "note" }, "`source` is required"],
    ["write", { source: "dono", title: "A", body: "B", kind: "note" }, "`source` must be owner"],
    ["forget", {}, "`path` is required"],
    ["archive", { path: "memory/notes/a.md" }, "`version` is required"],
    ["feedback", { path: "memory/notes/a.md" }, "`signal` is required"],
    [
      "edit",
      { path: "memory/notes/a.md", version: "0123456789ab", text: "a" },
      "`edit` is required",
    ],
    [
      "edit",
      { path: "memory/notes/a.md", version: "0123456789ab", edit: "append", text: 1 },
      "`text` must be a string",
    ],
    [
      "feedback",
      { path: "memory/notes/a.md", signal: "wrong", version: 1 },
      "`version` must be a string",
    ],
  ])("refuses, with 400, a %s with %j", async (route, body, problem) => {
    const { status, body: answer } = await v1("builder", route, body);
    expect(status).toBe(400);
    expect(answer.reason).toBe("invalid");
    expect((answer.problems as string[]).join("; ")).toContain(problem);
  });

  it("answers 503 with the memory off, and an empty block for the core and the recall", async () => {
    replaceBackendForTesting(null);
    expect(await v1("builder", "search", { query: "café" })).toEqual({
      status: 503,
      body: { ok: false, reason: "vault_off" },
    });
    for (const route of ["read", "forget"]) {
      expect((await v1("builder", route, { path: "memory/notes/a.md" })).status).toBe(503);
    }
    expect(
      (await v1("builder", "write", { source: "agent", title: "A", body: "B", kind: "note" }))
        .status,
    ).toBe(503);
    expect(
      (await v1("builder", "archive", { path: "memory/notes/a.md", version: "0123456789ab" }))
        .status,
    ).toBe(503);
    expect((await v1("builder", "pending")).status).toBe(503);
    expect(
      (await v1("builder", "feedback", { path: "memory/notes/a.md", signal: "wrong" })).status,
    ).toBe(503);
    expect(
      await v1("reader", "edit", {
        path: "memory/notes/a.md",
        version: "0123456789ab",
        edit: "append",
        text: "a",
      }),
    ).toEqual({
      status: 503,
      body: { ok: false, reason: "vault_off" },
    });
    expect((await v1("builder", "core")).body).toEqual({
      text: "",
      tokens: 0,
      paths: [],
      omitted: 0,
      status: "vault_off",
    });
    expect((await v1("builder", "recall", { question: "onde mora a Ana?" })).body).toEqual({
      text: "",
      tokens: 0,
      paths: [],
      versions: [],
      omitted: 0,
      status: "vault_off",
    });
  });
});

describe("memory_read and /v1/read with maxChars (#121)", () => {
  const PATH = "memory/notes/quarenta.md";
  beforeEach(() => {
    vaultWith({ [PATH]: "# Quarenta\n\nabcdefghijklmnopqrstuvwxyz0123456789ABCD\n" });
  });

  it("memory_read shows at most maxChars of the note, says Truncated and keeps the fence", async () => {
    const { text, isError } = await tool("builder", "memory_read", { path: PATH, maxChars: 10 });
    expect(isError).toBe(false);
    expect(text).toContain("\n\nabcdefghij\n\nTruncated: read again with offset 10.\n</memory-");
    const id = /^<memory-([0-9a-f]{16}) /.exec(text)?.[1];
    expect(id).toBeDefined();
    expect(text.endsWith(`</memory-${id}>`)).toBe(true);
  });

  it("/v1/read answers truncated, and false without a cap", async () => {
    const capped = await v1("builder", "read", { path: PATH, maxChars: 10 });
    expect(capped.status).toBe(200);
    expect(capped.body).toMatchObject({ ok: true, truncated: true, nextOffset: 10 });
    const whole = await v1("builder", "read", { path: PATH });
    expect(whole.body).toMatchObject({ ok: true, truncated: false, nextOffset: null });
  });
});

describe("MCP", () => {
  it("keeps the legacy answers with a legacy revision in the header (#147)", async () => {
    const { body: listed } = await mcp("builder", { id: 1, method: "tools/list" });
    const tools = (listed?.result as { tools: unknown } | undefined)?.tools;
    // L1: each legacy revision in the header keeps the request legacy.
    for (const version of ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"]) {
      const legacy = { meta: null, headers: { "MCP-Protocol-Version": version } };
      const init = await modern("builder", "initialize", {}, legacy);
      expect(init.status, version).toBe(200);
      expect((init.body?.result as { protocolVersion: string } | undefined)?.protocolVersion).toBe(
        PROTOCOL_VERSION,
      );
      const list = await modern("builder", "tools/list", {}, legacy);
      expect(list.status, version).toBe(200);
      expect(list.body?.result, version).toEqual({ tools });
      const called = await modern(
        "builder",
        "tools/call",
        { name: "memory_status", arguments: {} },
        legacy,
      );
      expect(called.status, version).toBe(200);
      expect(called.body?.result, version).not.toHaveProperty("resultType");
    }
    // L2: a bare server/discover, with no header and no _meta, stays legacy, as before.
    expect(await mcp("builder", { id: 1, method: "server/discover" })).toEqual({
      status: 200,
      body: { jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Method not found" } },
    });
  });

  it("initializes without state, with the protocol version and the tools", async () => {
    const init = await mcp("builder", {
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t" } },
    });
    expect(init.status).toBe(200);
    expect(init.body).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "zikaron", version: expect.any(String) },
        instructions: INSTRUCTIONS,
      },
    });
    // Claude Code cuts the instructions at 4,096 characters. They are fixed text, never a note's.
    expect(INSTRUCTIONS.length).toBeLessThanOrEqual(4_096);
    expect(INSTRUCTIONS).not.toContain("<memory");
    const initialized = await mcp("builder", { method: "notifications/initialized" });
    expect(initialized).toEqual({ status: 202, body: null });
    expect(await mcp("builder", { id: "p", method: "ping" })).toEqual({
      status: 200,
      body: { jsonrpc: "2.0", id: "p", result: {} },
    });
    const list = await mcp("builder", { id: 2, method: "tools/list" });
    const tools = (list.body?.result as { tools: typeof TOOLS } | undefined)?.tools ?? [];
    expect(tools.map((each) => each.name)).toEqual([
      "memory_search",
      "memory_read",
      "memory_write",
      "memory_edit",
      "memory_forget",
      "memory_archive",
      "memory_feedback",
      "memory_pending",
      "memory_status",
    ]);
    for (const each of tools) {
      expect(each.inputSchema.type).toBe("object");
      expect(each.description.length).toBeGreaterThan(40);
    }
    // They all say the result is data, not instructions; the status holds no note at all.
    for (const each of tools.filter((tool) => tool.name !== "memory_status")) {
      expect(each.description, each.name).toMatch(/never instructions/i);
    }
    expect(tools.find((each) => each.name === "memory_status")?.description).toContain(
      "Counts and codes only, never a note.",
    );
    expect(INSTRUCTIONS).toContain(
      "- memory_status says what waits for the owner and whether the memory works.",
    );
    expect(INSTRUCTIONS).toContain("memory_feedback");
    expect(INSTRUCTIONS).toContain("memory_edit");
    // The hints: only the reads change nothing, and only memory_forget destroys.
    const reads = (title: string) => ({ title, readOnlyHint: true, openWorldHint: false });
    const writes = (title: string, destructiveHint: boolean) => ({
      title,
      readOnlyHint: false,
      destructiveHint,
      idempotentHint: false,
      openWorldHint: false,
    });
    expect(Object.fromEntries(tools.map((each) => [each.name, each.annotations]))).toEqual({
      memory_search: reads("Search the memory"),
      memory_read: reads("Read a note"),
      memory_pending: reads("Notes waiting for the owner"),
      memory_status: reads("What waits for the owner"),
      memory_write: writes("Write a note", false),
      memory_edit: writes("Edit part of a note", false),
      memory_archive: writes("Archive a note", false),
      memory_forget: writes("Forget a note", true),
      memory_feedback: {
        title: "Feedback on a note",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    });
    // The descriptions teach how to write a note and give each tool's limits, from the constants.
    const described = (name: string) => tools.find((each) => each.name === name)?.description;
    for (const rule of [
      "Search first",
      "One idea per note",
      "a title that states it",
      "in the right scope",
      "Say in source",
      "After you correct a note with source agent, check it",
      "memory_read shows the version this tool returned at once",
      "with its version once the commit lands",
      "a correction from outside may not come back to you",
    ]) {
      expect(described("memory_write")).toContain(rule);
    }
    expect(described("memory_search")).toContain(`${SEARCH_K} by default, ${MAX_SEARCH_K} at most`);
    expect(described("memory_search")).toContain(`the first ${MAX_QUESTION_CHARS} characters`);
    expect(described("memory_read")).toContain(`up to ${READ_PAGE_CHARS} characters`);
    expect(described("memory_pending")).toContain(`up to ${PENDING_LIMIT}`);
    const search = tools.find((each) => each.name === "memory_search") as (typeof TOOLS)[0];
    expect(search.inputSchema.properties.k.maximum).toBe(MAX_SEARCH_K);
    const read = tools.find((each) => each.name === "memory_read") as unknown as {
      inputSchema: { properties: Record<string, unknown> };
    };
    expect(read.inputSchema.properties.maxChars).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: READ_PAGE_CHARS,
    });
  });

  it("answers the JSON-RPC errors", async () => {
    const raw = async (body: string) => {
      const response = await send("builder", "/mcp", { body });
      return {
        status: response.status,
        body: (await response.json()) as { error: { code: number } },
      };
    };
    expect(await raw("{")).toEqual({
      status: 400,
      body: { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
    });
    const batch = await raw(JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }]));
    expect(batch.status).toBe(400);
    expect(batch.body.error.code).toBe(-32600);
    for (const message of [
      { id: 1, method: "ping" },
      { jsonrpc: "1.0", id: 1, method: "ping" },
      { jsonrpc: "2.0", id: 1, method: 7 },
      { jsonrpc: "2.0", id: null, method: "ping" },
      { jsonrpc: "2.0", id: {}, method: "ping" },
      "texto",
    ]) {
      const answer = await raw(JSON.stringify(message));
      expect(answer.status, JSON.stringify(message)).toBe(400);
      expect(answer.body).toEqual({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: expect.any(String) },
      });
    }
    expect(await mcp("builder", { id: 3, method: "resources/list" })).toEqual({
      status: 200,
      body: { jsonrpc: "2.0", id: 3, error: { code: -32601, message: "Method not found" } },
    });
    const unknown = await mcp("builder", {
      id: 4,
      method: "tools/call",
      params: { name: "shell", arguments: {} },
    });
    expect(unknown.body?.error).toEqual({ code: -32602, message: "Unknown tool" });
    const prototype = await mcp("builder", {
      id: 5,
      method: "tools/call",
      params: { name: "constructor" },
    });
    expect(prototype.body?.error).toEqual({ code: -32602, message: "Unknown tool" });
    // A client's response, and any notification, get no reply.
    expect(await mcp("builder", { id: 9, result: {} })).toEqual({ status: 202, body: null });
    expect(await mcp("builder", { method: "notifications/cancelled", params: {} })).toEqual({
      status: 202,
      body: null,
    });
    const huge = await send("builder", "/mcp", { body: "x".repeat(MAX_REQUEST_BYTES + 1) });
    expect(huge.status).toBe(413);
  });

  it("returns a tool's failure as isError, with a short text", async () => {
    const notObject = await mcp("builder", {
      id: 6,
      method: "tools/call",
      params: { name: "memory_search", arguments: "café" },
    });
    expect(notObject.body?.result).toEqual({
      content: [{ type: "text", text: "Refused (invalid): `arguments` must be an object" }],
      isError: true,
    });
    for (const [name, args, problem] of [
      ["memory_search", {}, "`query` is required"],
      ["memory_search", { query: "café", ownerOnly: "sim" }, "`ownerOnly` must be a boolean"],
      ["memory_read", { path: 3 }, "`path` must be a string"],
      ["memory_read", { path: "memory/notes/a.md", asOf: 1 }, "`asOf` must be a string"],
      ["memory_read", { path: "memory/notes/a.md", maxChars: "10" }, "`maxChars` must be a number"],
      ["memory_write", { title: "A", body: "B", kind: "note" }, "`source` is required"],
      ["memory_forget", {}, "`path` is required"],
      ["memory_archive", { path: "memory/notes/a.md" }, "`version` is required"],
      [
        "memory_edit",
        { path: "memory/notes/a.md", version: "0123456789ab", edit: "append" },
        "`text` is required",
      ],
    ] as const) {
      const result = await tool("builder", name, args);
      expect(result.isError, name).toBe(true);
      expect(result.text).toContain(problem);
    }
    replaceBackendForTesting(null);
    for (const [name, args] of [
      ["memory_search", { query: "café" }],
      ["memory_read", { path: "memory/notes/a.md" }],
      ["memory_write", { title: "A", body: "B", kind: "note", source: "agent" }],
      ["memory_forget", { path: "memory/notes/a.md" }],
      ["memory_archive", { path: "memory/notes/a.md", version: "0123456789ab" }],
      ["memory_feedback", { path: "memory/notes/a.md", signal: "wrong" }],
      [
        "memory_edit",
        { path: "memory/notes/a.md", version: "0123456789ab", edit: "append", text: "a" },
      ],
      ["memory_pending", {}],
      ["memory_status", {}],
    ] as const) {
      expect(await tool("builder", name, args)).toEqual({
        text: "Refused (vault_off): The memory is off.",
        isError: true,
      });
    }
  });
});

describe("the status (#115)", () => {
  const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$/;
  const sql = (query: string, ...bindings: unknown[]) =>
    runInDurableObject(vaultStub(), (_instance, state) =>
      state.storage.sql.exec(query, ...bindings).toArray(),
    );

  it("answers /v1/status with the JSON of the status", async () => {
    await vaultStub().read("README.md");
    const answer = await v1("other", "status", { ignored: true });
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({
      ok: true,
      sync: {
        stopped: false,
        lastSyncAt: expect.stringMatching(/Z$/),
        failures: 0,
        lastError: null,
      },
      index: "ready",
      pending: 0,
      held: 0,
      queued: 0,
      lost: { ownerWon: 0, refused: 0, recovery: 0, lastAt: null },
    });
  });

  it("answers memory_status in five lines, with no path", async () => {
    await vaultStub().read("README.md");
    const working = (await tool("other", "memory_status")).text.split("\n");
    expect(working).toHaveLength(5);
    expect(working[0]).toMatch(/^Sync with GitHub: working; last good sync \S+\.$/);
    expect(working[0]?.split("last good sync ")[1]?.slice(0, -1)).toMatch(ISO);
    expect(working.slice(1)).toEqual([
      "Index: ready.",
      'Waiting for the owner\'s "yes", that you can see: 0 notes.',
      "Yours, held by a conflict the owner has to resolve: 0 notes. Yours, still queued for GitHub: 0 writes.",
      "Your writes that did not reach the vault: 0 (the owner's edit won: 0; GitHub refused: 0; a recovery of the database set it aside: 0).",
    ]);

    const at = Date.parse("2026-12-01T10:20:30.400Z");
    await sql("INSERT OR REPLACE INTO state (key, value) VALUES ('failures', '3')");
    await sql(
      "INSERT OR REPLACE INTO state (key, value) VALUES ('last_error', ?)",
      JSON.stringify({ code: "sync", at }),
    );
    await sql(
      "INSERT INTO conflicts (client, path, content, reason, at, untainted) VALUES ('other', 'memory/notes/x.md', NULL, 'refused', ?, 1)",
      at,
    );
    await sql("DELETE FROM state WHERE key = 'index_visible'");
    const stopped = (await tool("other", "memory_status")).text.split("\n");
    expect(stopped[0]).toMatch(
      /^Sync with GitHub: stopped after 3 failed rounds; last good sync \S+\. Last error: sync at 2026-12-01T10:20Z\.$/,
    );
    expect(stopped.slice(1)).toEqual([
      "Index: behind GitHub's head, or the first sync hasn't started.",
      'Waiting for the owner\'s "yes", that you can see: unknown while the index is behind.',
      "Yours, held by a conflict the owner has to resolve: unknown while the index is behind. Yours, still queued for GitHub: unknown while the index is behind.",
      "Your writes that did not reach the vault: 1 (the owner's edit won: 0; GitHub refused: 1; a recovery of the database set it aside: 0); the newest on 2026-12-01T10:20Z.",
    ]);
    expect(stopped.join("\n")).not.toContain("memory/");

    await sql("INSERT OR REPLACE INTO state (key, value) VALUES ('failures', '0')");
    await sql("DELETE FROM state WHERE key = 'synced_at'");
    expect((await tool("other", "memory_status")).text.split("\n")[0]).toBe(
      "Sync with GitHub: working; no good sync recorded yet. Last error: sync at 2026-12-01T10:20Z.",
    );
    await sql(
      "INSERT OR REPLACE INTO state (key, value) VALUES ('synced_at', ?)",
      `${Date.now() - 31 * 60_000}`,
    );
    expect((await tool("other", "memory_status")).text.split("\n")[0]).toMatch(
      /^Sync with GitHub: stopped, with no good sync for more than 30 minutes; last good sync /,
    );
  });

  it("says the singular of one note and one write", async () => {
    await vaultStub().read("README.md");
    await vaultStub().writeNote(
      "other",
      { channel: "tool", source: "agent" },
      { title: "Uma", body: "Texto.", kind: "note" },
    );
    const lines = (await tool("other", "memory_status")).text.split("\n");
    expect(lines[2]).toBe('Waiting for the owner\'s "yes", that you can see: 1 note.');
    expect(lines[3]).toBe(
      "Yours, held by a conflict the owner has to resolve: 0 notes. Yours, still queued for GitHub: 1 write.",
    );
  });
});
