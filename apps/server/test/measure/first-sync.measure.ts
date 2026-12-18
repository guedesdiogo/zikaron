// The vault's measure of its first sync in steps through the GitHub backend (#169, #173), on synthetic
// vaults of 1,000 and 10,000 notes: the real `GitHubVaultBackend` over a fake GitHub that answers at
// once. `syncNow()` lists the vault, and the alarm reads it in steps until `head` is set. It prints
// each phase's wall time and calls by kind, and asserts #173's numbers: the listing makes 4 REST
// calls and no GraphQL, each step at most 10 GraphQL calls, only the completing step a REST call
// (the branch's head), one step per 500 entries and one GraphQL call per 50, and the completing step
// takes under 15 s. Wall time in workerd, on the dev machine, stands in for CPU time on Cloudflare,
// as in #103; GitHub's latency is in docs/production.md.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { GitHubVaultBackend } from "@zikaron/vault";
import { expect, it } from "vitest";
import { replaceBackendForTesting } from "../../src/index.ts";
import { appKey, bytes, fakeGitHub, firstSyncInSteps, rest } from "./github.ts";
import { syntheticVault } from "./synthetic.ts";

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
  const { listing, listingMs, steps } = await firstSyncInSteps(stub, github.calls);
  const synced = await runInDurableObject(
    stub,
    (_instance, state) =>
      state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM files").one().n,
  );
  const entries = count + 1;
  expect(synced).toBe(entries);
  // The listing: the token, the repository, the branch's head and the tree.
  expect(listing).toEqual({ token: 1, repository: 1, ref: 1, compare: 0, tree: 1, graphql: 0 });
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
