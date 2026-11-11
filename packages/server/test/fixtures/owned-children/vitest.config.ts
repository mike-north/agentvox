/**
 * Runs the fixture beside it in a separate vitest process, under the bridge guard and the same
 * owned-children reaper as the server suite, so `test/support/owned-children.test.ts` can time
 * out, interrupt or kill that run and check that the bridge it started does not outlive it.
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
      fileURLToPath(new URL("../../support/reap-owned-children.ts", import.meta.url)),
    ],
  },
});
