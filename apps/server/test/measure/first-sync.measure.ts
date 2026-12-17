// The vault's measure of its first sync through the GitHub backend (#169), on synthetic vaults of
// 1,000 and 10,000 notes: the real `GitHubVaultBackend` over a fake GitHub that answers at once. It
// prints the first request's wall time, the calls by kind and the snapshot's bytes, and asserts
// only that the sync worked: the verdict, with GitHub's latency, is in docs/production.md. Wall time
// in workerd, on the dev machine, stands in for CPU time on Cloudflare, as in #103.
import { runInDurableObject } from "cloudflare:test";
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
  const calls = { token: 0, repository: 0, ref: 0, tree: 0, graphql: 0 };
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
  const start = performance.now();
  await stub.read("README.md");
  const firstSyncMs = Math.round(performance.now() - start);
  const synced = await runInDurableObject(
    stub,
    (_instance, state) =>
      state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM files").one().n,
  );
  expect(synced).toBe(count + 1);
  return {
    notes: count,
    firstSyncMs,
    calls: { ...github.calls },
    snapshotBytes: Object.values(files).reduce((sum, text) => sum + bytes(text), 0),
  };
}

it("syncs 1,000 and 10,000 notes for the first time through the GitHub backend", async () => {
  for (const count of [1_000, 10_000]) {
    console.log("first sync (GitHub backend)", await firstSync(count));
  }
});
