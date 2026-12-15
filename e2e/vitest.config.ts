import { defineConfig } from "vitest/config";

// Every test talks to the deployed facilitator and testnet: allow for ledger closes (~5 s) and
// friendbot, and run in order, so one run's requests stay well under the facilitator's rate limits.
export default defineConfig({
  test: {
    include: ["test/**/*.e2e.test.ts"],
    testTimeout: 120_000,
    hookTimeout: 300_000,
    fileParallelism: false,
  },
});
