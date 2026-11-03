// The plugin's vitest suite: only the contract pin test, which imports `@agtvox/contracts` and so
// cannot run under `claude plugin test` (that runner lets a test import only the plugin's own files
// and `claude-code`). Every other plugin test is a `*.test.ts(x)` the engine's runner runs.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { root: import.meta.dirname, include: ["hooks/**/*.spec.ts"], environment: "node" },
});
