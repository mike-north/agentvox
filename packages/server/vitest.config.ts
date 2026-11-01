import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // Tests import the relay workspace package from source so they never depend on its build output.
  resolve: { alias: { "@voice-claude/relay": fileURLToPath(new URL("../relay/src/index.ts", import.meta.url)) } },
  test: { include: ["test/**/*.test.ts"], environment: "node" },
});
