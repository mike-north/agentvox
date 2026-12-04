/**
 * The contributor check must reject stale generated registries with or without an inherited CI
 * environment, and accept them after regeneration. Exercise the package-defined command against
 * copies of the real plugin and contract sources; only temporary copies may be built or made stale here.
 *
 * @see https://github.com/ai-plugin-marketplace/tools/blob/main/docs/specs/architecture.md
 *   (freshness validation; the installed core's pipeline/operations.js derives severity from CI)
 */
import { execFile } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** Source checkout for the fixture and its installed tooling; never a command's working directory. */
const REPO = resolve(import.meta.dirname, "..");
const AIPM_BIN = join(dirname(createRequire(import.meta.url).resolve("@ai-plugin-marketplace/cli/package.json")), "dist/bin.js");

/** Real marketplace inputs with dependencies shared read-only; all generated artifacts stay here. */
function copyOfMarketplace(): string {
  const root = mkdtempSync(join(tmpdir(), "vox-plugin-registry-"));
  for (const file of ["aipm.repo.ts", "aipm.workspace.ts", "package.json", "pnpm-workspace.yaml", "tsconfig.json", "tsconfig.base.json", "vitest.config.ts"]) {
    cpSync(join(REPO, file), join(root, file));
  }
  cpSync(join(REPO, "agent-plugins/agentvox"), join(root, "agent-plugins/agentvox"), { recursive: true });
  for (const file of [
    "scripts/generate-vox-constants.ts",
    "packages/server/package.json",
    "packages/server/bin/vox",
    "packages/server/scripts/generate-plugin-contracts.mjs",
    "packages/server/src/bridge-port.ts",
    "packages/server/src/config.ts",
    "packages/server/src/claude/sandbox-settings.ts",
    "packages/contracts/package.json",
    "packages/contracts/src",
  ]) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    cpSync(join(REPO, file), join(root, file), { recursive: true });
  }
  // pnpm exec needs its own real node_modules directories for task state.
  for (const workspace of ["", "packages/server", "packages/contracts"]) {
    const installed = join(REPO, workspace, "node_modules");
    const modules = join(root, workspace, "node_modules");
    mkdirSync(modules);
    for (const entry of readdirSync(installed)) {
      if (entry.startsWith(".") && entry !== ".bin") continue;
      symlinkSync(join(installed, entry), join(modules, entry), "dir");
    }
  }
  return root;
}

/** Remove ambient CI so the local case still proves local behavior when this suite runs in CI. */
function validationEnvironment(ci: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  // The fixture shares installed dependencies and must never auto-install into those links.
  env["pnpm_config_verify_deps_before_run"] = "false";
  delete env["CI"];
  if (ci !== "") env["CI"] = ci;
  // Prefer the running Node over version-manager shims for aipm and tsc's executable wrappers.
  env["PATH"] = [dirname(process.execPath), join(REPO, "node_modules/.bin"), env["PATH"] ?? ""].join(delimiter);
  return env;
}

/** Run fixture commands without blocking Vitest's worker while TypeScript and pnpm run. */
function run(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<{ status: number; output: string }> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { cwd, env, timeout: 60_000 }, (error, stdout, stderr) => {
      const status = error === null ? 0 : error.code;
      if (typeof status !== "number") {
        reject(new Error(stdout + stderr, { cause: error }));
        return;
      }
      resolve({ status, output: stdout + stderr });
    });
  });
}

/** Generate the registry artifacts in the scratch marketplace before checking freshness. */
async function buildRegistries(root: string, env: NodeJS.ProcessEnv): Promise<void> {
  const result = await run(process.execPath, [AIPM_BIN, "build"], root, env);
  expect(result.status, result.output).toBe(0);
}

/** Run the documented command, including any nested package scripts it invokes. */
function checkPlugins(root: string, env: NodeJS.ProcessEnv) {
  return run("pnpm", ["check:plugins"], root, env);
}

it("check:plugins rejects a stale but type-valid generated plugin bundle", async () => {
  const root = copyOfMarketplace();
  const env = validationEnvironment("");
  await buildRegistries(root, env);
  const fresh = await checkPlugins(root, env);

  expect(fresh.status, fresh.output).toBe(0);

  const bundle = join(root, "agent-plugins/agentvox/hooks/contracts.generated.js");
  writeFileSync(bundle, readFileSync(bundle, "utf8") + "\n// Stale generated output\n");
  const stale = await checkPlugins(root, env);

  expect(stale.output).toContain("contracts.generated.js is stale");
  expect(stale.status, stale.output).toBe(1);
}, 90_000);

describe.each([["local", ""], ["CI", "true"]])("plugin registry validation (%s)", (_label, ci) => {
  it("rejects a changed description's stale registry and accepts fresh registries", async () => {
    const root = copyOfMarketplace();
    const env = validationEnvironment(ci);
    const check = () => checkPlugins(root, env);

    await buildRegistries(root, env);
    const fresh = await check();

    expect(fresh.status, fresh.output).toBe(0);

    const config = join(root, "agent-plugins/agentvox/aipm.config.ts");
    const original = readFileSync(config, "utf8");
    const changed = original.replace(/description: "[^"]*"/, 'description: "Changed plugin description"');
    expect(changed).not.toBe(original);
    writeFileSync(config, changed);
    const stale = await check();

    expect(stale.output).toContain("Generated registry '.claude-plugin/marketplace.json' is stale");
    expect(stale.status, stale.output).toBe(1);

    await buildRegistries(root, env);
    const regenerated = await check();

    expect(regenerated.status, regenerated.output).toBe(0);
  }, 90_000);
});
