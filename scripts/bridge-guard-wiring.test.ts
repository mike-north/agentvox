/**
 * Every vitest config in the workspace must arm the bridge guard, so a new package, or a config
 * rewritten without its `setupFiles`, cannot run tests that reach the default bridge port.
 *
 * @see ./bridge-guard/vitest-setup.ts
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");
const SETUP = "bridge-guard/vitest-setup.ts";

/** Every `vitest.config.*` under the workspace's package roots and `scripts/` (not node_modules, not fixtures). */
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
  const configs = vitestConfigs();

  it("includes every package and the scripts suite", () => {
    const relative = configs.map((c) => c.slice(ROOT.length + 1)).sort();
    expect(relative).toEqual(
      expect.arrayContaining([
        "agent-plugins/vox/vitest.config.ts",
        "packages/contracts/vitest.config.ts",
        "packages/server/vitest.config.ts",
        "scripts/vitest.config.ts",
      ]),
    );
  });

  it("has a root config whose projects cover every suite, so a bare vitest run loads their guards", () => {
    const root = readFileSync(join(ROOT, "vitest.config.ts"), "utf8");
    for (const project of ["packages/*", "agent-plugins/vox", "scripts"]) expect(root).toContain(`"${project}"`);
    expect(root).toContain("projects");
  });

  it.each(configs.map((c) => [c.slice(ROOT.length + 1), c] as const))("%s loads the bridge guard setup", (_name, path) => {
    expect(readFileSync(path, "utf8")).toContain(SETUP);
  });
});
