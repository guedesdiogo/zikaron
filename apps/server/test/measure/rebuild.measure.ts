// The vault's measure of the rebuild in steps after a new schema (#103), on synthetic vaults of 1,000
// and 10,000 notes: they are synced from the fake backend, the index starts over, and the alarm runs
// until the rebuild ends. It prints counts and milliseconds only. Wall time in workerd, on the dev
// machine, stands in for CPU time on Cloudflare: an order of magnitude, not a bound. A loop of
// alarms has no scheduling delay, so the window in production may be longer.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { MemoryIndex, memoryPath } from "@zikaron/memory";
import { expect, it } from "vitest";
import { startIndexOver, vaultWith } from "../access.ts";

const SYLLABLES = ["ba", "ce", "di", "fo", "gu", "la", "me", "ni", "po", "ru", "sa", "te", "vi"];

/**
 * The corpus's seeded generator (`packages/memory/test/corpus/vault.ts`), so a count gives the same
 * vault as the index's measure: mulberry32, as in Kelpie's packages/memory/eval/generate.ts at
 * f033cf3 (MIT).
 */
function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * As the index's measure builds it: note i is a global note titled `Measure <i> <three words>`, with
 * 500 to 4,000 characters of words; one in ten has two aliases, one in five three entities.
 */
function syntheticVault(count: number): Record<string, string> {
  const random = mulberry32(count);
  const word = () =>
    Array.from(
      { length: 2 + Math.floor(random() * 3) },
      () => SYLLABLES[Math.floor(random() * SYLLABLES.length)],
    ).join("");
  const files: Record<string, string> = {};
  for (let i = 0; i < count; i += 1) {
    const title = `Measure ${i} ${word()} ${word()} ${word()}`;
    const length = 500 + Math.floor(random() * 3_500);
    let body = "";
    while (body.length < length) body += `${word()} `;
    const frontmatter = ["kind: note"];
    if (i % 10 === 0) frontmatter.push(`aliases: [${word()} ${i}, ${word()} ${i}]`);
    if (i % 5 === 0) frontmatter.push(`entities: [${word()}, ${word()}, ${word()}]`);
    files[memoryPath("global", "note", title)] =
      `---\n${frontmatter.join("\n")}\n---\n\n# ${title}\n\n${body.trim()}\n`;
  }
  return files;
}

async function measure(count: number) {
  const files = syntheticVault(count);
  vaultWith(files);
  const stub = env.VAULT.getByName(`measure-${count}`);
  const syncStart = performance.now();
  await stub.read("README.md");
  const sync = performance.now() - syncStart;
  await startIndexOver(stub);
  const rebuilding = () =>
    runInDurableObject(stub, (_instance, state) => new MemoryIndex(state.storage).rebuilding());
  let steps = 0;
  let total = 0;
  let slowest = 0;
  while (await rebuilding()) {
    const start = performance.now();
    const ran = await runDurableObjectAlarm(stub);
    const took = performance.now() - start;
    // The runtime may be firing the alarm a step set for now; `setup.ts` moves it on.
    if (!ran) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      continue;
    }
    steps += 1;
    total += took;
    slowest = Math.max(slowest, took);
  }
  const indexed = await runInDurableObject(
    stub,
    (_instance, state) => new MemoryIndex(state.storage).currentPaths().length,
  );
  expect(indexed).toBe(count);
  return {
    notes: count,
    firstSyncMs: Math.round(sync),
    steps,
    totalMs: Math.round(total),
    slowestStepMs: Math.round(slowest),
  };
}

it("rebuilds 1,000 and 10,000 notes in steps, within the plan's limits", async () => {
  for (const count of [1_000, 10_000]) {
    const result = await measure(count);
    console.log("rebuild in steps (vault)", result);
    expect(result.totalMs).toBeLessThan(5 * 60_000);
    expect(result.slowestStepMs).toBeLessThan(5_000);
  }
});
