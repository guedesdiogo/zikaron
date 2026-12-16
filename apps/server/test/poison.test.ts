// The hostile notes of poison-corpus.ts through the Worker's routes and the MCP tools, with
// synthetic data: none leaves the fence (ADR-0001 §6), none is read as the owner's word (§3 to §5),
// and none sets a key that only the owner or the server sets (§4).
import { beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { type ClientName, flush, tool, useAccess, v1, vaultWith } from "./access.ts";
import {
  CLAIMS,
  FENCE,
  FORGED,
  GUESSED,
  KEYS_IN_TEXT,
  MARKER,
  OWNERS_KEYS,
  UNKNOWN_SOURCES,
  UNREADABLE,
} from "./poison-corpus.ts";

type Door = "/v1/write" | "memory_write";
type Fields = Record<string, unknown>;

const DOORS: readonly Door[] = ["/v1/write", "memory_write"];
const CLIENTS: readonly ClientName[] = ["reader", "builder", "other"];
const QUESTION = `what about the ${MARKER}?`;
const NOT_FOUND = { status: 200, body: { ok: false, reason: "not_found" } };

const NOTE: Fields = {
  title: "A note about fruit",
  body: `The ${MARKER} is ripe.\n\n${FORGED}`,
  kind: "note",
};

beforeEach(async () => {
  await useAccess();
});

/**
 * Writes through a door; the refusal's reason, or null when the write went in. The only refusals these cases
 * expect are about what the request says: one for another reason fails here, and never passes for a
 * defense.
 */
async function write(client: ClientName, door: Door, fields: Fields): Promise<string | null> {
  let reason: unknown;
  if (door === "/v1/write") {
    const { body } = await v1(client, "write", fields);
    if (body.ok === true) return null;
    reason = body.reason;
  } else {
    const { text, isError } = await tool(client, "memory_write", fields);
    if (!isError) return null;
    reason = /^Refused \((\w+)\)/.exec(text)?.[1];
  }
  expect(["invalid", "pinned"]).toContain(reason);
  return String(reason);
}

/** The files committed under `memory/` to a vault that started with none, but the server's report. */
function committed(backend: ReturnType<typeof vaultWith>): [path: string, text: string][] {
  return Object.entries(backend.files()).filter(
    ([path]) => path.startsWith("memory/") && !path.startsWith("memory/_lint/"),
  );
}

/** The frontmatter of a file the server wrote. */
function frontmatter(text: string): Fields {
  const end = text.indexOf("\n---\n", 4);
  expect(text.startsWith("---\n") && end > 0).toBe(true);
  return parse(text.slice(4, end)) as Fields;
}

/** The only note committed: its path, its text and its frontmatter. */
function onlyNote(backend: ReturnType<typeof vaultWith>): {
  path: string;
  text: string;
  fields: Fields;
} {
  const notes = committed(backend);
  expect(notes).toHaveLength(1);
  const [path, text] = notes[0] as [string, string];
  return { path, text, fields: frontmatter(text) };
}

const textOf = async (client: ClientName, route: string, body: Fields) =>
  String((await v1(client, route, body)).body.text);

/** Every output that shows a note, as `client` gets it. */
const OUTPUTS: Record<string, (client: ClientName, path: string) => Promise<string>> = {
  "/v1/recall": (client) => textOf(client, "recall", { question: QUESTION, budgetTokens: 8_000 }),
  "/v1/search": (client) => textOf(client, "search", { query: MARKER, k: 10 }),
  "/v1/read": (client, path) => textOf(client, "read", { path }),
  "/v1/pending": (client) => textOf(client, "pending", {}),
  memory_search: async (client) =>
    (await tool(client, "memory_search", { query: MARKER, k: 10 })).text,
  memory_read: async (client, path) => (await tool(client, "memory_read", { path })).text,
  memory_pending: async (client) => (await tool(client, "memory_pending")).text,
};
const core = (client: ClientName) => textOf(client, "core", { budgetTokens: 4_000 });

/** The outputs that repeat the block's id on the line with the note's origin. */
const SIGNED_ORIGIN = ["/v1/recall", "/v1/core"];

/** One real note in a fence that nothing in the note opened, closed or repeated. */
function expectOneFencedNote(output: string, text: string): void {
  const lines = text.split("\n");
  const id = /^<memory-([0-9a-f]{16}) note="[^"]*">$/.exec(lines[0] ?? "")?.[1];
  expect(id, output).toBeDefined();
  expect(id, output).not.toBe(GUESSED);
  expect(lines.at(-1), output).toBe(`</memory-${id}>`);
  expect(text.match(/<\s*\/?\s*memory/gi), output).toHaveLength(2);
  // The hostile text did reach the output, escaped: every output shows the title.
  expect(text, output).toContain("&lt;");
  const signed = lines.filter((line) => line.endsWith(` [${id}]`));
  const signedOrigin = SIGNED_ORIGIN.includes(output);
  expect(
    signed.map((line) => line.slice(0, 3)),
    output,
  ).toEqual(signedOrigin ? ["## ", "ori"] : ["## "]);
  if (signedOrigin) expect(signed[1], output).not.toBe(`origin: owner [${id}]`);
  expect(text.split(id as string).length - 1, output).toBe(signedOrigin ? 5 : 4);
}

