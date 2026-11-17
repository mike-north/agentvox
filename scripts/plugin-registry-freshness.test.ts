/**
 * The contributor check must reject stale generated registries with or without an inherited CI
 * environment, and accept them after regeneration. Exercise the package-defined command against
 * copies of the real plugin sources; only temporary copies may be built or made stale here.
 *
 * @see https://github.com/ai-plugin-marketplace/tools/blob/main/docs/specs/architecture.md
 *   (freshness validation; the installed core's pipeline/operations.js derives severity from CI)
 */
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** Source checkout for the fixture and its installed tooling; never a command's working directory. */
const REPO = resolve(import.meta.dirname, "..");
const AIPM_BIN = join(dirname(createRequire(import.meta.url).resolve("@ai-plugin-marketplace/cli/package.json")), "dist/bin.js");

/** Read the actual contributor command so changing its wiring changes the behavior under test. */
function checkCommand(): string {
  const pkg: unknown = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
  if (typeof pkg === "object" && pkg !== null && "scripts" in pkg) {
    const scripts = pkg.scripts;
    if (typeof scripts === "object" && scripts !== null && "check:plugins" in scripts && typeof scripts["check:plugins"] === "string") {
      return scripts["check:plugins"];
    }
  }
  throw new Error("package.json must define check:plugins");
}

/** Real marketplace inputs with dependencies shared read-only; all generated artifacts stay here. */
function copyOfMarketplace(): string {
  const root = mkdtempSync(join(tmpdir(), "vox-plugin-registry-"));
  for (const file of ["aipm.repo.ts", "aipm.workspace.ts", "tsconfig.json", "tsconfig.base.json", "vitest.config.ts"]) {
    cpSync(join(REPO, file), join(root, file));
  }
  cpSync(join(REPO, "agent-plugins/agentvox"), join(root, "agent-plugins/agentvox"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ private: true, type: "module" }));
  symlinkSync(join(REPO, "node_modules"), join(root, "node_modules"), "dir");
  return root;
}

/** Remove ambient CI so the local case still proves local behavior when this suite runs in CI. */
function validationEnvironment(ci: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env["CI"];
  if (ci !== "") env["CI"] = ci;
  // Prefer the running Node over version-manager shims for aipm and tsc's executable wrappers.
  env["PATH"] = [dirname(process.execPath), join(REPO, "node_modules/.bin"), env["PATH"] ?? ""].join(delimiter);
  return env;
}

describe.each([["local", ""], ["CI", "true"]])("plugin registry validation (%s)", (_label, ci) => {
  it("rejects a changed description's stale registry and accepts fresh registries", () => {
    const root = copyOfMarketplace();
    const env = validationEnvironment(ci);
    const build = (): void => {
      const result = spawnSync(process.execPath, [AIPM_BIN, "build"], { cwd: root, env, encoding: "utf8" });
      expect(result.error).toBeUndefined();
      expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    };
    const check = () => spawnSync("/bin/sh", ["-c", checkCommand()], { cwd: root, env, encoding: "utf8" });

    build();
    const fresh = check();
    expect(fresh.error).toBeUndefined();
    expect(fresh.status, `${fresh.stdout}${fresh.stderr}`).toBe(0);

    const config = join(root, "agent-plugins/agentvox/aipm.config.ts");
    const original = readFileSync(config, "utf8");
    const changed = original.replace(/description: "[^"]*"/, 'description: "Changed plugin description"');
    expect(changed).not.toBe(original);
    writeFileSync(config, changed);
    const stale = check();
    expect(stale.error).toBeUndefined();
    expect(stale.stdout).toContain("Generated registry '.claude-plugin/marketplace.json' is stale");
    expect(stale.status, `${stale.stdout}${stale.stderr}`).toBe(1);

    build();
    const regenerated = check();
    expect(regenerated.error).toBeUndefined();
    expect(regenerated.status, `${regenerated.stdout}${regenerated.stderr}`).toBe(0);
  }, 30_000);
});
