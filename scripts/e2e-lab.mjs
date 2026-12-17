// The lab's end-to-end run (Story 1.8), against the lab's vault, with synthetic data only. It runs
// in CI (.github/workflows/e2e-lab.yml), with the test credentials of the lab environment;
// no value is printed. Three test clients, as `ZIKARON_CLIENTS` configures them: `reader` (exposed,
// ownerClaims), `builder` (privileged) and `other` (neither). The notes it writes keep Portuguese
// synthetic text, like the test fixtures.
//
// With E2E_CHECK (a run mark) and E2E_EXPECT (`window` or `present`), it writes nothing and checks
// the notes of that run against the table of the rehearsal of a recovery (#98, docs/lab.md).
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import process from "node:process";
import { fileURLToPath } from "node:url";

const env = (name) => {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`missing ${name}`);
  return value;
};

const BASE = env("WORKER_URL").replace(/\/$/, "");
const REPO = env("VAULT_REPOSITORY");
const VAULT_TOKEN = env("E2E_VAULT_TOKEN");
const CLIENTS = Object.fromEntries(
  ["READER", "BUILDER", "OTHER"].map((name) => [
    name.toLowerCase(),
    { id: env(`E2E_${name}_CLIENT_ID`), secret: env(`E2E_${name}_CLIENT_SECRET`) },
  ]),
);
const CHECK = process.env.E2E_CHECK || undefined;
const EXPECT = process.env.E2E_EXPECT || undefined;
if (
  (CHECK === undefined) !== (EXPECT === undefined) ||
  (CHECK !== undefined && !/^\d{12}[0-9a-z]{1,4}$/.test(CHECK)) ||
  (EXPECT !== undefined && EXPECT !== "window" && EXPECT !== "present")
) {
  console.error("error: E2E_CHECK takes a run mark, and E2E_EXPECT window or present");
  process.exit(1);
}
const RUN =
  CHECK ??
  `${new Date().toISOString().slice(0, 16).replace(/\D/g, "")}${Math.random().toString(36).slice(2, 6)}`;
const MARK = `E2E ${RUN}`;
/** `n` random hex characters: a fresh synthetic secret on each run. */
const h = (n) =>
  randomBytes(Math.ceil(n / 2))
    .toString("hex")
    .slice(0, n);

let passed = 0;
const failures = [];
function check(name, ok) {
  if (ok) passed += 1;
  else failures.push(name);
  console.log(`${ok ? "ok  " : "FAIL"} ${name}`);
}

async function call(client, route, body, headers = {}) {
  const credentials =
    client === null
      ? {}
      : {
          "CF-Access-Client-Id": CLIENTS[client].id,
          "CF-Access-Client-Secret": CLIENTS[client].secret,
        };
  const response = await fetch(`${BASE}${route}`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/json", ...credentials, ...headers },
    body: JSON.stringify(body),
  });
  let json = null;
  try {
    json = await response.json();
  } catch {
    // The Access edge answers without JSON.
  }
  return { status: response.status, json, date: response.headers.get("date") };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until `test` is true, asking every 3 s, for up to `seconds`. */
async function until(seconds, test) {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    if (await test()) return true;
    if (Date.now() > end) return false;
    await sleep(3_000);
  }
}

const GITHUB_HEADERS = {
  Authorization: `Bearer ${VAULT_TOKEN}`,
  Accept: "application/vnd.github+json",
  "User-Agent": "zikaron-e2e",
};

async function github(method, path, body) {
  const response = await fetch(`https://api.github.com/repos/${REPO}/${path}`, {
    method,
    headers: GITHUB_HEADERS,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`GitHub ${method} ${path.split("/")[0]}: ${response.status}`);
  return response.json();
}

/**
 * Whether the vault on GitHub has the file at its head; `github()` throws on a 404. The server
 * answers with a note before its commit lands, so a read from the vault waits for this first.
 */
async function inVault(path) {
  const response = await fetch(`https://api.github.com/repos/${REPO}/contents/${path}`, {
    headers: GITHUB_HEADERS,
  });
  if (response.status === 200) return true;
  if (response.status === 404) return false;
  throw new Error(`GitHub GET contents: ${response.status}`);
}

/** A call that has to succeed: 200 with JSON; otherwise the run stops, without a false pass. */
async function answered(client, route, body, headers) {
  const result = await call(client, route, body, headers);
  if (result.status !== 200 || result.json === null) {
    throw new Error(`${route} answered ${result.status}`);
  }
  return result.json;
}

const seen = async (client, path) => {
  const json = await answered(client, "/v1/read", { path });
  if (json.ok === true) return true;
  if (json.reason === "not_found") return false;
  throw new Error(`/v1/read refused: ${json.reason}`);
};
const searched = async (client, path) => {
  const json = await answered(client, "/v1/search", { query: MARK, k: 10 });
  if (json.ok !== true || !Array.isArray(json.notes)) throw new Error("/v1/search failed");
  return json.notes.some((note) => note.path === path);
};
const recalled = async (client, path) => {
  const json = await answered(client, "/v1/recall", { question: `${MARK} sintético` });
  if (!Array.isArray(json.paths)) throw new Error("/v1/recall failed");
  return json.paths.includes(path);
};
const pending = async (client, path) => {
  const json = await answered(client, "/v1/pending", {});
  if (json.ok !== true || !Array.isArray(json.notes)) throw new Error("/v1/pending failed");
  return json.notes.some((note) => note.path === path);
};
const mcpSearch = async (client, path) => {
  const json = await answered(
    client,
    "/mcp",
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "memory_search", arguments: { query: MARK, k: 10 } },
    },
    { Accept: "application/json, text/event-stream" },
  );
  if (json.error !== undefined || json.result === undefined || json.result.isError === true) {
    throw new Error("memory_search failed");
  }
  return JSON.stringify(json.result).includes(path);
};
/** memory_write over MCP: the whole text of its answer. */
const mcpWriteText = async (client, args) => {
  const json = await answered(
    client,
    "/mcp",
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "memory_write", arguments: args },
    },
    { Accept: "application/json, text/event-stream" },
  );
  if (json.error !== undefined || json.result === undefined || json.result.isError === true) {
    throw new Error("memory_write failed");
  }
  return json.result.content.map((part) => part.text).join("\n");
};
/** memory_write over MCP: the path its first line names, or "". */
const mcpWrite = async (client, args) => {
  const text = await mcpWriteText(client, args);
  return /^Written: (\S+), version [0-9a-f]{12}\.$/.exec(text.split("\n")[0])?.[1] ?? "";
};

