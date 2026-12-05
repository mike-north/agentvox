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

/** Add the real bridge and its assembled refusal test to the isolated contracts workspace. */
function copyBridge(root: string): void {
  for (const file of [
    "scripts/test-sandboxed.sh",
    "packages/contracts/tsconfig.build.json",
    "packages/server/tsconfig.json",
    "packages/server/tsconfig.build.json",
    "packages/server/src",
    "packages/server/public/index.html",
    "packages/server/public/style.css",
    "packages/server/scripts/build-server.mjs",
    "packages/server/scripts/build-remote.mjs",
    "packages/server/test/reply-token.test.ts",
    "packages/server/test/http/helpers.ts",
    "packages/server/test/support/private-home.ts",
  ]) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    cpSync(join(REPO, file), join(root, file), { recursive: true });
  }

  // Replace the dependency link to the original contracts so both the compiler and the bridge
  // read the declarations and JS built from the copy's renamed outcomes.
  const scope = join(root, "packages/server/node_modules/@agtvox");
  rmSync(scope);
  mkdirSync(scope);
  symlinkSync(join(root, "packages/contracts"), join(scope, "contracts"), "dir");

  writeFileSync(join(root, "packages/server/refusal.vitest.config.mjs"), `export default ${JSON.stringify({
    test: {
      setupFiles: ["test-temp", "bridge-guard"].map((setup) => join(REPO, "scripts", setup, "vitest-setup.ts")),
    },
  })};\n`);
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

/**
 * Prints what the Node surfaces (the MCP tool and `vox link`) take from the copy's shared
 * definitions: the overlength refusal, the reply a token-refusal rejection becomes, and an
 * invalid port's refusal. Run from the copy so it reads the mutated sources.
 */
const NODE_SURFACE_PROBE = `
import { SAY_RESULT_TEXT, sayInputSchema, sayRefusalOutcomeOf } from "../contracts/src/index.js";
import { parseBridgePort } from "./src/bridge-port.js";
const tooLong = sayInputSchema.safeParse({ text: "a".repeat(901) });
const refusal = sayRefusalOutcomeOf(418, { ok: false, outcome: "test-token-refused", error: "Fixture response detail" });
const oldStatus = sayRefusalOutcomeOf(403, { ok: false, outcome: "test-token-refused", error: "Fixture response detail" });
const unavailable = sayRefusalOutcomeOf(503, { ok: false, outcome: "test-reply-unavailable", error: "Fixture response detail" });
const port = parseBridgePort("abc");
console.log(JSON.stringify({
  tooLong: tooLong.success ? [] : tooLong.error.issues.map((issue) => issue.message),
  refusal: refusal === undefined ? null : SAY_RESULT_TEXT[refusal],
  unavailable: unavailable === undefined ? null : SAY_RESULT_TEXT[unavailable],
  oldStatus: oldStatus ?? null,
  port: port.ok ? null : port.message,
}));
`;

/** Replace the one place `original` is defined; a second occurrence would let the mutation hide a copy. */
function mutateDefinition(file: string, original: string, changed: string): void {
  const source = readFileSync(file, "utf8");
  expect(source.split(original), `${original} must occur exactly once in ${file}`).toHaveLength(2);
  writeFileSync(file, source.replace(original, changed));
}

const TOKEN_REFUSED_TEXT =
  "Not spoken: this reply did not carry the reply token for the current call. Use the token from the latest Agent Vox message in this conversation; subagents never speak, so report to the main agent. Put your reply in the terminal. If every reply is refused, this session's Agent Vox plugin or MCP server is older than the bridge: update Agent Vox, then restart the Claude Code session.";
const REPLY_UNAVAILABLE_TEXT =
  "Not spoken yet: the call could not accept this reply. Keep it pending and retry the same request ID and saved reply.";
const PORT_NOT_DIGITS_AT_48123 =
  "VOX_PORT has characters other than digits. Use a whole number from 1 to 65535, or unset it to use 48123.";

