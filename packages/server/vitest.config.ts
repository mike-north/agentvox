import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // Gives the claude guard one shared parent directory and removes it when the run ends, and
    // bundles the server's entry points once per run for the tests that spawn them.
    globalSetup: ["test/support/claude-guard-global.ts", "test/support/server-build-global.ts"],
    // Fails any test that reaches the bridge's default port 7331; see scripts/bridge-guard.
    setupFiles: [
      // First: gives the file its own temp directory, before any setup file creates one.
      fileURLToPath(new URL("../../scripts/test-temp/vitest-setup.ts", import.meta.url)),
      fileURLToPath(new URL("../../scripts/bridge-guard/vitest-setup.ts", import.meta.url)),
      "test/support/isolate-home.ts",
      "test/support/no-real-claude.ts",
      // Stops every bridge a test started, after each test and whenever the worker stops.
      "test/support/reap-owned-children.ts",
    ],
  },
});
