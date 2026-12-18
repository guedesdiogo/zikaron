// The vault's measure of the rebuild in steps after a new schema (#103), on synthetic vaults of 1,000
// and 10,000 notes: they are synced from the fake backend, the index starts over, and the alarm runs
// until the rebuild ends. It prints counts and milliseconds only. Wall time in workerd, on the dev
// machine, stands in for CPU time on Cloudflare: an order of magnitude, not a bound. A loop of
// alarms has no scheduling delay, so the window in production may be longer.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { MemoryIndex } from "@zikaron/memory";
import { expect, it } from "vitest";
import { startIndexOver, vaultWith } from "../access.ts";
import { syntheticVault } from "./synthetic.ts";

async function measure(count: number) {
  const files = syntheticVault(count);
  vaultWith(files);
  const stub = env.VAULT.getByName(`measure-${count}`);
  // The first sync, in steps (#173): `syncNow()` lists the vault, and the alarm reads it.
  const syncStart = performance.now();
  await stub.syncNow();
  const synced = () =>
    runInDurableObject(
      stub,
      (_instance, state) =>
        state.storage.sql.exec("SELECT 1 FROM state WHERE key = 'head'").toArray().length > 0,
    );
  while (!(await synced())) {
    if (!(await runDurableObjectAlarm(stub)))
      await new Promise((resolve) => setTimeout(resolve, 20));
  }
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