// Each shared value is mutated at its single definition only, so a generated shell client or a
// shared function that kept its own copy (a schema literal, a pasted message, Bash wording) keeps
// the old value and fails below. The assembled bridge test exercises the live refusal through the
// HTTP and MCP entry points with the renamed outcome and changed status.
it("regenerated shell clients follow changed routes, port, allow rule, refusal outcomes and statuses, and say wording", async () => {
  const root = copyOfMarketplace();
  const env = validationEnvironment("");
  copyBridge(root);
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
    [toolsFile, 'SAY_TOKEN_REFUSED_OUTCOME = "reply-token-refused";', 'SAY_TOKEN_REFUSED_OUTCOME = "test-token-refused";', vox],
    [toolsFile, 'SAY_REPLY_UNAVAILABLE_OUTCOME = "reply-unavailable";', 'SAY_REPLY_UNAVAILABLE_OUTCOME = "test-reply-unavailable";', vox],
    [toolsFile, "[SAY_TOKEN_REFUSED_OUTCOME]: 403,", "[SAY_TOKEN_REFUSED_OUTCOME]: 418,", vox],
    [toolsFile, "`say text is ${String(length)} characters", "`say text has ${String(length)} characters", vox],
  ] as const) {
    mutateDefinition(file, original, changed);
    const stale = await generateShell("--check");
    expect(stale.status, stale.output).toBe(1);
    expect(stale.output).toContain(caller + " contract block is stale");
    const regenerated = await generateShell();
    expect(regenerated.status, regenerated.output).toBe(0);
  }

  const build = await run("pnpm", ["build"], root, env);
  expect(build.status, build.output).toBe(0);
  const assembled = () => run("pnpm", ["test", "--config", "refusal.vitest.config.mjs",
    "test/reply-token.test.ts", "-t", "uses the shared token refusal"], join(root, "packages/server"), env);
  const liveRefusal = await assembled();
  expect(liveRefusal.status, liveRefusal.output).toBe(0);
  expect(liveRefusal.output).toContain("1 passed");

  const bridgeFile = join(root, "packages/server/src/server.ts");
  const bridgeSource = readFileSync(bridgeFile, "utf8");
  mutateDefinition(bridgeFile, "return SAY_TOKEN_REFUSED_OUTCOME;", 'return "reply-token-refused";');
  const staleProducer = await assembled();
  expect(staleProducer.status, staleProducer.output).toBe(1);
  expect(staleProducer.output).toContain('"outcome": "reply-token-refused"');
  expect(staleProducer.output).toContain("Sent to the voice agent.");
  const staleBuild = await run("pnpm", ["build"], root, env);
  expect(staleBuild.status, staleBuild.output).not.toBe(0);
  expect(staleBuild.output).toMatch(/src\/server\.ts.*TS[0-9]+.*reply-token-refused.*not assignable/);
  writeFileSync(bridgeFile, bridgeSource);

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
    ["418", "test-token-refused", TOKEN_REFUSED_TEXT],
    ["503", "test-reply-unavailable", REPLY_UNAVAILABLE_TEXT],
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

  // The old status no longer carries the token refusal: that answer is a real rejection now.
  const oldStatusBody = JSON.stringify({ ok: false, outcome: "test-token-refused", error: "Fixture response detail" });
  const oldStatus = await run("/bin/bash", [join(root, vox), "say", "hello"], root, {
    ...callerEnv,
    VOX_PORT: "48123",
    SAY_TEST_BODY: oldStatusBody,
    SAY_TEST_STATUS: "403",
  });
  expect(oldStatus.status, oldStatus.output).toBe(1);
  expect(oldStatus.stdout).toBe("");
  expect(oldStatus.stderr).toBe("Agent Vox rejected the call (403): " + oldStatusBody + "\n");

  const tooLong = await run("/bin/bash", [join(root, vox), "say", "a".repeat(901)], root, { ...callerEnv, VOX_PORT: "48123" });
  expect(tooLong.status, tooLong.output).toBe(2);
  expect(tooLong.stdout).toBe("");
  expect(tooLong.stderr).toBe("vox: say text has 901 characters; the limit is 900\n");

  for (const caller of [vox, launcher]) {
    const args = caller === vox ? ["say", "hello"] : ["s-42"];
    const invalidPort = await run("/bin/bash", [join(root, caller), ...args], root, { ...callerEnv, VOX_PORT: "abc" });
    expect(invalidPort.status, invalidPort.output).toBe(2);
    expect(invalidPort.stdout).toBe("");
    expect(invalidPort.stderr).toBe("vox: " + PORT_NOT_DIGITS_AT_48123 + "\n");
  }

  const probeFile = join(root, "packages/server/node-surface-probe.ts");
  writeFileSync(probeFile, NODE_SURFACE_PROBE);
  const probe = await run(process.execPath, ["--import", "tsx", probeFile], join(root, "packages/server"), env);
  expect(probe.status, probe.output).toBe(0);
  expect(JSON.parse(probe.stdout)).toEqual({
    tooLong: ["say text has 901 characters; the limit is 900"],
    refusal: TOKEN_REFUSED_TEXT,
    unavailable: REPLY_UNAVAILABLE_TEXT,
    oldStatus: null,
    port: PORT_NOT_DIGITS_AT_48123,
  });
}, 120_000);
