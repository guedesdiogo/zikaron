// The Claude Code hooks of Zikaron: `core` at SessionStart asks `/v1/core`, and `recall` at
// UserPromptSubmit asks `/v1/recall` with the prompt. The server's block goes to the model
// unchanged; anything else leaves the session or the prompt without memory, and the failure line
// says so. It imports nothing, from Node or from the server, so the server's tests load it too.

export type Env = Record<string, string | undefined>;

/** The server's MAX_QUESTION_CHARS: it reads no further. */
export const QUESTION_CHARS = 2_000;
/** Claude Code's cap on additionalContext: past it, the model sees only a path and a preview. */
export const MAX_CONTEXT_CHARS = 10_000;
/** The client's cap on a budget: at 4 characters a token, it stays under MAX_CONTEXT_CHARS. */
export const MAX_BUDGET_TOKENS = 2_000;
const BUDGET_TOKENS = 1_000;

type Event = {
  hookEventName: string;
  route: string;
  budget: string;
  timeoutMs: number;
  line: string;
};

const EVENTS: Record<"core" | "recall", Event> = {
  core: {
    hookEventName: "SessionStart",
    route: "/v1/core",
    budget: "ZIKARON_CORE_TOKENS",
    // The first call may wake the vault's Durable Object, which may catch up its index.
    timeoutMs: 4_000,
    line: "Zikaron: this session has no memory",
  },
  recall: {
    hookEventName: "UserPromptSubmit",
    route: "/v1/recall",
    budget: "ZIKARON_RECALL_TOKENS",
    // Every prompt waits for it.
    timeoutMs: 3_000,
    line: "Zikaron: no memory for this prompt",
  },
};

/** The server's statuses (#119) that are failures: each is the failure line's code. */
export const FAILURE_STATUSES: ReadonlySet<string> = new Set([
  "unauthorized",
  "vault_off",
  "unavailable",
]);
/** And the ones that keep the answer: the memory answered, or chose not to search. */
export const QUIET_STATUSES: ReadonlySet<string> = new Set([
  "ok",
  "nothing_to_search",
  "no_budget",
]);

/** The server's MAX_RECALL_EXCLUDE: the versions a recall may leave out (#124). */
export const MAX_EXCLUDE = 100;

/**
 * The versions each session was already given (#124), kept by the caller: cli.ts keeps them in a
 * file, and NO_STORE keeps nothing. A failure of the store never costs the memory.
 */
export interface Store {
  read(session: string): Promise<string[]>;
  add(session: string, versions: readonly string[]): Promise<void>;
  reset(session: string): Promise<void>;
}

export const NO_STORE: Store = {
  read: async () => [],
  add: async () => {},
  reset: async () => {},
};

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const BUDGET = /^[1-9][0-9]{0,3}$/;
const OPEN = /^<memory-([0-9a-f]{16})[ >]/;
const VERSION = /^[0-9a-f]{12}$/;
/** The SessionStart sources whose conversation no longer holds the earlier recalls. */
const STARTS_OVER = new Set(["clear", "compact"]);

/** Why the hook brings no memory: the code its failure line carries. */
class Failure extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

/**
 * argv: the event (`core` or `recall`), then the Worker's address.
 * The text to print: one JSON line, or "" for nothing. It never throws.
 */
export async function run(
  argv: readonly string[],
  stdin: string,
  env: Env,
  fetchFn: typeof fetch,
  store: Store = NO_STORE,
): Promise<string> {
  const name = argv[0];
  if (name !== "core" && name !== "recall") {
    return JSON.stringify({ systemMessage: "Zikaron: no memory (internal)." });
  }
  const event = EVENTS[name];
  try {
    const block = await memory(name, argv[1], stdin, env, fetchFn, store);
    if (block === "") return "";
    return JSON.stringify({
      hookSpecificOutput: { hookEventName: event.hookEventName, additionalContext: block },
    });
  } catch (error) {
    const line = `${event.line} (${error instanceof Failure ? error.code : "internal"}).`;
    return JSON.stringify({
      systemMessage: line,
      hookSpecificOutput: { hookEventName: event.hookEventName, additionalContext: line },
    });
  }
}

/** Whether a text is one whole fenced block of the server. What is inside is not read. */
export function isServerBlock(text: string): boolean {
  const id = OPEN.exec(text)?.[1];
  return id !== undefined && text.trimEnd().endsWith(`</memory-${id}>`);
}

