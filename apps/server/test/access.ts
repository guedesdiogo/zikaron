// The test Access: an RSA key generated here, the key fetch swapped for the test's, and service
// token JWTs issued for the synthetic Client IDs in vitest.config.ts. Nothing comes from outside.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { MemoryIndex } from "@zikaron/memory";
import { FakeVaultBackend } from "@zikaron/vault/fake";
import { expect } from "vitest";
import worker, { replaceBackendForTesting, replaceKeyFetcherForTesting } from "../src/index.ts";
import { VAULT_NAME, type VaultEnv } from "../src/vault.ts";

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

export const TEAM_DOMAIN = "https://time-teste.cloudflareaccess.com";
export const AUD = "aud-teste";
export const URL_BASE = "https://zikaron.test";
/** The operator's application and login in vitest.config.ts (#98). */
export const OPERATOR_AUD = "aud-operador-teste";
export const OPERATOR = "operadora@exemplo.test";

/** The service token Client ID of each client in the test configuration. */
export const IDS = {
  reader: "id-do-reader.access",
  builder: "id-do-builder.access",
  "claude-code": "id-do-claude-code.access",
  other: "id-do-other.access",
} as const;
export type ClientName = keyof typeof IDS;

const encoder = new TextEncoder();
const base64Url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const jsonPart = (value: unknown) => base64Url(encoder.encode(JSON.stringify(value)));

let pair: CryptoKeyPair | undefined;

async function signingPair(): Promise<CryptoKeyPair> {
  pair ??= (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  return pair;
}

/** Puts the test's public key in place of the team's keys. `setup.ts` undoes it after each test. */
export async function useAccess(): Promise<void> {
  const jwk = (await crypto.subtle.exportKey("jwk", (await signingPair()).publicKey)) as JsonWebKey;
  replaceKeyFetcherForTesting(async (url) => {
    expect(url).toBe(`${TEAM_DOMAIN}/cdn-cgi/access/certs`);
    const key = { ...jwk, kid: "k1", kty: "RSA", alg: "RS256" };
    return { keys: [key] };
  });
}

/** An Access service token JWT for a Client ID, valid now. */
export async function tokenFor(clientId: string): Promise<string> {
  return signed({ aud: [AUD], sub: "", common_name: clientId });
}

/** An Access login JWT for a person, valid now: an `email`, and no `common_name`. */
export async function personToken(email: string, aud = OPERATOR_AUD): Promise<string> {
  return signed({ aud: [aud], sub: "pessoa-teste", email });
}

/** A JWT the test team signs, of type `app`, valid for an hour unless `claims` says otherwise. */
export async function signed(claims: Record<string, unknown>): Promise<string> {
  const seconds = Math.floor(Date.now() / 1000);
  const header = jsonPart({ alg: "RS256", kid: "k1", typ: "JWT" });
  const payload = jsonPart({
    type: "app",
    iss: TEAM_DOMAIN,
    iat: seconds - 10,
    exp: seconds + 3600,
    ...claims,
  });
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    (await signingPair()).privateKey,
    encoder.encode(`${header}.${payload}`),
  );
  return `${header}.${payload}.${base64Url(new Uint8Array(signature))}`;
}

/** A request to the Worker, as Access delivers it: with the client's JWT, or with none. */
export async function send(
  client: ClientName | null,
  path: string,
  init: { method?: string; body?: string | undefined; headers?: Record<string, string> } = {},
  workerEnv: VaultEnv = env,
): Promise<Response> {
  const headers: Record<string, string> = { "Content-Type": "application/json", ...init.headers };
  if (client !== null) headers["Cf-Access-Jwt-Assertion"] = await tokenFor(IDS[client]);
  const request = new IncomingRequest(`${URL_BASE}${path}`, {
    method: init.method ?? "POST",
    headers,
    ...(init.body === undefined ? {} : { body: init.body }),
  });
  return worker.fetch(request, workerEnv);
}

