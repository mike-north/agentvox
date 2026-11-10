import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // Tests that run `vox` as a subprocess several times take seconds on a loaded CI runner, where
    // each Node child also loads the bridge guard's preload; the default 5s left no margin.
    testTimeout: 15_000,
    // Fails any test that reaches the bridge's default port 7331; see scripts/bridge-guard.
    setupFiles: [fileURLToPath(new URL("../../scripts/bridge-guard/vitest-setup.ts", import.meta.url))],
  },
});
