// Test configuration for workspace-level tooling in scripts/ (release guards and similar). Package
// tests live with their packages and run through `pnpm -r test`; this config covers only scripts/.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { root: import.meta.dirname, include: ["**/*.test.ts"], environment: "node" },
});
