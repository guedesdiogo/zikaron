import { defineConfig } from "vitest/config";

// The client runs on Node, so its tests do too, without the Workers plugin.
export default defineConfig({
  test: {
    // CI fails below 80% on any of these metrics, in every workspace.
    coverage: {
      provider: "istanbul",
      include: ["src/**/*.ts"],
      reporter: ["text-summary", "json-summary"],
      thresholds: { statements: 80, branches: 80, functions: 80, lines: 80 },
    },
    // The timeout test waits for the client's own 3 s timeout.
    testTimeout: 10_000,
  },
});