/** A call to `/v1/<route>`: the status and the JSON body. */
export async function v1(
  client: ClientName,
  route: string,
  body: unknown = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await send(client, `/v1/${route}`, { body: JSON.stringify(body) });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

let rpcId = 0;

/** A JSON-RPC message to `/mcp`. */
export async function mcp(
  client: ClientName,
  message: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> | null }> {
  const response = await send(client, "/mcp", {
    body: JSON.stringify({ jsonrpc: "2.0", ...message }),
    headers: { Accept: "application/json, text/event-stream" },
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : (JSON.parse(text) as Record<string, unknown>),
  };
}

/** A tool over MCP: the result's text and whether it failed. */
export async function tool(
  client: ClientName,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ text: string; isError: boolean }> {
  rpcId += 1;
  const { status, body } = await mcp(client, {
    id: rpcId,
    method: "tools/call",
    params: { name, arguments: args },
  });
  expect(status).toBe(200);
  const result = body?.result as { content: { text: string }[]; isError?: boolean };
  return { text: result.content.map((part) => part.text).join("\n"), isError: !!result.isError };
}

/** The `_meta` of a 2026-07-28 request, as the SDKs send it. */
export const MODERN_META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "t", version: "0" },
};

/**
 * A 2026-07-28 request to `/mcp`: the status and the JSON body. It sends the headers and `_meta`
 * the SDKs send. `headers` replaces one of them by its exact name, and `null` removes it; `meta`
 * replaces `_meta`, and `null` sends none; `id: null` sends a notification.
 */
export async function modern(
  client: ClientName | null,
  method: string,
  params: Record<string, unknown> = {},
  options: {
    id?: string | number | null;
    headers?: Record<string, string | null>;
    meta?: Record<string, unknown> | null;
  } = {},
): Promise<{ status: number; body: Record<string, unknown> | null }> {
  rpcId += 1;
  const id = options.id === undefined ? rpcId : options.id;
  const headers: Record<string, string | null> = {
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
    ...(method === "tools/call" && typeof params.name === "string"
      ? { "Mcp-Name": params.name }
      : {}),
    ...options.headers,
  };
  const meta = options.meta === undefined ? MODERN_META : options.meta;
  const message = {
    jsonrpc: "2.0",
    ...(id === null ? {} : { id }),
    method,
    params: meta === null ? params : { ...params, _meta: meta },
  };
  const sent: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) if (value !== null) sent[name] = value;
  const response = await send(client, "/mcp", { body: JSON.stringify(message), headers: sent });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : (JSON.parse(text) as Record<string, unknown>),
  };
}

/** A tool in the 2026-07-28 era: the result's text and whether it failed, as `tool()` gives them. */
export async function modernTool(
  client: ClientName,
  name: string,
  args: Record<string, unknown> = {},
  meta: Record<string, unknown> = MODERN_META,
): Promise<{ text: string; isError: boolean }> {
  const { status, body } = await modern(client, "tools/call", { name, arguments: args }, { meta });
  expect(status).toBe(200);
  const result = body?.result as { content: { text: string }[]; isError?: boolean };
  return { text: result.content.map((part) => part.text).join("\n"), isError: !!result.isError };
}

/** A test vault with these files, behind the Worker. */
export function vaultWith(files: Record<string, string> = {}): FakeVaultBackend {
  const backend = new FakeVaultBackend({ "README.md": "# Vault", ...files });
  replaceBackendForTesting(backend);
  return backend;
}

/** Commits what is in the queue and syncs; reads already saw the writes (#84). */
export async function flush(): Promise<void> {
  await runDurableObjectAlarm(env.VAULT.getByName(VAULT_NAME));
}

/** The vault stub the routes use. */
export const vaultStub = () => env.VAULT.getByName(VAULT_NAME);

/**
 * The state a deploy of a new index schema leaves (#103): the index stored at schema 5, and a new
 * `MemoryIndex` over it, which drops the derived tables and sets the rebuild's mark. The index keeps
 * nothing in memory but its work queue, so the vault's own instance sees the same index.
 */
export async function startIndexOver(stub: DurableObjectStub): Promise<void> {
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec("UPDATE meta SET value = '5' WHERE key = 'schema_version'");
    new MemoryIndex(state.storage);
  });
}

/**
 * Runs a vault's alarm once. A rebuild's step sets the next one for now, and the runtime may be
 * firing it, which `setup.ts` moves an hour on: until then there is no alarm to run, so wait.
 */
export async function runAlarm(stub: DurableObjectStub): Promise<void> {
  for (let tries = 0; tries < 100; tries += 1) {
    if (await runDurableObjectAlarm(stub)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("no alarm to run");
}
