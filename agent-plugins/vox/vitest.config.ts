/**
 * Node-based contract and transport tests for the plugin. Workspace package imports and real
 * HTTP listeners and child processes belong here rather than in the hooks engine's sandbox.
 * The engine runs the separate `*.test.ts(x)` suites against the plugin's actual hooks.
 */
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    root: import.meta.dirname,
    include: ["hooks/**/*.spec.ts", "scripts/**/*.spec.ts"],
    environment: "node",
    // Fails any test that reaches the bridge's default port 7331; see scripts/bridge-guard.
    setupFiles: [
      // Gives each file its own temp directory, removed when the file ends; see scripts/test-temp.
      fileURLToPath(new URL("../../scripts/test-temp/vitest-setup.ts", import.meta.url)),
      fileURLToPath(new URL("../../scripts/bridge-guard/vitest-setup.ts", import.meta.url)),
    ],
  },
});
