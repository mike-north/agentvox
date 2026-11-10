/**
 * Node-based contract and transport tests for the plugin. Workspace package imports and real
 * HTTP listeners and child processes belong here rather than in the hooks engine's sandbox.
 * The engine runs the separate `*.test.ts(x)` suites against the plugin's actual hooks.
 */
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { root: import.meta.dirname, include: ["hooks/**/*.spec.ts", "scripts/**/*.spec.ts"], environment: "node" },
});
