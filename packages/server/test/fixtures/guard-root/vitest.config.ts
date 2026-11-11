/**
 * Runs the fixture beside it in a separate vitest process with the server suite's claude-guard
 * `globalSetup`, so `test/support/claude-guard-global.test.ts` can interrupt that run and check
 * the guard's per-run root is gone afterwards.
 */
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    root: import.meta.dirname,
    include: ["*.fixture.ts"],
    environment: "node",
    setupFiles: [
      fileURLToPath(new URL("../../../../../scripts/test-temp/vitest-setup.ts", import.meta.url)),
      fileURLToPath(new URL("../../../../../scripts/bridge-guard/vitest-setup.ts", import.meta.url)),
    ],
    globalSetup: [fileURLToPath(new URL("../../support/claude-guard-global.ts", import.meta.url))],
  },
});
