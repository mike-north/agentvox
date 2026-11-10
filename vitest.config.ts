// Root vitest entry: one project per workspace test suite, so a bare `vitest` run from the repo
// root loads each suite's own config, and with it that suite's bridge-guard setup. Run it through
// `pnpm vitest` (scripts/test-sandboxed.sh) so the kernel-level port rule applies as well.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: ["packages/*", "agent-plugins/vox", "scripts"],
  },
});
