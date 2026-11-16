/**
 * Node-based contract and transport tests for the agentvox plugin, run against the staged tree (the
 * plugin plus these tests; see scripts/stage.ts). Workspace package imports and real HTTP listeners
 * and child processes belong here rather than in the hooks engine's sandbox. The engine runs the
 * separate `*.test.ts(x)` suites against the plugin's actual hooks.
 */
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

import { PLUGIN_SOURCE, stagePlugin } from "./scripts/stage.ts";

export default defineConfig({
  test: {
    root: stagePlugin(),
    include: ["hooks/**/*.spec.ts", "scripts/**/*.spec.ts", "contributor/**/*.spec.ts"],
    environment: "node",
    // Specs that need the plugin exactly as installed (not the staged superset) read it from here.
    env: { VOX_PLUGIN_SOURCE: PLUGIN_SOURCE },
    // Fails any test that reaches the bridge's default port 7331; see scripts/bridge-guard.
    setupFiles: [
      // Gives each file its own temp directory, removed when the file ends; see scripts/test-temp.
      fileURLToPath(new URL("../../scripts/test-temp/vitest-setup.ts", import.meta.url)),
      fileURLToPath(new URL("../../scripts/bridge-guard/vitest-setup.ts", import.meta.url)),
    ],
  },
});
