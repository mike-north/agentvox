// Test configuration for workspace-level tooling in scripts/ (release guards and similar). Package
// tests live with their packages and run through `pnpm -r test`; this config covers only scripts/.
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    root: import.meta.dirname,
    include: ["**/*.test.ts"],
    environment: "node",
    // Fails any test that reaches the bridge's default port 7331; see bridge-guard/.
    setupFiles: [fileURLToPath(new URL("./bridge-guard/vitest-setup.ts", import.meta.url))],
  },
});
