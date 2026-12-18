// The vault's measure of a later snapshot (#175): a synthetic vault of 10,000 notes, first-synced
// through the real `GitHubVaultBackend` over the fake GitHub, then a rewritten history and one
// `syncNow()`. The snapshot reads only the blobs the working copy lacks: it prints each scenario's
// calls by kind and the sync's wall time, and asserts the GraphQL calls of the plan's table. The
// snapshot of a whole tree, before #175, made one GraphQL call per 50 entries.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { GitHubVaultBackend } from "@zikaron/vault";
import { expect, it } from "vitest";
import { replaceBackendForTesting } from "../../src/index.ts";
import { appKey, fakeGitHub, firstSyncInSteps, since } from "./github.ts";
import { syntheticVault } from "./synthetic.ts";

const EDIT = "\nMeasure edit.\n";

type Files = Record<string, string>;

async function laterSnapshot(scenario: string, rewritten: (files: Files) => Files) {
  const files: Files = { "README.md": "# Vault", ...syntheticVault(10_000) };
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
  const stub = env.VAULT.getByName(`later-snapshot-${scenario}`);
  await firstSyncInSteps(stub, github.calls);
  await github.rewrite(rewritten(files));
  const before = { ...github.calls };
  const start = performance.now();
  expect(await stub.syncNow()).toMatchObject({ ok: true });
  const syncMs = Math.round(performance.now() - start);
  const calls = since(github.calls, before);
  const entries = await runInDurableObject(
    stub,
    (_instance, state) =>
      state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM files").one().n,
  );
  const result = {
    scenario,
    entries,
    compare: calls.compare,
    tree: calls.tree,
    graphql: calls.graphql,
    syncMs,
  };
  console.log("later snapshot (GitHub backend)", result);
  return result;
}

/** The notes' paths, in `syntheticVault`'s order. */
const notesOf = (files: Files) => Object.keys(files).filter((path) => path !== "README.md");

it("erase: the first note erased and the next 100 edited read only the 100", async () => {
  const result = await laterSnapshot("erase", (files) => {
    const [, ...kept] = notesOf(files);
    const next: Files = { "README.md": files["README.md"] ?? "" };
    kept.forEach((path, at) => {
      next[path] = at < 100 ? `${files[path]}${EDIT}` : (files[path] ?? "");
    });
    return next;
  });
  expect(result).toMatchObject({ entries: 10_000, compare: 1, tree: 1, graphql: 2 });
});

it("move: every note moved to a folder of its own reads nothing", async () => {
  const result = await laterSnapshot("move", (files) => {
    const next: Files = { "README.md": files["README.md"] ?? "" };
    for (const path of notesOf(files)) {
      const at = path.lastIndexOf("/");
      next[`${path.slice(0, at)}/moved${path.slice(at)}`] = files[path] ?? "";
    }
    return next;
  });
  expect(result).toMatchObject({ entries: 10_001, compare: 1, tree: 1, graphql: 0 });
});

it("all: every note edited reads every note, and README.md is reused", async () => {
  const result = await laterSnapshot("all", (files) => {
    const next: Files = { "README.md": files["README.md"] ?? "" };
    for (const path of notesOf(files)) next[path] = `${files[path]}${EDIT}`;
    return next;
  });
  expect(result).toMatchObject({ entries: 10_001, compare: 1, tree: 1, graphql: 200 });
});
