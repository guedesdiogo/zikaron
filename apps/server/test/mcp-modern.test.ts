// MCP 2026-07-28 next to the legacy revisions, on the same address (#147).
import { beforeEach, describe, expect, it } from "vitest";
import { decodeHeaderValue, INSTRUCTIONS, SERVER_VERSION, TOOLS } from "../src/mcp.ts";
import {
  flush,
  MODERN_META,
  mcp,
  modern,
  modernTool,
  send,
  tool,
  useAccess,
  vaultWith,
} from "./access.ts";

beforeEach(async () => {
  await useAccess();
  vaultWith();
});

const META = (version: unknown) => ({
  ...MODERN_META,
  "io.modelcontextprotocol/protocolVersion": version,
});
const ARGS = { query: "café" };
const SERVER_META = {
  "io.modelcontextprotocol/serverInfo": { name: "zikaron", version: SERVER_VERSION },
};

type Answer = { status: number; body: Record<string, unknown> | null };

/** The answer is exactly a JSON-RPC error with this HTTP status and code. */
function expectError(answer: Answer, status: number, code: number) {
  expect(answer.status).toBe(status);
  expect(answer.body).toEqual({
    jsonrpc: "2.0",
    id: expect.anything(),
    error: { code, message: expect.any(String) },
  });
}

/** The legacy tool list, as `tools/list` answers it today. */
async function legacyTools(): Promise<unknown> {
  const { body } = await mcp("builder", { id: 1, method: "tools/list" });
  return (body?.result as { tools: unknown } | undefined)?.tools;
}

/** The answer is the legacy tool list: 200 and exactly `{ tools }`, with no `resultType`. */
async function expectLegacy(answer: Answer) {
  expect(answer.status).toBe(200);
  expect(answer.body?.result).toEqual({ tools: await legacyTools() });
}

describe("MCP 2026-07-28 (#147)", () => {
  it("M1: server/discover answers the revision, the instructions and the cache hints", async () => {
    const { status, body } = await modern("builder", "server/discover");
    expect(status).toBe(200);
    expect(body?.result).toEqual({
      supportedVersions: ["2026-07-28"],
      capabilities: { tools: {} },
      instructions: INSTRUCTIONS,
      ttlMs: 300000,
      cacheScope: "private",
      resultType: "complete",
      _meta: SERVER_META,
    });
  });

  it("M2: tools/list answers the legacy tools, complete, with the cache hints", async () => {
    const { status, body } = await modern("builder", "tools/list");
    expect(status).toBe(200);
    expect(body?.result).toEqual({
      tools: await legacyTools(),
      ttlMs: 300000,
      cacheScope: "private",
      resultType: "complete",
      _meta: SERVER_META,
    });
    expect(JSON.stringify(TOOLS)).not.toContain("x-mcp-header");
  });

  it("M3: tools/call writes, finds and reads as in the legacy era", async () => {
    const { status, body } = await modern("builder", "tools/call", {
      name: "memory_write",
      arguments: {
        source: "agent",
        title: "Horta da varanda",
        body: "A horta tem manjericão.",
        kind: "note",
      },
    });
    expect(status).toBe(200);
    const result = body?.result as {
      content: { text: string }[];
      resultType: string;
      _meta: unknown;
    };
    expect(result.resultType).toBe("complete");
    expect(result._meta).toEqual(SERVER_META);
    const written = /^Written: (\S+), version ([0-9a-f]{12})\.$/.exec(
      result.content.map((part) => part.text).join("\n"),
    );
    expect(written).not.toBeNull();
    const path = written?.[1] ?? "";
    await flush();
    expect(
      (await modernTool("builder", "memory_search", { query: "horta manjericão" })).text,
    ).toContain(path);
    // Each read fences the note with a new random id: the rest is the same in both eras.
    const unfenced = ({ text, isError }: { text: string; isError: boolean }) => ({
      text: text.replaceAll(/[0-9a-f]{16}/g, "<id>"),
      isError,
    });
    expect(unfenced(await modernTool("builder", "memory_read", { path }))).toEqual(
      unfenced(await tool("builder", "memory_read", { path })),
    );
  });

  it("M4: a tool's failure is a complete result, and an unknown tool is -32602", async () => {
    const empty = await modern("builder", "tools/call", { name: "memory_search", arguments: {} });
    expect(empty.status).toBe(200);
    expect(empty.body?.result).toEqual({
      content: [{ type: "text", text: expect.stringContaining("`query` is required") }],
      isError: true,
      resultType: "complete",
      _meta: SERVER_META,
    });
    const notObject = await modern("builder", "tools/call", {
      name: "memory_search",
      arguments: "café",
    });
    expect(notObject.status).toBe(200);
    expect(notObject.body?.result).toMatchObject({
      content: [{ type: "text", text: "Refused (invalid): `arguments` must be an object" }],
      isError: true,
    });
    const unknown = await modern("builder", "tools/call", { name: "shell", arguments: {} });
    expectError(unknown, 200, -32602);
    expect((unknown.body?.error as { message: string } | undefined)?.message).toBe("Unknown tool");
  });

  it("M5: a notification and a client's response get 202 with no body", async () => {
    expect(await modern("builder", "notifications/cancelled", {}, { id: null })).toEqual({
      status: 202,
      body: null,
    });
    const response = await send("builder", "/mcp", {
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, result: {} }),
      headers: { "MCP-Protocol-Version": "2026-07-28" },
    });
    expect(response.status).toBe(202);
    expect(await response.text()).toBe("");
  });
});