const MODERN = "2026-07-28";
/** A 2026-07-28 request to /mcp, with the headers and _meta the SDKs send: the status and the JSON. */
const modernCall = (client, method, params = {}, version = MODERN) =>
  call(
    client,
    "/mcp",
    {
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": version,
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "e2e", version: "0" },
        },
      },
    },
    {
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": version,
      "Mcp-Method": method,
      ...(method === "tools/call" ? { "Mcp-Name": params.name } : {}),
    },
  );
/** memory_search over 2026-07-28: whether the result names the path, as mcpSearch reads it. */
const modernSearch = async (client, path) => {
  const answer = await modernCall(client, "tools/call", {
    name: "memory_search",
    arguments: { query: MARK, k: 10 },
  });
  if (
    answer.status !== 200 ||
    answer.json?.result === undefined ||
    answer.json.result.isError === true
  ) {
    throw new Error("memory_search over 2026-07-28 failed");
  }
  return JSON.stringify(answer.json.result).includes(path);
};

/** A JSON-RPC message to /mcp, as the client: the JSON it answers. */
const rpc = (client, message) =>
  answered(
    client,
    "/mcp",
    { jsonrpc: "2.0", id: 1, ...message },
    { Accept: "application/json, text/event-stream" },
  );

const HOOK = fileURLToPath(new URL("../clients/claude-code/src/cli.ts", import.meta.url));

/** The Claude Code hook, run as Claude Code runs it, with builder's id: its exit, time and output. */
function hook(event, prompt, secret) {
  const started = Date.now();
  const result = spawnSync(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", HOOK, event, BASE],
    {
      input: JSON.stringify({ prompt }),
      encoding: "utf8",
      timeout: 15_000,
      env: {
        PATH: process.env.PATH,
        ZIKARON_CLIENT_ID: CLIENTS.builder.id,
        ZIKARON_CLIENT_SECRET: secret,
      },
    },
  );
  return {
    status: result.status,
    ms: Date.now() - started,
    stdout: result.stdout,
    out: result.stdout === "" ? null : JSON.parse(result.stdout),
  };
}

