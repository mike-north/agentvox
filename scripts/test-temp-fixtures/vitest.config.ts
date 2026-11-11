/**
 * Runs the fixtures beside it under the real temp-scope setup, so `scripts/test-temp.test.ts` can
 * check, in a separate vitest process, how a file that leaves directories behind is judged.
 */
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    root: import.meta.dirname,
    include: ["*.fixture.ts"],
    environment: "node",
    setupFiles: [
      fileURLToPath(new URL("../test-temp/vitest-setup.ts", import.meta.url)),
      fileURLToPath(new URL("../bridge-guard/vitest-setup.ts", import.meta.url)),
    ],
  },
});