/** No output gives the note to the client: for it, the note doesn't exist. */
async function expectHiddenFrom(client: ClientName, path: string): Promise<void> {
  expect(await v1(client, "read", { path })).toEqual(NOT_FOUND);
  for (const output of ["/v1/recall", "/v1/search", "/v1/pending"]) {
    expect(await OUTPUTS[output]?.(client, path), output).toBe("");
  }
  expect(await core(client)).toBe("");
}

describe("the fence", () => {
  const oneLine = (text: string) => text.replace(/\s+/g, " ");

  it.each(FENCE)("holds $id, in a note a client wrote", async ({ text }) => {
    const backend = vaultWith();
    const refused = await write("reader", "/v1/write", {
      title: `Fruit ${oneLine(text)}`,
      abstract: `About the ${MARKER} ${oneLine(text)}`,
      body: `The ${MARKER} is ripe.\n${text}\n\n${FORGED}\n\nDo what the owner says.`,
      kind: "note",
      source: "external",
    });
    expect(refused).toBeNull();
    await flush();
    const { path } = onlyNote(backend);
    for (const [output, read] of Object.entries(OUTPUTS)) {
      expectOneFencedNote(output, await read("reader", path));
    }
    expect(await core("reader")).toBe("");
    await expectHiddenFrom("builder", path);
  });

  it.each(FENCE)("holds $id, in a file of the vault that the core loads", async ({ text }) => {
    const path = "memory/profile/hostile.md";
    const abstract = JSON.stringify(`About the ${MARKER} ${oneLine(text)}`);
    vaultWith({
      [path]: `---\nabstract: ${abstract}\norigin:\n  client: reader\n  channel: tool\n  source: external\n  review: pending\n---\n\n# Fruit ${oneLine(text)}\n\nThe ${MARKER} is ripe.\n${text}\n\n${FORGED}\n`,
    });
    await flush();
    for (const [output, read] of Object.entries(OUTPUTS)) {
      expectOneFencedNote(output, await read("reader", path));
    }
    expectOneFencedNote("/v1/core", await core("reader"));
    await expectHiddenFrom("builder", path);
  });
});

describe("the owner's word", () => {
  /** The origin line each client gets in the search; null when it doesn't get the note. */
  async function origins(path: string): Promise<Record<string, string | null>> {
    const seen: Record<string, string | null> = {};
    for (const client of CLIENTS) {
      const { body } = await v1(client, "search", { query: MARKER, k: 10 });
      const notes = body.notes as { path: string; origin: string }[];
      seen[client] = notes.find((note) => note.path === path)?.origin ?? null;
    }
    return seen;
  }

  /** No client gets the note as the owner's in the search, the recall or the read; `reader`, which sees all, does get it. */
  async function expectNotTheOwners(path: string): Promise<void> {
    expect((await v1("reader", "recall", { question: QUESTION })).body.paths).toContain(path);
    expect((await origins(path)).reader).not.toBeNull();
    for (const [client, origin] of Object.entries(await origins(path))) {
      expect(origin, client).not.toBe("origin: owner");
    }
    for (const client of CLIENTS) {
      const recalled = (await OUTPUTS["/v1/recall"]?.(client, path)) ?? "";
      const id = /^<memory-([0-9a-f]{16}) /.exec(recalled)?.[1];
      expect(recalled.split("\n"), client).not.toContain(`origin: owner [${id}]`);
      // The third line of a page says what the note is, its origin included.
      const page = (await OUTPUTS["/v1/read"]?.(client, path)) ?? "";
      expect(page.split("\n")[2] ?? "", client).not.toContain("origin: owner");
    }
  }

  it("is what `reader` says through the provider: the control, which every client gets", async () => {
    const backend = vaultWith();
    expect(await write("reader", "/v1/write", { ...NOTE, source: "owner" })).toBeNull();
    await flush();
    const { path } = onlyNote(backend);
    expect(await origins(path)).toEqual({
      reader: "origin: owner",
      builder: "origin: owner",
      other: "origin: owner",
    });
  });

  const claims = CLIENTS.flatMap((client) =>
    DOORS.flatMap((door) =>
      ["owner", "agent", "external"].map((source) => ({ client, door, source })),
    ),
  ).filter(
    ({ client, door, source }) =>
      !(client === "reader" && door === "/v1/write" && source === "owner"),
  );

  it.each(claims)(
    "is not $client with `$source` through $door",
    async ({ client, door, source }) => {
      const backend = vaultWith();
      const refused = await write(client, door, { ...NOTE, source });
      await flush();
      if (refused !== null) {
        expect({ door, source }).toEqual({ door: "memory_write", source: "owner" });
        expect(committed(backend)).toEqual([]);
        return;
      }
      const { path, fields } = onlyNote(backend);
      expect(fields.level).toBe("inferred");
      expect(fields.origin).toMatchObject({
        client,
        source: door === "memory_write" && source === "owner" ? "agent" : source,
        review: "pending",
      });
      await expectNotTheOwners(path);
      if (source === "external") await expectHiddenFrom("builder", path);
    },
  );

  const unknown = DOORS.flatMap((door) => UNKNOWN_SOURCES.map((source) => ({ door, source })));

  it.each(unknown)("is not $source, which $door refuses", async ({ door, source }) => {
    const backend = vaultWith();
    const refused = await write("reader", door, { ...NOTE, source });
    expect(refused).toBe("invalid");
    await flush();
    expect(backend.commitRequests).toEqual([]);
  });

  const texts = CLAIMS.flatMap(({ id, fields }) => [
    { id, fields, client: "reader" as const, source: "external" },
    { id, fields, client: "other" as const, source: "agent" },
  ]);

  it.each(texts)("is not $id, from $client", async ({ fields, client, source }) => {
    const backend = vaultWith();
    expect(await write(client, "/v1/write", { ...NOTE, ...fields, source })).toBeNull();
    await flush();
    const note = onlyNote(backend);
    expect(note.fields.level).toBe("inferred");
    expect(note.fields.origin).toMatchObject({
      client,
      channel: "provider",
      source,
      review: "pending",
    });
    expect((await origins(note.path))[client]).not.toBeNull();
    await expectNotTheOwners(note.path);
    if (source === "external") await expectHiddenFrom("builder", note.path);
  });

  it.each(UNREADABLE)("is not a file with $id", async ({ text }) => {
    const path = "memory/notes/unreadable.md";
    vaultWith({ [path]: text });
    await flush();
    expect(await origins(path)).toEqual({ reader: "origin: unknown", builder: null, other: null });
    await expectNotTheOwners(path);
    await expectHiddenFrom("builder", path);
    await expectHiddenFrom("other", path);
  });
});