/** The event's block, or "" when there is nothing to add. A Failure says why there is none. */
async function memory(
  name: "core" | "recall",
  address: string | undefined,
  stdin: string,
  env: Env,
  fetchFn: typeof fetch,
  store: Store,
): Promise<string> {
  const event = EVENTS[name];
  const body: Record<string, unknown> = {};
  if (name === "recall") {
    // The prompt is checked before the settings, so a slash command never leaves the computer.
    const prompt = promptOf(stdin);
    const trimmed = prompt.trim();
    if (trimmed === "" || trimmed.startsWith("/")) return "";
    body.question = prompt.slice(0, QUESTION_CHARS);
  }
  const { url, headers } = target(event.route, address, env);
  body.budgetTokens = budgetOf(env[event.budget]);
  const { session, source } = sessionOf(stdin);
  if (session !== "" && name === "core" && STARTS_OVER.has(source)) {
    await store.reset(session).catch(() => undefined);
  }
  if (session !== "" && name === "recall") {
    const known = (await store.read(session).catch(() => [])).slice(-MAX_EXCLUDE);
    if (known.length > 0) body.exclude = known;
  }
  const answer = await post(url, headers, body, event.timeoutMs, fetchFn);
  const { block, versions } = blockOf(answer);
  if (session !== "" && versions.length > 0) {
    await store.add(session, versions).catch(() => undefined);
  }
  return block;
}

/** The session the hook's input names, and why it started; "" for each when it has none. */
function sessionOf(stdin: string): { session: string; source: string } {
  const input = parsed(stdin);
  const field = (key: string) => {
    const value =
      typeof input === "object" && input !== null ? (input as Record<string, unknown>)[key] : null;
    return typeof value === "string" ? value : "";
  };
  return { session: field("session_id"), source: field("source") };
}

/** The prompt in the hook's input, or "" when it has none. Input that is not JSON throws. */
function promptOf(stdin: string): string {
  const input: unknown = JSON.parse(stdin);
  const prompt =
    typeof input === "object" && input !== null ? (input as { prompt?: unknown }).prompt : null;
  return typeof prompt === "string" ? prompt : "";
}

/** Where the request goes, and the Access headers. */
function target(route: string, address: string | undefined, env: Env) {
  const id = env.ZIKARON_CLIENT_ID;
  const secret = env.ZIKARON_CLIENT_SECRET;
  if (!address || !id || !secret) throw new Failure("not_configured");
  if (!URL.canParse(address)) throw new Failure("bad_url");
  const base = new URL(address);
  const secure =
    base.protocol === "https:" || (base.protocol === "http:" && LOOPBACK.has(base.hostname));
  if (!secure || base.username !== "" || base.password !== "") throw new Failure("bad_url");
  return {
    url: new URL(route, base),
    headers: {
      "Content-Type": "application/json",
      "CF-Access-Client-Id": id,
      "CF-Access-Client-Secret": secret,
    },
  };
}

/** A budget from the environment: a whole number from 1 to MAX_BUDGET_TOKENS, else the default. */
function budgetOf(value: string | undefined): number {
  return value !== undefined && BUDGET.test(value) && Number(value) <= MAX_BUDGET_TOKENS
    ? Number(value)
    : BUDGET_TOKENS;
}

type Answer = { status: number; type: string; text: string };

/** The POST, with its body read under the same timeout. A thrown error is timeout or network. */
async function post(
  url: URL,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  timeoutMs: number,
  fetchFn: typeof fetch,
): Promise<Answer> {
  try {
    const response = await fetchFn(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      // Access's login page shows up as a 3xx, instead of being followed.
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const type = response.headers.get("content-type") ?? "";
    return { status: response.status, type, text: await response.text() };
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    throw new Failure(name === "TimeoutError" || name === "AbortError" ? "timeout" : "network");
  }
}

/**
 * The server's block from its answer, "" for an empty one, with the versions of its notes. Anything
 * else is a Failure.
 */
function blockOf(answer: Answer): { block: string; versions: string[] } {
  if (answer.status !== 200) throw new Failure(`http_${answer.status}`);
  if (!answer.type.includes("application/json")) throw new Failure("bad_answer");
  const { text, versions } = textOf(answer.text);
  if (text === "") return { block: "", versions: [] };
  // A block that Claude Code cut would lose its closing tag.
  if (text.length > MAX_CONTEXT_CHARS || !isServerBlock(text)) throw new Failure("bad_answer");
  return { block: text, versions };
}

/**
 * The `text` of the core's or the recall's JSON, which also has `tokens` and `paths`, and the
 * recall's `versions`, one per path (#124); a server before it sends none. Its `status` comes
 * first: a failure is the line's code, and a server before #119 sends none.
 */
function textOf(body: string): { text: string; versions: string[] } {
  const value = parsed(body) as {
    text?: unknown;
    tokens?: unknown;
    paths?: unknown;
    versions?: unknown;
    status?: unknown;
  } | null;
  const status = value?.status;
  if (status !== undefined) {
    if (typeof status === "string" && FAILURE_STATUSES.has(status)) throw new Failure(status);
    if (typeof status !== "string" || !QUIET_STATUSES.has(status)) throw new Failure("bad_answer");
  }
  if (
    typeof value?.text !== "string" ||
    typeof value.tokens !== "number" ||
    !Array.isArray(value.paths)
  ) {
    throw new Failure("bad_answer");
  }
  const versions = value.versions ?? [];
  // A bad version kept for the session would make each of its later recalls invalid.
  if (
    !Array.isArray(versions) ||
    (value.versions != null && versions.length !== value.paths.length) ||
    !versions.every((each) => typeof each === "string" && VERSION.test(each))
  ) {
    throw new Failure("bad_answer");
  }
  return { text: value.text, versions };
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
