/**
 * Every vitest config in the workspace must load the temp-scope setup, so a new package, or a
 * config rewritten without its `setupFiles`, cannot go back to leaving directories in the user's
 * temporary directory.
 *
 * @see ./test-temp/vitest-setup.ts
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");
const SETUP = "test-temp/vitest-setup.ts";

/** Every `vitest.config.*` under the workspace's package roots and `scripts/`. */
function vitestConfigs(): string[] {
  const found: string[] = [];
  const visit = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === "dist" || name === ".git") continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) visit(path);
      else if (/^vitest\.config\.[cm]?[jt]s$/.test(name)) found.push(path);
    }
  };
  for (const top of ["packages", "agent-plugins", "scripts"]) visit(join(ROOT, top));
  return found;
}

describe("vitest configs in the workspace", () => {
  it.each(vitestConfigs().map((c) => [c.slice(ROOT.length + 1), c] as const))("%s loads the temp scope setup", (_name, path) => {
    expect(readFileSync(path, "utf8")).toContain(SETUP);
  });
});