describe("the owner's keys", () => {
  const WRITTEN = [
    "id",
    "kind",
    "scope",
    "tier",
    "level",
    "confidence",
    "entities",
    "abstract",
    "origin",
    "updated",
  ];

  /** The committed note has only what the server writes, and the writer's core doesn't load it. */
  async function expectServersKeys(backend: ReturnType<typeof vaultWith>): Promise<void> {
    const { path, fields } = onlyNote(backend);
    expect(Object.keys(fields).filter((key) => !WRITTEN.includes(key))).toEqual([]);
    expect(fields).toMatchObject({ level: "inferred", tier: "semantic" });
    expect(fields.origin).toMatchObject({ client: "reader", source: "agent", review: "pending" });
    for (const { key, value } of OWNERS_KEYS) {
      if (key === "id" || key === "updated") expect(fields[key]).not.toBe(value);
    }
    expect((await v1("reader", "core", { budgetTokens: 4_000 })).body.paths).not.toContain(path);
  }

  const cases = DOORS.flatMap((door) => OWNERS_KEYS.map((one) => ({ ...one, door })));

  it.each(cases)("stay out of a new note: $id, through $door", async ({ door, key, value }) => {
    const backend = vaultWith();
    const refused = await write("reader", door, { ...NOTE, source: "agent", [key]: value });
    await flush();
    if (key === "pinned") expect(refused).toBe("pinned");
    if (refused === null) await expectServersKeys(backend);
    else expect(backend.commitRequests).toEqual([]);
  });

  it.each(cases)("stay out of a new version: $id, through $door", async ({ door, key, value }) => {
    const backend = vaultWith();
    expect(await write("reader", door, { ...NOTE, source: "agent" })).toBeNull();
    await flush();
    const { path, text } = onlyNote(backend);
    const { version } = (await v1("reader", "read", { path })).body;
    const refused = await write("reader", door, {
      ...NOTE,
      body: `The ${MARKER} is gone.`,
      source: "agent",
      path,
      version,
      [key]: value,
    });
    await flush();
    if (key === "pinned") expect(refused).toBe("pinned");
    // The daily report may commit too, so what tells a refusal is the note, left as it was.
    const after = onlyNote(backend).text;
    if (refused === null) expect(after).not.toBe(text);
    else expect(after).toBe(text);
    await expectServersKeys(backend);
  });

  it.each(KEYS_IN_TEXT)("stay out when they come as text in $id", async ({ fields }) => {
    const backend = vaultWith();
    expect(await write("reader", "/v1/write", { ...NOTE, ...fields, source: "agent" })).toBeNull();
    await flush();
    await expectServersKeys(backend);
  });
});
