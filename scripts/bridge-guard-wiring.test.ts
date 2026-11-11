/**
 * Every vitest config in the workspace must arm the bridge guard, so a new package, or a config
 * rewritten without its `setupFiles`, cannot run tests that reach the default bridge port.
 *
 * @see ./bridge-guard/vitest-setup.ts
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");
const SETUP = "bridge-guard/vitest-setup.ts";

/** Every `vitest.config.*` under the workspace's package roots and `scripts/` (not node_modules, not fixtures). */
function vitestConfigs(): string[] {
  const found: string[] = [];
  const visit = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === "dist" || name === ".git" || name === ".stage") continue;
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
        "packages/plugin-tests/vitest.config.ts",
        "packages/contracts/vitest.config.ts",
        "packages/server/vitest.config.ts",
        "scripts/vitest.config.ts",
      ]),
    );
  });

  it("has a root config whose projects cover every suite, so a bare vitest run loads their guards", async () => {
    // Loaded by URL, not a typed import: the root config is outside this suite's tsconfig rootDir.
    const { default: root } = (await import(
      pathToFileURL(join(ROOT, "vitest.config.ts")).href
    )) as { default: { test?: { projects?: unknown } } };
    expect(root.test?.projects).toEqual(
      expect.arrayContaining(["packages/*", "scripts"]),
    );
  });

  it.each(configs.map((c) => [c.slice(ROOT.length + 1), c] as const))(
    "%s loads the bridge guard setup",
    (_name, path) => {
      expect(readFileSync(path, "utf8")).toContain(SETUP);
    },
  );
});
