/**
 * The contributor check must reject stale generated registries with or without an inherited CI
 * environment, and accept them after regeneration. Exercise the package-defined command against
 * copies of the real plugin and contract sources; only temporary copies may be built or made stale here.
 *
 * @see https://github.com/ai-plugin-marketplace/tools/blob/main/docs/specs/architecture.md
 *   (freshness validation; the installed core's pipeline/operations.js derives severity from CI)
 */
import { execFile } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
function run(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<{ status: number; stdout: string; stderr: string; output: string }> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { cwd, env, timeout: 60_000 }, (error, stdout, stderr) => {
      const status = error === null ? 0 : error.code;
      if (typeof status !== "number") {
        reject(new Error(stdout + stderr, { cause: error }));
        return;
      }
      resolve({ status, stdout, stderr, output: stdout + stderr });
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

it("regenerated shell clients follow changed routes, port, allow rule and refusal outcomes", async () => {
  const root = copyOfMarketplace();
  const env = validationEnvironment("");
  const routeFile = join(root, "packages/contracts/src/plugin-routes.ts");
  const configFile = join(root, "packages/server/src/config.ts");
  const sandboxFile = join(root, "packages/server/src/claude/sandbox-settings.ts");
  const toolsFile = join(root, "packages/contracts/src/tools.ts");
  const launcher = "agent-plugins/agentvox/scripts/start-bridge.sh";
  const hook = "agent-plugins/agentvox/scripts/bridge-hook.sh";
  const vox = "packages/server/bin/vox";
  const generateShell = (...args: string[]) => run(
    process.execPath,
    ["--import", "tsx", "../../scripts/generate-vox-constants.ts", ...args],
    join(root, "packages/server"),
    env,
  );

  for (const [file, original, changed, caller] of [
    [routeFile, '"/api/health"', '"/api/test-health"', launcher],
    [routeFile, '"/api/tools/say"', '"/api/tools/test-say"', vox],
    [configFile, "DEFAULT_PORT = 7331;", "DEFAULT_PORT = 48123;", launcher],
    [sandboxFile, '"Bash(vox say:*)"', '"Bash(vox-test say:*)"', vox],
    [toolsFile, '"reply-token-refused"', '"test-token-refused"', vox],
    [toolsFile, '"reply-unavailable"', '"test-reply-unavailable"', vox],
  ] as const) {
    const source = readFileSync(file, "utf8");
    expect(source).toContain(original);
    writeFileSync(file, source.replaceAll(original, changed));
    const stale = await generateShell("--check");
    expect(stale.status, stale.output).toBe(1);
    expect(stale.output).toContain(caller + " contract block is stale");
    const regenerated = await generateShell();
    expect(regenerated.status, regenerated.output).toBe(0);
  }

  const hookFile = join(root, hook);
  const freshHook = readFileSync(hookFile, "utf8");
  writeFileSync(hookFile, freshHook.replace("DEFAULT_PORT='48123'", "DEFAULT_PORT='48124'"));
  const staleHook = await run("pnpm", ["check:generated-contracts"], root, env);
  expect(staleHook.status, staleHook.output).toBe(1);
  expect(staleHook.output).toContain(hook + " contract block is stale");
  writeFileSync(hookFile, freshHook);
  const fresh = await generateShell("--check");
  expect(fresh.status, fresh.output).toBe(0);

  const home = join(root, "home");
  const bin = join(root, "bin");
  const captured = join(root, "curl-args");
  mkdirSync(join(home, ".agentvox/run"), { recursive: true, mode: 0o700 });
  mkdirSync(bin);
  writeFileSync(
    join(bin, "curl"),
    '#!/bin/sh\nprintf "%s\n" "$@" > "$CAPTURE"\nprintf "%s\n%s\n" "$SAY_TEST_BODY" "$SAY_TEST_STATUS"\n',
    { mode: 0o755 },
  );
  const callerEnv = { ...env, HOME: home, PATH: [bin, "/usr/bin", "/bin"].join(delimiter), CAPTURE: captured,
    VOX_SESSION: "", VOX_BIN: "/usr/bin/false", SAY_TEST_BODY: "{}", SAY_TEST_STATUS: "200" };
  for (const [caller, args, url] of [
    [launcher, ["s-42"], "http://127.0.0.1:48123/api/test-health"],
    [hook, ["notification"], "http://127.0.0.1:48123/hooks/notification"],
    [vox, ["say", "hello"], "http://127.0.0.1:48123/api/tools/test-say"],
  ] as const) {
    rmSync(captured, { force: true });
    const result = await run("/bin/bash", [join(root, caller), ...args], root, {
      ...callerEnv,
      // Claude hooks track the configured default even when the caller selected another bridge.
      VOX_PORT: caller === hook ? "48124" : undefined,
    });
    expect(result.status, result.output).toBe(0);
    const argv = readFileSync(captured, "utf8").trimEnd().split("\n");
    expect(argv.at(-1)).toBe(url);
    expect(argv[argv.indexOf("--unix-socket") + 1]).toBe(join(home, ".agentvox/run/48123.sock"));
  }

  const help = await run("/bin/bash", [join(root, vox), "say", "--help"], root, {
    ...callerEnv,
    VOX_PORT: "48123",
  });
  expect(help.status, help.output).toBe(0);
  expect(help.stdout).toContain("allow the permission rule Bash(vox-test say:*).");

  for (const [status, outcome, message] of [
    [
      "403",
      "test-token-refused",
      "Not spoken: this reply did not carry the reply token for the current call. Use the token from the latest Agent Vox message in this conversation; subagents never speak, so report to the main agent. Put your reply in the terminal. If every reply is refused, this session's Agent Vox plugin or MCP server is older than the bridge: update Agent Vox, then restart the Claude Code session.",
    ],
    [
      "503",
      "test-reply-unavailable",
      "Not spoken yet: the call could not accept this reply. Keep it pending and retry the same request ID and saved reply.",
    ],
  ] as const) {
    const result = await run("/bin/bash", [join(root, vox), "say", "hello"], root, {
      ...callerEnv,
      VOX_PORT: "48123",
      SAY_TEST_BODY: JSON.stringify({ ok: false, outcome, error: "Fixture response detail" }),
      SAY_TEST_STATUS: status,
    });
    expect(result.status, result.output).toBe(0);
    expect(result.stdout).toBe(message + "\n");
    expect(result.stderr).toBe("");
  }
}, 90_000);
