// The vault's measure of a rebuild in steps (#103): run with `bun run measure`, never in the suite,
// whose default include doesn't match `.measure.ts`. It syncs vaults of 10,000 notes, so it takes
// minutes.
import { defineConfig } from "vitest/config";
import base from "../../vitest.config.ts";

export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: ["test/measure/*.measure.ts"],
    testTimeout: 900_000,
    hookTimeout: 900_000,
    // The numbers are the measure's output: print them, though the test passes.
    silent: false,
    reporters: ["verbose"],
  },
});
