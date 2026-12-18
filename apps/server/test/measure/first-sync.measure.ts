// The vault's measure of its first sync in steps through the GitHub backend (#169, #173), on synthetic
// vaults of 1,000 and 10,000 notes: the real `GitHubVaultBackend` over a fake GitHub that answers at
// once. `syncNow()` lists the vault, and the alarm reads it in steps until `head` is set. It prints
// each phase's wall time and calls by kind, and asserts #173's numbers: the listing makes 4 REST
// calls and no GraphQL, each step at most 10 GraphQL calls, only the completing step a REST call
// (the branch's head), one step per 500 entries and one GraphQL call per 50, and the completing step
// takes under 15 s. Wall time in workerd, on the dev machine, stands in for CPU time on Cloudflare,
// as in #103; GitHub's latency is in docs/production.md.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { GitHubVaultBackend, gitBlobSha } from "@zikaron/vault";
import { expect, it } from "vitest";
import { replaceBackendForTesting } from "../../src/index.ts";
import { syntheticVault } from "./synthetic.ts";

const HEAD = "c".repeat(40);
const bytes = (text: string) => new TextEncoder().encode(text).length;

/**
 * A fresh RSA key as a PKCS#8 PEM, as `generateAppKey()` in `packages/vault/test/helpers.ts` makes
 * it; that file's `base64` is internal to the package, so the DER goes through `btoa` here.
 */
async function appKey(): Promise<string> {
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

/**
 * GitHub, for one commit of these files, as `fakeGitHub` in `packages/vault/test/github.test.ts`
 * answers it: the tree and every answer are built here, before the measure's timer starts.
 */
async function fakeGitHub(files: Record<string, string>) {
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
  const calls: Calls = { token: 0, repository: 0, ref: 0, tree: 0, graphql: 0 };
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
      return json(200, { object: { sha: HEAD } });
    }
    if (method === "GET" && path === `/repos/owner/vault/git/trees/${HEAD}?recursive=1`) {
      calls.tree += 1;
      return json(200, { sha: HEAD, truncated: false, tree });
    }
    if (method === "POST" && path === "/graphql") {
      calls.graphql += 1;
      const { variables } = JSON.parse(String(init?.body)) as {
        variables: Record<string, unknown>;
      };
      const repository: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(variables)) {
        if (!key.startsWith("e")) continue;
        repository[`f${key.slice(1)}`] = blobs.get(String(value).slice(`${HEAD}:`.length)) ?? null;
      }
      return json(200, { data: { repository } });
    }
    throw new Error(`unexpected ${method} ${path}`);
  };
  return { fetch, calls };
}

type Calls = { token: number; repository: number; ref: number; tree: number; graphql: number };

/** The calls made since `before`, by kind. */
function since(calls: Calls, before: Calls): Calls {
  return {
    token: calls.token - before.token,
    repository: calls.repository - before.repository,
    ref: calls.ref - before.ref,
    tree: calls.tree - before.tree,
    graphql: calls.graphql - before.graphql,
  };
}

const rest = (calls: Calls) => calls.token + calls.repository + calls.ref + calls.tree;

async function firstSync(count: number) {
  const files = { "README.md": "# Vault", ...syntheticVault(count) };
  const github = await fakeGitHub(files);
  const privateKey = await appKey();
  replaceBackendForTesting(
    new GitHubVaultBackend({
      appId: "1",
      installationId: "7",
      repository: "owner/vault",
      privateKey,
      fetch: github.fetch,
    }),
  );
  const stub = env.VAULT.getByName(`first-sync-${count}`);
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
  const listing = { ...github.calls };
  const steps: { ms: number; calls: Calls }[] = [];
  while ((await head()) === null) {
    const before = { ...github.calls };
    const stepStart = performance.now();
    const ran = await runDurableObjectAlarm(stub);
    const ms = performance.now() - stepStart;
    // The runtime may be firing the alarm a step set for now; `setup.ts` moves it on.
    if (!ran) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      continue;
    }
    steps.push({ ms, calls: since(github.calls, before) });
  }
  const synced = await runInDurableObject(
    stub,
    (_instance, state) =>
      state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM files").one().n,
  );
  const entries = count + 1;
  expect(synced).toBe(entries);
  // The listing: the token, the repository, the branch's head and the tree.
  expect(listing).toEqual({ token: 1, repository: 1, ref: 1, tree: 1, graphql: 0 });
  const completing = steps.at(-1);
  for (const step of steps) expect(step.calls.graphql).toBeLessThanOrEqual(10);
  for (const step of steps.slice(0, -1)) expect(rest(step.calls)).toBe(0);
  expect(completing?.calls).toMatchObject({ token: 0, repository: 0, ref: 1, tree: 0 });
  expect(steps).toHaveLength(Math.ceil(entries / 500));
  const graphql = steps.reduce((sum, step) => sum + step.calls.graphql, 0);
  expect(graphql).toBe(Math.ceil(entries / 50));
  expect(completing?.ms ?? Number.POSITIVE_INFINITY).toBeLessThan(15_000);
  return {
    notes: count,
    entries,
    listingMs,
    listingCalls: listing,
    steps: steps.length,
    graphql,
    slowestReadingStepMs: Math.round(Math.max(0, ...steps.slice(0, -1).map((step) => step.ms))),
    completingStepMs: Math.round(completing?.ms ?? 0),
    totalMs: Math.round(performance.now() - start),
    snapshotBytes: Object.values(files).reduce((sum, text) => sum + bytes(text), 0),
  };
}

it("syncs 1,000 and 10,000 notes for the first time in steps through the GitHub backend", async () => {
  for (const count of [1_000, 10_000]) {
    const result = await firstSync(count);
    console.log("first sync in steps (GitHub backend)", result);
    // #173's numbers for 10,001 entries.
    if (count === 10_000) expect([result.steps, result.graphql]).toEqual([21, 201]);
  }
});