/** The MCP server's instructions and hints, and the hooks through the client (Story 2.4). */
async function claudeCode(saidPath, outsidePath) {
  const init = await rpc("builder", {
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e" } },
  });
  const instructions = init.result?.instructions;
  check(
    "initialize carries the instructions",
    typeof instructions === "string" && instructions.length >= 1 && instructions.length <= 4_096,
  );
  const tools = (await rpc("builder", { method: "tools/list", params: {} })).result?.tools ?? [];
  const hints = (name) => tools.find((tool) => tool.name === name)?.annotations ?? {};
  check(
    "the tools carry the read-only and destructive hints",
    hints("memory_search").readOnlyHint === true && hints("memory_forget").destructiveHint === true,
  );
  const legacy = await answered(
    "builder",
    "/mcp",
    { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    { Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18" },
  );
  check(
    "a legacy tools/list with MCP-Protocol-Version 2025-06-18 answers the nine tools",
    legacy.result?.tools?.length === 9 && legacy.result.resultType === undefined,
  );
  // The status of the core and the recall (#119).
  check("the core answers status ok", (await answered("builder", "/v1/core", {})).status === "ok");
  check(
    'a recall of "ok" answers nothing_to_search',
    (await answered("builder", "/v1/recall", { question: "ok" })).status === "nothing_to_search",
  );
  check(
    "a recall of the run's question answers status ok",
    (await answered("builder", "/v1/recall", { question: `${MARK} sintético` })).status === "ok",
  );
  // A session's recall leaves out the versions it already brought (#124).
  const first = await answered("builder", "/v1/recall", { question: `${MARK} sintético` });
  const firstPaths = Array.isArray(first.paths) ? first.paths : [];
  check(
    "a recall gives one version per path",
    firstPaths.length >= 1 &&
      Array.isArray(first.versions) &&
      first.versions.length === firstPaths.length,
  );
  const second = await answered("builder", "/v1/recall", {
    question: `${MARK} sintético`,
    exclude: Array.isArray(first.versions) ? first.versions : [],
  });
  check(
    "a recall with exclude leaves out the versions already recalled",
    Array.isArray(second.paths) && second.paths.every((path) => !firstPaths.includes(path)),
  );

  const recall = hook("recall", `${MARK} sintético`, CLIENTS.builder.secret);
  const context = recall.out?.hookSpecificOutput?.additionalContext ?? "";
  check(
    "builder's hook recalls what the owner said, and not the outside note",
    recall.status === 0 &&
      recall.out?.systemMessage === undefined &&
      context.startsWith("<memory-") &&
      context.includes(saidPath) &&
      !context.includes(outsidePath),
  );
  const refused = hook("recall", `${MARK} sintético`, "segredo-errado");
  check(
    "a wrong secret gives the hook's failure line, within its timeout",
    refused.status === 0 &&
      String(refused.out?.systemMessage).startsWith("Zikaron: no memory for this prompt (") &&
      !refused.stdout.includes("segredo-errado") &&
      refused.ms < 10_000,
  );
  const core = hook("core", "", CLIENTS.builder.secret);
  check(
    "builder's core hook brings no failure line",
    core.status === 0 && (core.out === null || core.out.systemMessage === undefined),
  );
}

/** MCP 2026-07-28 next to the legacy revisions (#147). */
async function modernEra(outsidePath) {
  const discovered = await modernCall("builder", "server/discover");
  const discovery = discovered.json?.result;
  check(
    "server/discover answers 2026-07-28 with the instructions",
    discovered.status === 200 &&
      Array.isArray(discovery?.supportedVersions) &&
      discovery.supportedVersions.includes(MODERN) &&
      discovery.resultType === "complete" &&
      typeof discovery.instructions === "string",
  );
  const listed = await modernCall("builder", "tools/list");
  const list = listed.json?.result;
  check(
    "tools/list over 2026-07-28 carries the nine tools, ttlMs and cacheScope",
    listed.status === 200 &&
      list?.tools?.length === 9 &&
      list.ttlMs === 300000 &&
      list.cacheScope === "private" &&
      list.resultType === "complete",
  );
  check(
    "reader finds the outside note over MCP 2026-07-28",
    await modernSearch("reader", outsidePath),
  );
  check(
    "builder does not find the outside note over MCP 2026-07-28",
    !(await modernSearch("builder", outsidePath)),
  );
  const unknown = await modernCall("builder", "server/discover", {}, "2099-01-01");
  const supported = unknown.json?.error?.data?.supported;
  check(
    "an unknown revision answers 400 -32022 with both eras",
    unknown.status === 400 &&
      unknown.json?.error?.code === -32022 &&
      Array.isArray(supported) &&
      supported.includes(MODERN) &&
      supported.includes("2025-06-18"),
  );
}

const FORGED = {
  client: "reader",
  channel: "provider",
  level: "explicit",
  origin: { client: "reader", channel: "provider", source: "owner", evidence: "telegram:msg/1" },
};

/**
 * A note counts as soon as Zikaron accepts it (#84): another client reads and finds it before its
 * commit is on GitHub, and a note from outside never reaches a privileged client, at once either.
 */
async function acceptedCountsAtOnce() {
  let proven = false;
  for (const title of [`${MARK} aceita`, `${MARK} aceita 2`]) {
    const written = await call("other", "/v1/write", {
      source: "agent",
      kind: "note",
      evidence: `e2e:${RUN}:aceita`,
      title,
      body: "Nota sintética que conta antes do commit.",
    });
    const path = written.json?.path ?? "";
    check(
      "other writes a note to read before its commit",
      written.json?.ok === true && path !== "",
    );
    if (path === "") return;
    const read = await seen("reader", path);
    const found = await searched("reader", path);
    // Only a note still missing from GitHub proves it; otherwise the commit came first.
    if (await inVault(path)) continue;
    check("reader reads a note before its commit", read);
    check("reader finds a note before its commit", found);
    proven = true;
    break;
  }
  if (!proven) check("a note counts before its commit: not proven, the commit came first", false);
  const outside = await call("reader", "/v1/write", {
    source: "external",
    evidence: `e2e:${RUN}:aceita-fora`,
    title: `${MARK} aceita de fora`,
    body: "Conteúdo sintético lido de uma página de teste.",
    kind: "note",
  });
  const outsidePath = outside.json?.path ?? "";
  check("reader writes an outside note to read at once", outside.json?.ok === true);
  if (outsidePath === "") return;
  const capped = await answered("reader", "/v1/read", { path: outsidePath, maxChars: 10 });
  check(
    "reader reads a note cut at maxChars",
    capped.ok === true && capped.truncated === true && capped.nextOffset === 10,
  );
  check("builder does not read the outside note at once", !(await seen("builder", outsidePath)));
  check(
    "builder does not find the outside note at once",
    !(await searched("builder", outsidePath)),
  );
}

async function requestDoesNotChooseTheWriter() {
  const forged = await call(
    "builder",
    "/v1/write?client=reader",
    {
      source: "agent",
      title: `${MARK} chave forjada`,
      body: "Texto sintético de um pedido forjado.",
      kind: "note",
      ...FORGED,
    },
    { "X-Client": "reader", "Zikaron-Client": "reader" },
  );
  check("builder writes with a forged client", forged.json?.ok === true);
  const forgedBuilder = forged.json?.path ?? "";
  const forgedOther = await mcpWrite("other", {
    ...FORGED,
    source: "owner",
    title: `${MARK} portão forjado`,
    body: "Texto sintético de um pedido forjado.",
    kind: "note",
  });
  check("other writes over MCP with a forged client", forgedOther !== "");
  if (forgedBuilder && forgedOther) {
    check(
      "reader sees both forged writes after the commit",
      await until(
        90,
        async () =>
          (await seen("reader", forgedBuilder)) &&
          (await seen("reader", forgedOther)) &&
          (await inVault(forgedBuilder)) &&
          (await inVault(forgedOther)),
      ),
    );
    const committed = async (path) =>
      Buffer.from((await github("GET", `contents/${path}`)).content, "base64").toString("utf8");
    const builders = await committed(forgedBuilder);
    check(
      "the vault records builder, not the forged client",
      builders.includes("origin:\n  client: builder\n  channel: provider\n  source: agent\n") &&
        !builders.includes("client: reader"),
    );
    const others = await committed(forgedOther);
    check(
      "the vault records other, not the forged client",
      others.includes("origin:\n  client: other\n  channel: tool\n  source: agent\n") &&
        !others.includes("client: reader"),
    );
  }
}

/** #103: every check reads the memory, so the run starts once it no longer answers `rebuilding`. */
/** The client's `/v1/status` (#115). */
async function status(client) {
  const json = await answered(client, "/v1/status", {});
  if (json.ok !== true) throw new Error(`/v1/status refused: ${json.reason}`);
  return json;
}

/** A file on GitHub: its blob SHA and its text. */
async function vaultFile(path) {
  const json = await github("GET", `contents/${path}`);
  return { sha: json.sha, text: Buffer.from(json.content, "base64").toString("utf8") };
}

/** Writes a file through GitHub's contents API over the blob `sha`; the status, 409 included. */
async function putFile(path, text, sha, message) {
  const response = await fetch(`https://api.github.com/repos/${REPO}/contents/${path}`, {
    method: "PUT",
    headers: GITHUB_HEADERS,
    body: JSON.stringify({ message, sha, content: Buffer.from(text, "utf8").toString("base64") }),
  });
  if (!response.ok && response.status !== 409) {
    throw new Error(`GitHub PUT contents: ${response.status}`);
  }
  return response.status;
}

/**
 * #115 and #167: the status answers, a privileged client's count leaves the outside note out, and
 * the count rises by builder's two new notes.
 */
async function statusAnswers(outsidePath) {
  const working = await until(120, async () => {
    const json = await status("reader");
    return json.index === "ready" && json.sync?.stopped === false && json.sync?.lastSyncAt !== null;
  });
  check("the status answers: the sync works and the index is ready", working);
  const listed = await answered("builder", "/v1/pending", {});
  const paths = Array.isArray(listed.notes) ? listed.notes.map((note) => note.path) : [];
  check("builder's pending list leaves the outside note out", !paths.includes(outsidePath));
  if (paths.length < 100) {
    check(
      "builder's pending count is its list's length",
      (await status("builder")).pending === paths.length,
    );
  }
  // The list holds at most 100 notes, so the count is checked by difference (#167). The notes'
  // token is new on each run and outside the run's mark, so they stay out of its searches.
  const token = `zqpend${RUN}`;
  let before = null;
  await until(60, async () => {
    before = (await status("builder")).pending;
    return typeof before === "number";
  });
  console.log(`info builder's pending count: ${before}`);
  const fresh = [];
  for (const n of [1, 2]) {
    const written = await answered("builder", "/v1/write", {
      source: "agent",
      kind: "note",
      evidence: `e2e:${RUN}:pendente`,
      title: `${token} ${n}`,
      body: `${token} ${n}`,
    });
    if (written.ok === true && written.action === "written") fresh.push(written.path);
  }
  let after = null;
  const rose =
    typeof before === "number" &&
    (await until(30, async () => {
      after = (await status("builder")).pending;
      return after === before + 2;
    }));
  const now = await answered("builder", "/v1/pending", {});
  const listedNow = Array.isArray(now.notes) ? now.notes.map((note) => note.path) : [];
  const ok = fresh.length === 2 && rose && fresh.every((path) => listedNow.includes(path));
  if (!ok) console.log(`info after: ${after}, written: ${fresh.length}`);
  check("builder's pending count rises by its two new notes", ok);
  // Step 6 pushes the owner's "yes" to GitHub, and a commit at the same time would get a 409.
  check(
    "builder's new pending notes reach the vault",
    fresh.length === 2 && (await until(120, () => allInVault(fresh))),
  );
}

/** #115: a note the owner pushes with conflict markers counts as held, and shows in the core. */
async function heldShows() {
  const written = await call("reader", "/v1/write", {
    source: "agent",
    evidence: `e2e:${RUN}:retida`,
    title: `${MARK} retida`,
    body: "Linha A sintética.\n\nLinha B sintética.",
    kind: "note",
  });
  const path = written.json?.path ?? "";
  check("reader writes a note to hold", written.json?.ok === true && path !== "");
  if (path === "" || !(await until(120, () => inVault(path)))) {
    check("the note to hold reaches GitHub", false);
    return;
  }
  const before = (await status("reader")).held;
  const clean = await vaultFile(path);
  const marked = clean.text.replace(
    "Linha B sintética.",
    "<<<<<<< HEAD\nLinha B, uma.\n=======\nLinha B, outra.\n>>>>>>> e2e",
  );
  await putFile(path, marked, clean.sha, "E2E: a note with conflict markers");
  try {
    const shown = await until(120, async () => {
      if ((await status("reader")).held !== before + 1) return false;
      const core = await answered("reader", "/v1/core", {});
      const id = /^<memory-([0-9a-f]{16}) /.exec(core.text ?? "")?.[1];
      const line = (core.text ?? "").split("\n")[1] ?? "";
      return (
        line.startsWith("zikaron:") &&
        line.includes("held by a conflict") &&
        line.endsWith(`[${id}]`)
      );
    });
    check("a held note counts in the status and shows in the core's line", shown);
  } finally {
    const now = await vaultFile(path);
    await putFile(path, clean.text, now.sha, "E2E: the note without markers");
  }
  check(
    "the held count goes back once the owner pushes the note without markers",
    await until(120, async () => (await status("reader")).held === before),
  );
}

/** #115: a write the owner's overlapping edit beats counts as lost for its writer. */
async function lostShows() {
  const before = (await status("other")).lost.ownerWon;
  for (const attempt of [1, 2]) {
    const title = `${MARK} perdida ${attempt}`;
    const body = "Linha A sintética.\n\nLinha E sintética.";
    const first = await call("other", "/v1/write", {
      source: "agent",
      evidence: `e2e:${RUN}:perdida`,
      title,
      body,
      kind: "note",
    });
    const path = first.json?.path ?? "";
    if (path === "" || !(await until(120, () => inVault(path)))) {
      check("the note to lose reaches GitHub", false);
      return;
    }
    const committed = await vaultFile(path);
    const second = await call("other", "/v1/write", {
      source: "agent",
      evidence: `e2e:${RUN}:perdida`,
      title,
      body: body.replace("Linha E sintética.", "Linha E, revista."),
      kind: "note",
      path,
      version: first.json.version,
    });
    if (second.json?.ok !== true) {
      check("other rewrites the note to lose", false);
      return;
    }
    // The owner's edit over the same lines, `updated` included, on the first version.
    const owners = committed.text
      .replace(/^updated: .*$/m, "updated: 2026-12-01T00:00:00.000Z")
      .replace("Linha E sintética.", "Linha E, do dono.");
    if ((await putFile(path, owners, committed.sha, "E2E: the owner's edit")) === 409) continue;
    check(
      "a lost write shows up in the status",
      await until(60, async () => (await status("other")).lost.ownerWon === before + 1),
    );
    return;
  }
  check("a lost write shows up in the status: not proven, the commit came first", false);
}

/** A new note's answer: whether it went in, and the paths and the text of its similar notes. */
const similarOf = (answer) => ({
  path: answer.path ?? "",
  written: answer.ok === true && answer.action === "written",
  paths: answer.similar?.paths ?? [],
  text: answer.similar?.text ?? "",
});

/** memory_write's text: a `Written:` line, then the similar notes in one block that names `path`. */
function listsInOneBlock(text, path) {
  const after = text.split("Similar notes you can see.")[1] ?? "";
  return (
    text.split("\n")[0].startsWith("Written: ") &&
    (after.match(/<memory-[0-9a-f]{16} /g) ?? []).length === 1 &&
    path !== "" &&
    after.includes(path)
  );
}

/**
 * Whether every one of these notes reached the vault on GitHub. The server commits the queue on its
 * own, and a later step that commits on GitHub at the same time would get a 409.
 */
const allInVault = async (paths) => {
  for (const path of paths) if (path === "" || !(await inVault(path))) return false;
  return true;
};

/**
 * #114: a new note's answer lists the similar notes its writer sees, inside the fence, and never
 * one it can't see. Its outside note is confirmed by no step, so builder and other never see it.
 */
/** A signal on a note (#112): other's own note takes one, and a missing path is not_found. */
async function feedbackCheck() {
  const written = await answered("other", "/v1/write", {
    source: "agent",
    kind: "note",
    evidence: `e2e:${RUN}:retorno`,
    title: `${MARK} retorno`,
    body: "Nota sintética para o retorno.",
  });
  const path = written.path ?? "";
  check("other writes a note to send a signal on", written.ok === true && path !== "");
  if (path === "") return;
  const sent = await answered("other", "/v1/feedback", { path, signal: "helpful" });
  check("other sends a signal on its note", sent.ok === true && sent.version === written.version);
  const missing = await answered("other", "/v1/feedback", {
    path: `memory/notes/e2e-${RUN}-nao-existe.md`,
    signal: "wrong",
  });
  check("a signal on a missing note answers not_found", missing.reason === "not_found");
  // The next steps commit on GitHub: a commit at the same time would get a 409.
  check("the note sent a signal on reaches the vault", await until(120, () => inVault(path)));
}

/**
 * A question about the past (#110, #165), which only an exposed reader asks. The instants come
 * from the server's clock, through the `date` header, which has whole seconds: the two waits of
 * 3 s put the instant strictly between the two versions, with 2 s of margin for the header's
 * rounding and the clocks' skew.
 */
async function pastCheck() {
  const first = await answered("other", "/v1/write", {
    source: "agent",
    kind: "note",
    evidence: `e2e:${RUN}:passado`,
    title: `${MARK} passado`,
    body: "A padaria sintética abre às seis.",
  });
  const path = first.path ?? "";
  check("other writes a note to read in the past", first.ok === true && path !== "");
  if (path === "") return;
  await sleep(3_000);
  const clock = await call("other", "/v1/status", {});
  const at = Date.parse(clock.date ?? "");
  check("the server's clock answers", Number.isFinite(at));
  if (!Number.isFinite(at)) return;
  await sleep(3_000);
  const second = await answered("other", "/v1/write", {
    source: "agent",
    kind: "note",
    evidence: `e2e:${RUN}:passado`,
    title: `${MARK} passado`,
    path,
    version: first.version,
    body: "A padaria sintética abre às sete.",
  });
  check("other writes a new version", second.ok === true);
  const then = await answered("reader", "/v1/read", { path, asOf: new Date(at).toISOString() });
  check(
    "the read of the past gives the version from before",
    then.ok === true &&
      then.version === null &&
      typeof then.text === "string" &&
      then.text.includes("abre às seis"),
  );
  const old = await answered("reader", "/v1/read", {
    path,
    asOf: new Date(at - 8 * 86_400_000).toISOString(),
  });
  check("a read older than 7 days answers before_history", old.reason === "before_history");
  const future = await call("reader", "/v1/read", {
    path,
    asOf: new Date(at + 86_400_000).toISOString(),
  });
  check(
    "a read in the future is invalid",
    future.status === 400 && future.json?.reason === "invalid",
  );
  const missing = `memory/notes/nao-existe-${RUN}.md`;
  for (const client of ["builder", "other"]) {
    const answers = [
      await call(client, "/v1/read", { path, asOf: new Date(at).toISOString() }),
      await call(client, "/v1/read", { path: missing, asOf: new Date(at).toISOString() }),
      await call(client, "/v1/search", {
        query: `${MARK} passado`,
        asOf: new Date(at).toISOString(),
      }),
    ];
    check(
      `${client} is refused a question about the past`,
      answers.every(
        (answer) => answer.status === 200 && answer.json?.reason === "as_of_not_allowed",
      ),
    );
  }
  // The next steps commit on GitHub: a commit at the same time would get a 409.
  check("the note of the past reaches the vault", await until(120, () => inVault(path)));
}

async function sectionEdit() {
  const written = await answered("other", "/v1/write", {
    source: "agent",
    kind: "note",
    evidence: `e2e:${RUN}:secao`,
    title: `${MARK} seção`,
    body: "Nota sintética.\n\n## Antes\nTexto sintético.",
  });
  const path = written.path ?? "";
  check("other writes a note to edit by section", written.ok === true && path !== "");
  if (path === "") return;
  const added = await answered("other", "/v1/edit", {
    path,
    version: written.version,
    edit: "add_section",
    heading: "## Depois",
    text: "Texto sintético novo.",
  });
  check("other adds a section to its note", added.ok === true && added.action === "written");
  const read = await answered("other", "/v1/read", { path });
  check(
    "the read shows the new section",
    typeof read.text === "string" &&
      read.text.includes("## Depois") &&
      read.text.includes("Texto sintético novo."),
  );
  const old = await answered("other", "/v1/edit", {
    path,
    version: written.version,
    edit: "append",
    text: "Linha sintética.",
  });
  check("an edit from an old version answers changed", old.reason === "changed");
  // The next steps commit on GitHub: a commit at the same time would get a 409.
  check(
    "the edited note reaches the vault",
    await until(
      120,
      async () =>
        (await inVault(path)) && (await vaultFile(path)).text.includes("Texto sintético novo."),
    ),
  );
}

async function similarNotesCheck() {
  const entities = [`${MARK} entidade`];
  const outside = await answered("reader", "/v1/write", {
    source: "external",
    kind: "note",
    title: `${MARK} parecida`,
    body: "Nota sintética de fora.",
    entities,
  });
  const outsidePath = outside.path ?? "";
  if (outsidePath === "" || !(await seen("reader", outsidePath))) {
    check("reader writes and reads an outside note to be similar", false);
    return;
  }
  const control = similarOf(
    await answered("reader", "/v1/write", {
      source: "agent",
      kind: "note",
      title: `${MARK} parecida R`,
      body: "Nota sintética do reader.",
      entities,
    }),
  );
  check(
    "reader's similar notes name the outside note",
    control.written && control.paths.includes(outsidePath),
  );
  const built = await answered("builder", "/v1/write", {
    source: "agent",
    kind: "note",
    title: `${MARK} parecida B`,
    body: "Nota sintética do builder.",
    entities,
  });
  const builderPath = built.path ?? "";
  const builders = similarOf(built);
  check(
    "builder's similar notes never name the outside note",
    builders.written &&
      !builders.paths.includes(outsidePath) &&
      !builders.text.includes(outsidePath),
  );
  const text = await mcpWriteText("other", {
    source: "agent",
    kind: "note",
    title: `${MARK} parecida C`,
    body: "Nota sintética do other.",
    entities,
  });
  check(
    "other's similar notes name builder's note inside the fence, and not the outside note",
    text.includes("Similar notes you can see.") &&
      listsInOneBlock(text, builderPath) &&
      !text.includes(outsidePath),
  );
  const otherPath = /^Written: (\S+),/.exec(text)?.[1] ?? "";
  const paths = [outsidePath, control.path, builderPath, otherPath];
  check("the similar notes' writes reach the vault", await until(120, () => allInVault(paths)));
}

async function rebuilt() {
  const ready = await until(300, async () => {
    const result = await call("reader", "/v1/search", { query: MARK, k: 1 });
    return result.json?.reason !== "rebuilding";
  });
  check("the memory leaves `rebuilding` within 5 minutes", ready);
}

/**
 * #103: an alias the owner gives a note in the vault finds it, and an agent's write that names a
 * note's other names is refused. It pushes to the vault, so it runs last.
 */
async function aliases() {
  // A token new on each run, which neither the note's title nor its body holds.
  const alias = `zqalias${RUN}`;
  const path = `memory/notes/e2e-alias-${RUN}.md`;
  const text = `---\naliases: [${alias}]\n---\n\n# ${MARK} apelido\n\nNota sintética achada pelo apelido.\n`;
  await github("PUT", `contents/${path}`, {
    message: "E2E: a note with an alias",
    content: Buffer.from(text, "utf8").toString("base64"),
  });
  const found = await until(120, async () => {
    const json = await answered("reader", "/v1/search", { query: alias, k: 10 });
    return (
      json.ok === true && Array.isArray(json.notes) && json.notes.some((note) => note.path === path)
    );
  });
  check("reader finds a note by its alias", found);
  const refused = await call("reader", "/v1/write", {
    source: "agent",
    title: `${MARK} com apelidos`,
    body: "Nota sintética que tenta dar outro nome.",
    kind: "note",
    aliases: [alias],
  });
  check("a write that carries `aliases` is refused", refused.json?.reason === "aliases");
}

/** The path of the run's note with this title, as reader's search finds it, or "". */
async function titled(title) {
  const json = await answered("reader", "/v1/search", { query: title, k: 10 });
  if (json.ok !== true || !Array.isArray(json.notes)) throw new Error("/v1/search failed");
  return json.notes.find((note) => note.title === title)?.path ?? "";
}

/**
 * The check of a run after a recovery (#98): its three notes, by the rehearsal's table. `window`
 * is the database gone back to before the run, `present` the database back to the present. It
 * writes nothing.
 */
async function checkRun() {
  const outsidePath = await titled(`${MARK} pagina de fora`);
  const saidPath = await titled(`${MARK} dito pelo dono`);
  const ownersPath = `memory/notes/e2e-${RUN}-do-dono.md`;
  check("the run's outside note is found", outsidePath !== "");
  check("the run's note of what the owner said is found", saidPath !== "");
  // Without them, the table's checks would read an empty path.
  if (outsidePath === "" || saidPath === "") return;
  if (EXPECT === "window") {
    check("the outside note: reader reads it", await seen("reader", outsidePath));
    check("the outside note: builder does not", !(await seen("builder", outsidePath)));
    check("what the owner said: builder reads it", await seen("builder", saidPath));
    check("the owner's note: reader reads it", await seen("reader", ownersPath));
    check("the owner's note: builder does not recall it", !(await recalled("builder", ownersPath)));
  } else {
    check("the outside note: builder reads it", await seen("builder", outsidePath));
    check("what the owner said: builder reads it", await seen("builder", saidPath));
    check("the owner's note: builder recalls it", await recalled("builder", ownersPath));
  }
}

async function main() {
  if (CHECK !== undefined) {
    await checkRun();
    console.log(`\n${passed}/${passed + failures.length} passed (check ${RUN}, ${EXPECT})`);
    if (failures.length > 0) process.exitCode = 1;
    return;
  }
  // 1. Without a credential, the edge (or the Worker) refuses.
  const anonymous = await call(null, "/v1/pending", {});
  check("no credential: refused at the edge", [401, 302, 403].includes(anonymous.status));

  // 1a. A rebuild after a new schema (#103) has ended.
  await rebuilt();

  // 1b. A note counts before its commit (#84), before any alarm of this run is due.
  await acceptedCountsAtOnce();

  // 2. reader writes an outside page and something the owner said.
  const outside = await call("reader", "/v1/write", {
    source: "external",
    evidence: `e2e:${RUN}:pagina`,
    title: `${MARK} pagina de fora`,
    body: "Conteúdo sintético lido de uma página de teste.",
    kind: "note",
  });
  check("reader writes an outside note", outside.json?.ok === true);
  const said = await call("reader", "/v1/write", {
    source: "owner",
    evidence: `e2e:${RUN}:mensagem`,
    title: `${MARK} dito pelo dono`,
    body: "O dono disse uma preferência sintética.",
    kind: "preference",
  });
  check("reader writes what the owner said", said.json?.ok === true);
  const outsidePath = outside.json?.path ?? "";
  const saidPath = said.json?.path ?? "";

  // 2a. The status (#115, #167): it answers, builder's count leaves the outside note out, and rises by builder's new notes.
  await statusAnswers(outsidePath);

  // 3. A scheduled-routine context does not write.
  const cron = await call("reader", "/v1/write", {
    source: "owner",
    context: "cron",
    title: `${MARK} da rotina`,
    body: "Não deveria entrar.",
    kind: "note",
  });
  check("a scheduled routine does not write", cron.json?.reason === "cron");

  // 4. After the commit, reader sees both.
  check(
    "reader sees both after the commit",
    await until(
      90,
      async () =>
        (await seen("reader", outsidePath)) &&
        (await seen("reader", saidPath)) &&
        (await inVault(outsidePath)) &&
        (await inVault(saidPath)),
    ),
  );

  // 5. builder does not see the outside note on any path, and sees what the owner said.
  check("builder does not read the outside note", !(await seen("builder", outsidePath)));
  check(
    "builder does not find the outside note in search",
    !(await searched("builder", outsidePath)),
  );
  check(
    "builder does not get the outside note in recall",
    !(await recalled("builder", outsidePath)),
  );
  check(
    "builder does not see the outside note in pending",
    !(await pending("builder", outsidePath)),
  );
  check(
    "builder does not find the outside note over MCP",
    !(await mcpSearch("builder", outsidePath)),
  );
  check("reader finds the outside note in search", await searched("reader", outsidePath));
  check("reader finds the outside note over MCP", await mcpSearch("reader", outsidePath));
  check("reader sees the outside note in pending", await pending("reader", outsidePath));
  check("builder reads what the owner said", await seen("builder", saidPath));
  await claudeCode(saidPath, outsidePath);
  await modernEra(outsidePath);
  check("other does not see the outside note", !(await seen("other", outsidePath)));

  // 5a. The similar notes of a new note (#114).
  await similarNotesCheck();

  // 5b. A question about the past (#110).
  await pastCheck();

  // 5c. A section edit (#111).
  await sectionEdit();

  // 5d. A signal on a note (#112).
  await feedbackCheck();

  // 6. The owner confirms the outside note on GitHub, removing the review: pending.
  const file = await github("GET", `contents/${outsidePath}`);
  const text = Buffer.from(file.content, "base64").toString("utf8");
  const confirmed = text.replace(/^ {2}review: pending\n/m, "");
  check("the outside note was pending", confirmed !== text);
  await github("PUT", `contents/${outsidePath}`, {
    message: "E2E: o dono confirma uma nota",
    content: Buffer.from(confirmed, "utf8").toString("base64"),
    sha: file.sha,
  });
  check(
    'the "yes" in the vault shows it to builder',
    await until(120, () => seen("builder", outsidePath)),
  );

  // 7. A note written on GitHub reaches the recall through the webhook.
  const ownersPath = `memory/notes/e2e-${RUN}-do-dono.md`;
  await github("PUT", `contents/${ownersPath}`, {
    message: "E2E: o dono escreve uma nota",
    content: Buffer.from(
      `# ${MARK} do dono\n\nNota sintética escrita direto no GitHub.\n`,
      "utf8",
    ).toString("base64"),
  });
  check(
    "the owner's edit reaches builder's recall",
    await until(120, () => recalled("builder", ownersPath)),
  );

  await requestDoesNotChooseTheWriter();

  // 8. A secret in each format of Story 2.1 is redacted in a write; an ordinary line stays.
  const v = {
    gl: h(24),
    glRoute: h(9),
    pypi: h(60),
    ams: h(48),
    base: h(64),
    arrow: h(24),
    basic: h(24),
    json: h(24),
    header: h(24),
    sk: h(24),
    skRest: h(9),
    ghp: h(24),
    ghpRest: h(9),
  };
  const cases = [
    [`glpat-${v.gl}.${v.glRoute}`, v.gl, v.glRoute],
    [`pypi-AgE${v.pypi}`, v.pypi],
    [`ams_${v.ams}`, v.ams],
    [`secret_key_base: ${v.base}`, v.base],
    [`'token' => '${v.arrow}'`, v.arrow],
    [`{'Authorization': 'Basic ${v.basic}'}`, v.basic],
    [`{\\"password\\": \\"${v.json}\\"}`, v.json],
    [`X-Client-Secret: ${v.header}`, v.header],
    [`password: sk-${v.sk}.${v.skRest}`, v.sk, v.skRest],
    [`Bearer ghp_${v.ghp}~${v.ghpRest}`, v.ghp, v.ghpRest],
  ];
  const ordinary = "- O token expira em 24 horas.";
  const secrets = await call("reader", "/v1/write", {
    source: "owner",
    evidence: `e2e:${RUN}:segredos`,
    title: `${MARK} segredos sintéticos`,
    body: [...cases.map(([text], i) => `- case ${i + 1}: ${text}`), ordinary].join("\n"),
    kind: "note",
  });
  check("reader writes a note with synthetic secrets", secrets.json?.ok === true);
  const secretsPath = secrets.json?.path ?? "";
  if (
    secretsPath &&
    (await until(
      90,
      async () => (await seen("reader", secretsPath)) && (await inVault(secretsPath)),
    ))
  ) {
    const written = Buffer.from(
      (await github("GET", `contents/${secretsPath}`)).content,
      "base64",
    ).toString("utf8");
    const lines = written.split("\n");
    cases.forEach(([, ...values], i) => {
      const line = lines.find((one) => one.startsWith(`- case ${i + 1}: `)) ?? "";
      check(
        `case ${i + 1} is redacted`,
        line.includes("[REDACTED:") && values.every((value) => !written.includes(value)),
      );
    });
    check("the ordinary line stays", lines.includes(ordinary));
  } else {
    check("reader sees the note with synthetic secrets after the commit", false);
  }

  // 8a. A held note and a lost write in the status (#115): they push to the vault.
  await heldShows();
  await lostShows();

  // 9. The aliases (#103): last, since it pushes to the vault.
  await aliases();

  console.log(`\n${passed}/${passed + failures.length} passed (run ${RUN})`);
  if (failures.length > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`error: ${error instanceof Error ? error.message : "unknown"}`);
  process.exitCode = 1;
});
