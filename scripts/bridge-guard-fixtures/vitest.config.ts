/**
 * Runs the fixtures beside it under the real guard setup, so `scripts/bridge-guard.test.ts` can
 * check, in a separate vitest process, that a violation the test itself ignored still fails the run.
 */
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    root: import.meta.dirname,
    include: ["*.fixture.ts"],
    environment: "node",
    setupFiles: [
      fileURLToPath(new URL("../test-temp/vitest-setup.ts", import.meta.url)),
      fileURLToPath(new URL("../bridge-guard/vitest-setup.ts", import.meta.url)),
    ],
  },
});
