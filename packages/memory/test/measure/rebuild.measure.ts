// The index's measure of the rebuild after a new schema (#103), on synthetic vaults of 1,000 and
// 10,000 notes. It prints counts and milliseconds only. Wall time in workerd, on the dev machine,
// stands in for CPU time on Cloudflare: an order of magnitude, not a bound.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import {
  gitBlobShaSync,
  MemoryIndex,
  memoryPath,
  REBUILD_STEP_BYTES,
  REBUILD_STEP_FILES,
  rebuildBatch,
  type VaultChange,
} from "../../src/index.ts";
import { mulberry32 } from "../corpus/vault.ts";

const COMMITTED_AT = Date.parse("2026-12-16T12:00:00Z");
const SYLLABLES = ["ba", "ce", "di", "fo", "gu", "la", "me", "ni", "po", "ru", "sa", "te", "vi"];

type SizedChange = VaultChange & { bytes: number };

/** Note i: a global note titled `Measure <i> <three words>`, with 500 to 4,000 characters of words. */
function syntheticVault(count: number): SizedChange[] {
  const random = mulberry32(count);
  const word = () =>
    Array.from(
      { length: 2 + Math.floor(random() * 3) },
      () => SYLLABLES[Math.floor(random() * SYLLABLES.length)],
    ).join("");
  const encoder = new TextEncoder();
  const files: SizedChange[] = [];
  for (let i = 0; i < count; i += 1) {
    const title = `Measure ${i} ${word()} ${word()} ${word()}`;
    const length = 500 + Math.floor(random() * 3_500);
    let body = "";
    while (body.length < length) body += `${word()} `;
    const frontmatter = ["kind: note"];
    if (i % 10 === 0) frontmatter.push(`aliases: [${word()} ${i}, ${word()} ${i}]`);
    if (i % 5 === 0) frontmatter.push(`entities: [${word()}, ${word()}, ${word()}]`);
    const content = `---\n${frontmatter.join("\n")}\n---\n\n# ${title}\n\n${body.trim()}\n`;
    // As the vault takes it from `files.blob_sha`: computed before any timer.
    files.push({
      path: memoryPath("global", "note", title),
      content,
      blobSha: gitBlobShaSync(content),
      bytes: encoder.encode(content).length,
    });
  }
  return files.sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** Runs `run` against a fresh index in its own Durable Object. */
function withIndex<T>(name: string, run: (index: MemoryIndex) => Promise<T>): Promise<T> {
  return runInDurableObject(env.INDEX_HOST.getByName(name), (_instance, state) =>
    run(new MemoryIndex(state.storage)),
  );
}

/** The rebuild in steps: each step lists what is missing and applies the next batch. */
async function stepped(name: string, files: readonly SizedChange[]) {
  return withIndex(name, async (index) => {
    const limits = { files: REBUILD_STEP_FILES, bytes: REBUILD_STEP_BYTES };
    let steps = 0;
    let slowest = 0;
    const start = performance.now();
    for (;;) {
      const stepStart = performance.now();
      const held = new Set(index.currentPaths());
      const batch = rebuildBatch(
        files.filter((file) => !held.has(file.path)),
        limits,
      );
      if (batch.length === 0) break;
      steps += 1;
      await index.applyCommit({ sha: `step-${steps}`, committedAt: COMMITTED_AT, changes: batch });
      slowest = Math.max(slowest, performance.now() - stepStart);
    }
    const total = performance.now() - start;
    expect(index.currentPaths()).toHaveLength(files.length);
    return {
      notes: files.length,
      steps,
      totalMs: Math.round(total),
      slowestStepMs: Math.round(slowest),
    };
  });
}

it("measures the rebuild of 1,000 and 10,000 notes", async () => {
  const small = syntheticVault(1_000);
  const large = syntheticVault(10_000);
  const results: Record<string, unknown> = {
    stepped1000: await stepped("measure-stepped-1000", small),
    stepped10000: await stepped("measure-stepped-10000", large),
  };
  // One transaction: what `forget`, the first sync, the catch-up and a rollback to schema 5 do.
  results.oneTransactionMs = await withIndex("measure-one", async (index) => {
    const start = performance.now();
    await index.applyCommit({ sha: "one", committedAt: COMMITTED_AT, changes: large });
    return Math.round(performance.now() - start);
  });
  // The completion the erasure runs during a rebuild: half the notes are there already.
  results.completionMs = await withIndex("measure-completion", async (index) => {
    await index.applyCommit({
      sha: "half",
      committedAt: COMMITTED_AT,
      changes: large.slice(0, 5_000),
    });
    const start = performance.now();
    await index.applyCommit({ sha: "all", committedAt: COMMITTED_AT + 1, changes: large });
    return Math.round(performance.now() - start);
  });
  const oneTransaction = results.oneTransactionMs as number;
  results.erasureDuringRebuildMs =
    Math.max(results.completionMs as number, oneTransaction) + oneTransaction;
  console.log(`rebuild measure ${JSON.stringify(results)}`);
});