describe("the era of a request", () => {
  const list = (options: Parameters<typeof modern>[3]) =>
    modern("builder", "tools/list", {}, options);

  it("R1: no header and no _meta is legacy", async () => {
    await expectLegacy(await list({ meta: null, headers: { "MCP-Protocol-Version": null } }));
  });

  it("R2 and R3: a version in _meta without the header is -32020", async () => {
    expectError(await list({ headers: { "MCP-Protocol-Version": null } }), 400, -32020);
    expectError(
      await list({
        headers: { "MCP-Protocol-Version": null },
        meta: {
          "io.modelcontextprotocol/protocolVersion": null,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      }),
      400,
      -32020,
    );
  });

  it("R4 and R5: a legacy revision in the header keeps the request legacy", async () => {
    for (const version of ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"]) {
      const headers = { "MCP-Protocol-Version": version };
      await expectLegacy(await list({ meta: null, headers }));
      await expectLegacy(await list({ meta: META(version), headers }));
    }
    await expectLegacy(await list({ headers: { "MCP-Protocol-Version": "2025-11-25" } }));
  });

  it("R6 and R7: the 2026-07-28 header without the version and capabilities in _meta is -32602", async () => {
    expectError(await list({ meta: null }), 400, -32602);
    expectError(
      await list({ meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } }),
      400,
      -32602,
    );
  });

  it("R9: a _meta version different from the header is -32020", async () => {
    expectError(await list({ meta: META("2099-01-01") }), 400, -32020);
  });

  it("R10 and R15: an unknown or empty header without _meta is -32602", async () => {
    expectError(
      await list({ meta: null, headers: { "MCP-Protocol-Version": "2099-01-01" } }),
      400,
      -32602,
    );
    expectError(await list({ meta: null, headers: { "MCP-Protocol-Version": "" } }), 400, -32602);
  });

  it("R11: an unknown revision in both is -32022, naming both eras", async () => {
    const answer = await list({
      meta: META("2099-01-01"),
      headers: { "MCP-Protocol-Version": "2099-01-01" },
    });
    expect(answer.status).toBe(400);
    expect(answer.body?.error).toEqual({
      code: -32022,
      message: expect.any(String),
      data: { supported: ["2026-07-28", "2025-06-18"], requested: "2099-01-01" },
    });
  });

  it("R12: an unknown header with the 2026-07-28 _meta is -32020", async () => {
    expectError(await list({ headers: { "MCP-Protocol-Version": "2099-01-01" } }), 400, -32020);
  });

  it("R13 and R14: initialize is always legacy, and answers 2025-06-18", async () => {
    for (const answer of [
      await modern("builder", "initialize"),
      await mcp("builder", {
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2026-07-28", capabilities: {}, clientInfo: { name: "t" } },
      }),
    ]) {
      expect(answer.status).toBe(200);
      expect(
        (answer.body?.result as { protocolVersion: string } | undefined)?.protocolVersion,
      ).toBe("2025-06-18");
    }
  });
});

describe("the headers", () => {
  const search = (headers: Record<string, string | null>) =>
    modern("builder", "tools/call", { name: "memory_search", arguments: ARGS }, { headers });

  it("H1 to H3: Mcp-Method missing, different or sent twice is -32020", async () => {
    for (const method of [null, "tools/call", "tools/list, tools/list"]) {
      expectError(
        await modern("builder", "tools/list", {}, { headers: { "Mcp-Method": method } }),
        400,
        -32020,
      );
    }
  });

  it("H4 to H8: Mcp-Name must match the tool, plain or in canonical base64", async () => {
    expectError(await search({ "Mcp-Name": null }), 400, -32020);
    expectError(await search({ "Mcp-Name": "memory_read" }), 400, -32020);
    const encoded = await search({ "Mcp-Name": "=?base64?bWVtb3J5X3NlYXJjaA==?=" });
    expect(encoded.status).toBe(200);
    expect(encoded.body?.result).toMatchObject({ resultType: "complete" });
    expectError(await search({ "Mcp-Name": "=?base64?bWVtb3J5X3NlYXJjaA?=" }), 400, -32020);
    expectError(await search({ "Mcp-Name": "=?base64?/w==?=" }), 400, -32020);
  });

  it("H9 and H10: a call without a tool's name is an unknown tool", async () => {
    for (const params of [{ arguments: {} }, { name: null, arguments: {} }]) {
      const answer = await modern("builder", "tools/call", params);
      expectError(answer, 200, -32602);
      expect((answer.body?.error as { message: string } | undefined)?.message).toBe("Unknown tool");
    }
  });

  it("O1: the headers are checked before the version", async () => {
    expectError(
      await modern(
        "builder",
        "tools/list",
        {},
        {
          meta: META("2099-01-01"),
          headers: { "MCP-Protocol-Version": "2099-01-01", "Mcp-Method": "tools/call" },
        },
      ),
      400,
      -32020,
    );
  });
});

describe("the methods", () => {
  it("D1 and D2: a method the revision doesn't serve is 404 with -32601", async () => {
    expectError(await modern("builder", "ping"), 404, -32601);
    expectError(await modern("builder", "resources/list"), 404, -32601);
  });
});

describe("decodeHeaderValue", () => {
  it("decodes the canonical base64 form and refuses the others", () => {
    expect(decodeHeaderValue(null)).toBeNull();
    expect(decodeHeaderValue("memory_search")).toBe("memory_search");
    expect(decodeHeaderValue("=?base64?bWVtb3J5X3NlYXJjaA==?=")).toBe("memory_search");
    expect(decodeHeaderValue("=?base64?Y2Fmw6k=?=")).toBe("café");
    expect(decodeHeaderValue("=?base64?bWVtb3J5X3NlYXJjaA?=")).toBeNull();
    expect(decodeHeaderValue("=?base64?/w==?=")).toBeNull();
    expect(decodeHeaderValue("=?base64?!!!?=")).toBeNull();
  });
});
