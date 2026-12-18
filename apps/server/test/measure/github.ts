// The measures' fake GitHub (#169, #173, #175): the routes `GitHubVaultBackend` calls, answered at
// once from commits built before a measure's timer starts, and the first sync's loop of steps. Not a
// test file: the measure's config includes only `*.measure.ts`.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import type { env } from "cloudflare:workers";
import { gitBlobSha } from "@zikaron/vault";
import { expect } from "vitest";

/** The first commit's id; a rewrite's is its number, padded with `d`. */
const HEAD = "c".repeat(40);

export const bytes = (text: string) => new TextEncoder().encode(text).length;

/**
 * A fresh RSA key as a PKCS#8 PEM, as `generateAppKey()` in `packages/vault/test/helpers.ts` makes
 * it; that file's `base64` is internal to the package, so the DER goes through `btoa` here.
 */
export async function appKey(): Promise<string> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const der = new Uint8Array(
    (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
  );
  const lines = btoa(String.fromCharCode(...der)).match(/.{1,64}/g) ?? [];
  return `-----BEGIN PRIVATE KEY-----\n${lines.join("\n")}\n-----END PRIVATE KEY-----\n`;
}

export type Calls = {
  token: number;
  repository: number;
  ref: number;
  compare: number;
  tree: number;
  graphql: number;
};

/** A commit's tree and its blobs, as GitHub answers them. */
async function commitOf(files: Record<string, string>) {
  const tree = await Promise.all(
    Object.entries(files).map(async ([path, content]) => ({
      path,
      mode: "100644",
      type: "blob",
      sha: await gitBlobSha(content),
      size: bytes(content),
    })),
  );
  const blobs = new Map(
    Object.entries(files).map(([path, text]) => [
      path,
      { text, isTruncated: false, byteSize: bytes(text) },
    ]),
  );
  return { tree, blobs };
}

/**
 * GitHub, for one commit of these files, as `fakeGitHub` in `packages/vault/test/github.test.ts`
 * answers it. `rewrite` adds a commit that shares no history with the others and moves the branch
 * to it, as a force push does; the compare to it answers `diverged`.
 */
export async function fakeGitHub(files: Record<string, string>) {
  const commits = new Map([[HEAD, await commitOf(files)]]);
  let head = HEAD;
  let rewrites = 0;
  const calls: Calls = { token: 0, repository: 0, ref: 0, compare: 0, tree: 0, graphql: 0 };
  const json = (status: number, body: unknown) => Response.json(body, { status });
  const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const path = url.pathname + url.search;
    if (method === "POST" && path === "/app/installations/7/access_tokens") {
      calls.token += 1;
      return json(201, {
        token: "measure-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });
    }
    if (method === "GET" && path === "/repos/owner/vault") {
      calls.repository += 1;
      return json(200, { default_branch: "main" });
    }
    if (method === "GET" && path === "/repos/owner/vault/git/ref/heads/main") {
      calls.ref += 1;
      return json(200, { object: { sha: head } });
    }
    const to = /^\/repos\/owner\/vault\/compare\/\w{40}\.\.\.(\w{40})$/.exec(path)?.[1];
    if (method === "GET" && to !== undefined && to !== HEAD && commits.has(to)) {
      calls.compare += 1;
      return json(200, { status: "diverged" });
    }
    const listed = /^\/repos\/owner\/vault\/git\/trees\/(\w{40})\?recursive=1$/.exec(path);
    const commit = listed?.[1] === undefined ? undefined : commits.get(listed[1]);
    if (method === "GET" && commit !== undefined) {
      calls.tree += 1;
      return json(200, { sha: listed?.[1], truncated: false, tree: commit.tree });
    }
    if (method === "POST" && path === "/graphql") {
      calls.graphql += 1;
      const { variables } = JSON.parse(String(init?.body)) as {
        variables: Record<string, unknown>;
      };
      const repository: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(variables)) {
        if (!key.startsWith("e")) continue;
        const expression = String(value);
        const at = expression.indexOf(":");
        const blobs = commits.get(expression.slice(0, at))?.blobs;
        repository[`f${key.slice(1)}`] = blobs?.get(expression.slice(at + 1)) ?? null;
      }
      return json(200, { data: { repository } });
    }
    throw new Error(`unexpected ${method} ${path}`);
  };
  const rewrite = async (next: Record<string, string>): Promise<void> => {
    rewrites += 1;
    const id = String(rewrites).padStart(40, "d");
    commits.set(id, await commitOf(next));
    head = id;
  };
  return { fetch, calls, rewrite };
}

/** The calls made since `before`, by kind. */
export function since(calls: Calls, before: Calls): Calls {
  return {
    token: calls.token - before.token,
    repository: calls.repository - before.repository,
    ref: calls.ref - before.ref,
    compare: calls.compare - before.compare,
    tree: calls.tree - before.tree,
    graphql: calls.graphql - before.graphql,
  };
}

export const rest = (calls: Calls) =>
  calls.token + calls.repository + calls.ref + calls.compare + calls.tree;

type VaultStub = ReturnType<typeof env.VAULT.getByName>;

/**
 * The first sync in steps: `syncNow()` lists the vault, and the alarm reads it until `head` is set.
 * Gives the listing's calls and wall time, and each step's.
 */
export async function firstSyncInSteps(stub: VaultStub, calls: Calls) {
  const head = () =>
    runInDurableObject(
      stub,
      (_instance, state) =>
        state.storage.sql
          .exec<{ value: string }>("SELECT value FROM state WHERE key = 'head'")
          .toArray()[0]?.value ?? null,
    );
  const start = performance.now();
  expect(await stub.syncNow()).toEqual({ ok: false, reason: "rebuilding" });
  const listingMs = Math.round(performance.now() - start);
  const listing = { ...calls };
  const steps: { ms: number; calls: Calls }[] = [];
  while ((await head()) === null) {
    const before = { ...calls };
    const stepStart = performance.now();
    const ran = await runDurableObjectAlarm(stub);
    const ms = performance.now() - stepStart;
    // The runtime may be firing the alarm a step set for now; `setup.ts` moves it on.
    if (!ran) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      continue;
    }
    steps.push({ ms, calls: since(calls, before) });
  }
  return { listing, listingMs, steps };
}
