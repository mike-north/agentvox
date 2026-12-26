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
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

/** Source checkout for the fixture and its installed tooling; never a command's working directory. */
const REPO = resolve(import.meta.dirname, "..");
const AIPM_BIN = join(dirname(createRequire(import.meta.url).resolve("@ai-plugin-marketplace/cli/package.json")), "dist/bin.js");

/** The running test's marketplace copies. */
const copies: string[] = [];

// Each copy is thousands of files. Removing one test's copies as it ends keeps the file's closing
// temp-root removal within its hook timeout on a slow disk.
afterEach(async () => {
  await Promise.all(copies.splice(0).map((root) => rm(root, { recursive: true, force: true })));
}, 60_000);

/** Real marketplace inputs with dependencies shared read-only; all generated artifacts stay here. */
function copyOfMarketplace(): string {
  const root = mkdtempSync(join(tmpdir(), "vox-plugin-registry-"));
  copies.push(root);
  for (const file of ["aipm.repo.ts", "aipm.workspace.ts", "package.json", "pnpm-workspace.yaml", "tsconfig.json", "tsconfig.base.json", "vitest.config.ts"]) {
    cpSync(join(REPO, file), join(root, file));
  }
  cpSync(join(REPO, "agent-plugins/agentvox"), join(root, "agent-plugins/agentvox"), { recursive: true });
  for (const file of [
    "scripts/generate-vox-constants.ts",
    "packages/server/package.json",
    "packages/server/bin/vox",
    "packages/server/e2e/harness/port-guard.ts",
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
    "packages/server/test/core/delegation-router.test.ts",
    "packages/server/test/http/helpers.ts",
    "packages/server/test/support/private-home.ts",
    "packages/server/test/support/adapter-delivery.ts",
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
  // The engine loads this file for hooks, so unused Zod exports must stay out of the install.
  expect(Buffer.byteLength(readFileSync(bundle))).toBeLessThan(150_000);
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
import { SAY_RESULT_TEXT, sayInputSchema, sayRefusalOutcomeOf } from "@agtvox/contracts";
import { BRIDGE_PORT } from "../../agent-plugins/agentvox/hooks/contracts.generated.js";
import { LIVE_BRIDGE_PORT } from "./e2e/harness/bridge.js";
import { askWhichBranch, SAY_TOOL } from "./e2e/harness/branch-question.js";
import { callBridge, createVoiceToolsServer } from "./src/mcp/voice-tools.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parseBridgePort } from "./src/bridge-port.js";
import { renderActSignal, renderDelegationEnvelope } from "./src/claude/envelope.js";
const tooLong = sayInputSchema.safeParse({ text: "a".repeat(900) });
const refusal = sayRefusalOutcomeOf(418, { ok: false, outcome: "test-token-refused", error: "Fixture response detail" });
const oldStatus = sayRefusalOutcomeOf(403, { ok: false, outcome: "test-token-refused", error: "Fixture response detail" });
const unavailable = sayRefusalOutcomeOf(504, { ok: false, outcome: "test-reply-unavailable", error: "Fixture response detail" });
const port = parseBridgePort("49");
const upperPort = parseBridgePort("60001");
const longField = sayInputSchema.safeParse({ text: "hello", replyToken: "r".repeat(66) });
const empty = sayInputSchema.safeParse({ text: " " });
const overBudget = sayInputSchema.safeParse({ text: ".".repeat(500) });
const target = { port: 48123, sessionId: "s-42" };
let url;
const sent = await callBridge("say", { text: "hello" }, target, async (input) => {
  url = String(input);
  return Response.json({ ok: true, outcome: "test-sent" });
});
const timeout = await callBridge("say", { text: "hello" }, target, async (_input, { signal }) => {
  // With the mutated shorter deadline, abort must win even if the timer loop is delayed.
  let timer;
  try {
    await Promise.race([
      new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
      new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error("deadline was not changed")), 250); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
});
const missing = await callBridge("say", { text: "hello", session: "1f6f98df-4e11-4ddc-a7bc-dfb5145ba7fc" }, target);
const mcp = createVoiceToolsServer(target);
const client = new Client({ name: "contract-mutation", version: "0.0.0" });
const [host, tool] = InMemoryTransport.createLinkedPair();
await mcp.connect(tool);
await client.connect(host);
const help = (await client.listTools()).tools.find(({ name }) => name === "say");
await client.close();
await mcp.close();

let harnessAccepted;
const observed = new Error("observed branch check");
try {
  await askWhichBranch({
    sessionCwd: process.argv[2],
    standIn: null,
    note() {},
    waitForEvent: async (name) => name.startsWith("say for") ? { data: { outcome: "test-sent" } } : { request: "r1" },
    session: { waitForScreen: async () => "[agentvox · request r1]" },
    check(name, ok) {
      if (name === "say was accepted for this call") {
        harnessAccepted = ok;
        throw observed;
      }
    },
  }, "mcp");
} catch (error) {
  if (error !== observed) throw error;
}
console.log(JSON.stringify({
  tooLong: tooLong.success ? [] : tooLong.error.issues.map((issue) => issue.message),
  refusal: refusal === undefined ? null : SAY_RESULT_TEXT[refusal],
  unavailable: unavailable === undefined ? null : SAY_RESULT_TEXT[unavailable],
  oldStatus: oldStatus ?? null,
  port: port.ok ? null : port.message,
  upperPort: upperPort.ok ? null : upperPort.message,
  longField: longField.success,
  empty: empty.success ? null : empty.error.issues[0].message,
  overBudget: overBudget.success ? null : overBudget.error.issues[0].message,
  held: SAY_RESULT_TEXT["hold-full"],
  url,
  sent: sent.content[0].text,
  timeout: timeout.content[0].text,
  missing: missing.content[0].text,
  help: help.description.includes("at most five sentences"),
  envelopes: [renderActSignal("r1", 1, 2, null), renderDelegationEnvelope("r1", [], null)]
    .map((envelope) => envelope.includes("at most five sentences.")),
  schemaCap: help.inputSchema.properties.text.maxLength,
  schemaFieldCap: help.inputSchema.properties.replyToken.maxLength,
  ports: [BRIDGE_PORT, LIVE_BRIDGE_PORT, parseBridgePort(undefined).port],
  harnessAccepted,
  harnessAllowRule: SAY_TOOL.cli,
}));
`;

/** Replace the one place `original` is defined; a second occurrence would let the mutation hide a copy. */
function mutateDefinition(file: string, original: string, changed: string): void {
  const source = readFileSync(file, "utf8");
  expect(source.split(original), `${original} must occur exactly once in ${file}`).toHaveLength(2);
  writeFileSync(file, source.replace(original, () => changed));
}

const TOKEN_REFUSED_TEXT =
  "Not spoken: this reply did not carry the reply token for the current call. Use the token from the latest Agent Vox message in this conversation; subagents never speak, so report to the main agent. Put your reply in the terminal. If every reply is refused, this session's Agent Vox plugin or MCP server is older than the bridge: update Agent Vox, then restart the Claude Code session.";
const REPLY_UNAVAILABLE_TEXT =
  "Not spoken yet: the call could not accept this reply. Keep it pending and retry the same request ID and saved reply.";
const PORT_NOT_DIGITS_AT_48123 =
  "VOX_PORT has characters other than digits. Use a whole number from 1 to 60000, or unset it to use 48123.";

// Each shared value is mutated at its single definition only, so a generated shell client or a
// shared function that kept its own copy (a schema literal, a pasted message, Bash wording) keeps
// the old value and fails below. The assembled bridge test exercises the live refusal through the
// HTTP and MCP entry points with the renamed outcome and changed status.
it("regenerated shell clients follow changed routes, port, allow rule, refusal outcomes and statuses, and say wording", async () => {
  const root = copyOfMarketplace();
  const env = validationEnvironment("");
  copyBridge(root);
  cpSync(join(REPO, "packages/server/e2e"), join(root, "packages/server/e2e"), { recursive: true });
  const routeFile = join(root, "packages/contracts/src/plugin-routes.ts");
  const configFile = join(root, "packages/server/src/config.ts");
  const portFile = join(root, "packages/server/src/bridge-port.ts");
  const tokensFile = join(root, "packages/contracts/src/say-tokens.ts");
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
    [portFile, "MAX_BRIDGE_PORT = 65535;", "MAX_BRIDGE_PORT = 60000;", launcher],
    [portFile, "PORT_DIGITS = /^[0-9]+$/;", "PORT_DIGITS = /^[0-8]+$/;", launcher],
    [portFile, "SAY_REQUEST_TIMEOUT_SECONDS = 5;", "SAY_REQUEST_TIMEOUT_SECONDS = 0.05;", vox],
    [portFile, 'SAY_REQUEST_TIMEOUT_MESSAGE = "Agent Vox did not respond in time";', 'SAY_REQUEST_TIMEOUT_MESSAGE = "Test timeout";', vox],
    [sandboxFile, '"Bash(vox say:*)"', '"Bash(vox-test say:*)"', vox],
    [toolsFile, 'SAY_TOKEN_REFUSED_OUTCOME = "reply-token-refused";', 'SAY_TOKEN_REFUSED_OUTCOME = "test-token-refused";', vox],
    [toolsFile, 'SAY_REPLY_UNAVAILABLE_OUTCOME = "reply-unavailable";', 'SAY_REPLY_UNAVAILABLE_OUTCOME = "test-reply-unavailable";', vox],
    [toolsFile, "[SAY_TOKEN_REFUSED_OUTCOME]: 403,", "[SAY_TOKEN_REFUSED_OUTCOME]: 418,", vox],
    [toolsFile, "[SAY_REPLY_UNAVAILABLE_OUTCOME]: 503,", "[SAY_REPLY_UNAVAILABLE_OUTCOME]: 504,", vox],
    [toolsFile, "SAY_MAX_CHARS = 900;", "SAY_MAX_CHARS = 899;", vox],
    [toolsFile, 'SAY_EMPTY_MESSAGE = "say needs the text to speak";', 'SAY_EMPTY_MESSAGE = "Test empty reply";', vox],
    [toolsFile, 'SAY_NEEDS_REQUEST_MESSAGE = "say needs the request ID from listen";', 'SAY_NEEDS_REQUEST_MESSAGE = "Test missing request";', vox],
    [toolsFile, '[SAY_SENT_OUTCOME]: "Sent to the voice agent.",', '[SAY_SENT_OUTCOME]: "Test delivered.",', vox],
    [toolsFile, "REPLY_TOKEN_FIELD_MAX_CHARS = 64;", "REPLY_TOKEN_FIELD_MAX_CHARS = 65;", vox],
    [toolsFile, 'SAY_SENTENCE_GUIDANCE = "six sentences";', 'SAY_SENTENCE_GUIDANCE = "five sentences";', vox],
    [tokensFile, "SAY_TOKEN_LIMIT = 500;", "SAY_TOKEN_LIMIT = 510;", vox],
    [tokensFile, 'SAY_TOKEN_REFUSAL_PREFIX = "say text is too long for the voice agent to take in one reply";', 'SAY_TOKEN_REFUSAL_PREFIX = "Test token budget refusal";', vox],
    [toolsFile, "MAX_HELD_SAYS = 4;", "MAX_HELD_SAYS = 3;", vox],
    [toolsFile, "`say text is ${String(length)} characters", "`say text has ${String(length)} characters", vox],
  ] as const) {
    mutateDefinition(file, original, changed);
    const stale = await generateShell("--check");
    expect(stale.status, stale.output).toBe(1);
    expect(stale.output).toContain(caller + " contract block is stale");
    const regenerated = await generateShell();
    expect(regenerated.status, regenerated.output).toBe(0);
  }

  // The shell recognizes sent by default, even for legacy replies without an outcome.
  mutateDefinition(toolsFile, 'SAY_SENT_OUTCOME = "sent";', 'SAY_SENT_OUTCOME = "test-sent";');
  const regenerated = await run("pnpm", ["generate:contracts"], root, env);
  expect(regenerated.status, regenerated.output).toBe(0);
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
    '#!/bin/sh\nprintf "%s\n" "$@" > "$CAPTURE"\nprintf "%s\n%s\n" "$SAY_TEST_BODY" "$SAY_TEST_STATUS"\nexit "${SAY_TEST_CURL_EXIT:-0}"\n',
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
    if (caller === vox) {
      expect(argv[argv.indexOf("--max-time") + 1]).toBe("0.05");
      expect(result.stdout).toBe("Test delivered.\n");
    }
    expect(argv[argv.indexOf("--unix-socket") + 1]).toBe(join(home, ".agentvox/run/48123.sock"));
  }

  const timeout = await run("/bin/bash", [join(root, vox), "say", "hello"], root, {
    ...callerEnv, VOX_PORT: "48123", SAY_TEST_CURL_EXIT: "28",
  });
  expect(timeout.status, timeout.output).toBe(1);
  expect(timeout.stderr).toBe("Test timeout\n");
  for (const [args, expected] of [
    [[" "], "Test empty reply"],
    [["--session", "1f6f98df-4e11-4ddc-a7bc-dfb5145ba7fc", "hello"], "Test missing request"],
  ] as const) {
    const result = await run("/bin/bash", [join(root, vox), "say", ...args], root, { ...callerEnv, VOX_PORT: "48123" });
    expect(result.status, result.output).toBe(2);
    expect(result.stderr.split("\n")[0]).toBe("vox: " + expected);
  }
  const help = await run("/bin/bash", [join(root, vox), "say", "--help"], root, {
    ...callerEnv,
    VOX_PORT: "48123",
  });
  expect(help.status, help.output).toBe(0);
  expect(help.stdout).toContain("allow the permission rule Bash(vox-test say:*).");
  expect(help.stdout).toContain("up to five sentences");
  expect(help.stdout).toContain("at most 899 characters");
  expect(help.stdout).toContain("about 510 tokens");
  for (const skill of ["voice-shell-session", "voice-etiquette"]) {
    const guidance = readFileSync(join(root, "agent-plugins/agentvox/skills", skill, "SKILL.md"), "utf8");
    expect(guidance).toContain("899 characters");
    expect(guidance).toContain("five sentences");
  }
  const overlongField = await run("/bin/bash", [join(root, vox), "say", "--reply-token", "r".repeat(66), "hello"], root,
    { ...callerEnv, VOX_PORT: "48123" });
  expect(overlongField.status, overlongField.output).toBe(2);
  expect(overlongField.stderr).toContain("--reply-token exceeds 65 characters");

  for (const [status, outcome, message] of [
    ["418", "test-token-refused", TOKEN_REFUSED_TEXT],
    ["504", "test-reply-unavailable", REPLY_UNAVAILABLE_TEXT],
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
  const budgetMessage = "Test token budget refusal (about 500 tokens; the limit is 459); shorten it, or keep the detail in the terminal";
  const overBudget = await run("/bin/bash", [join(root, vox), "say", "hello"], root, {
    ...callerEnv, VOX_PORT: "48123", SAY_TEST_STATUS: "400", SAY_TEST_BODY: JSON.stringify({ error: "text: " + budgetMessage }),
  });
  expect(overBudget.status, overBudget.output).toBe(2);
  expect(overBudget.stderr).toBe("vox: " + budgetMessage + "\n");
  const heldMessage = "Not spoken: three replies are already waiting behind a permission question; nobody heard this one. Put your reply in the terminal.";
  const held = await run("/bin/bash", [join(root, vox), "say", "hello"], root, {
    ...callerEnv, VOX_PORT: "48123", SAY_TEST_BODY: JSON.stringify({ ok: true, outcome: "hold-full" }),
  });
  expect(held.status, held.output).toBe(0);
  expect(held.stdout).toBe(heldMessage + "\n");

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

  const tooLong = await run("/bin/bash", [join(root, vox), "say", "a".repeat(900)], root, { ...callerEnv, VOX_PORT: "48123" });
  expect(tooLong.status, tooLong.output).toBe(2);
  expect(tooLong.stdout).toBe("");
  expect(tooLong.stderr).toBe("vox: say text has 900 characters; the limit is 899\n");

  const upperPortMessage = "VOX_PORT is outside 1 to 60000. Use a whole number from 1 to 60000, or unset it to use 48123.";
  for (const caller of [vox, launcher]) {
    const args = caller === vox ? ["say", "hello"] : ["s-42"];
    const invalidPort = await run("/bin/bash", [join(root, caller), ...args], root, { ...callerEnv, VOX_PORT: "49" });
    expect(invalidPort.status, invalidPort.output).toBe(2);
    expect(invalidPort.stdout).toBe("");
    expect(invalidPort.stderr).toBe("vox: " + PORT_NOT_DIGITS_AT_48123 + "\n");
    const upperPort = await run("/bin/bash", [join(root, caller), ...args], root, { ...callerEnv, VOX_PORT: "60001" });
    expect(upperPort.status, upperPort.output).toBe(2);
    expect(upperPort.stderr).toBe("vox: " + upperPortMessage + "\n");
  }

  const declarations = await run("pnpm", ["--filter", "@agtvox/contracts", "build"], root, env);
  expect(declarations.status, declarations.output).toBe(0);
  const probeFile = join(root, "packages/server/node-surface-probe.ts");
  writeFileSync(probeFile, NODE_SURFACE_PROBE);
  const probe = await run(process.execPath, ["--import", "tsx", probeFile, REPO], join(root, "packages/server"), env);
  expect(probe.status, probe.output).toBe(0);
  expect(JSON.parse(probe.stdout)).toEqual({
    tooLong: ["say text has 900 characters; the limit is 899"],
    refusal: TOKEN_REFUSED_TEXT,
    unavailable: REPLY_UNAVAILABLE_TEXT,
    oldStatus: null,
    port: PORT_NOT_DIGITS_AT_48123,
    upperPort: upperPortMessage,
    longField: false,
    empty: "Test empty reply",
    overBudget: budgetMessage,
    held: heldMessage,
    url: "http://127.0.0.1:48123/api/tools/test-say",
    sent: "Test delivered.",
    timeout: "Test timeout",
    missing: "Test missing request",
    help: true,
    envelopes: [true, true],
    schemaCap: 899,
    schemaFieldCap: 65,
    ports: [48123, 48123, 48123],
    harnessAccepted: true,
    harnessAllowRule: "Bash(vox-test say:*)",
  });
  const holdCapacity = await run("pnpm", ["test", "--config", "refusal.vitest.config.mjs",
    "test/core/delegation-router.test.ts", "-t", "advertised hold capacity"], join(root, "packages/server"), env);
  expect(holdCapacity.status, holdCapacity.output).toBe(0);
  expect(holdCapacity.output).toContain("1 passed");
}, 90_000);


it("the assembled say refusal follows the shared outcome and status, and source typechecking rejects a stale producer", async () => {
  const root = copyOfMarketplace();
  const env = validationEnvironment("");
  copyBridge(root);
  const toolsFile = join(root, "packages/contracts/src/tools.ts");
  mutateDefinition(toolsFile, 'SAY_TOKEN_REFUSED_OUTCOME = "reply-token-refused";', 'SAY_TOKEN_REFUSED_OUTCOME = "test-token-refused";');
  mutateDefinition(toolsFile, "[SAY_TOKEN_REFUSED_OUTCOME]: 403,", "[SAY_TOKEN_REFUSED_OUTCOME]: 418,");
  const build = await run("pnpm", ["--filter", "@agtvox/contracts", "build"], root, env);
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
  const staleBuild = await run("pnpm", ["check:typecheck-source"], join(root, "packages/server"), env);
  expect(staleBuild.status, staleBuild.output).not.toBe(0);
  expect(staleBuild.output).toMatch(/src\/server\.ts.*TS[0-9]+.*reply-token-refused.*not assignable/);
  writeFileSync(bridgeFile, bridgeSource);
}, 120_000);


/** Exercise the copied bridge, plugin, MCP server and harness with the same minted value. */
const TOKEN_SURFACE_PROBE = `
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { callStartRow, maskReplyTokens as maskPlugin } from "../../agent-plugins/agentvox/hooks/reply-token.ts";
import { CALL_START_TAG, maskReplyTokens } from "@agtvox/contracts";
import { ReplyTokens } from "./src/bridge/reply-token.ts";
import { createVoiceToolsServer } from "./src/mcp/voice-tools.ts";
import { describeToolInput } from "./e2e/harness/port-guard.ts";
import { maskReplyTokens as maskReport } from "./e2e/harness/report.ts";
import { replyTokensIn } from "./e2e/harness/run-checks.ts";
import { describeLiveMentions } from "./e2e/harness/scratch-session.ts";

const [, , prefix, bodyLength] = process.argv;
const tokens = new ReplyTokens();
const token = tokens.begin();
const mask = prefix + "…";
assert.ok(token.startsWith(prefix));
assert.equal(token.length, prefix.length + Number(bodyLength));
assert.ok(tokens.accepts(token));
assert.equal(tokens.accepts(token + "x"), false);
const handoff = CALL_START_TAG + " Reply token " + token;
assert.equal(callStartRow(JSON.stringify({ token, handoff })), handoff);
assert.equal(maskPlugin(handoff), CALL_START_TAG + " Reply token " + mask);
assert.equal(maskReplyTokens(prefix.replaceAll("_", "%5F") + token.slice(prefix.length)), mask);
assert.equal(maskReplyTokens(token.slice(0, prefix.length + 1) + "…"), mask);
assert.equal(maskReport(handoff), CALL_START_TAG + " Reply token " + mask);
assert.deepEqual(replyTokensIn([token]), ["message 0: " + mask + " (" + token.length + " chars)"]);
assert.equal(describeToolInput("Bash", { command: "vox say --reply-token " + token }), "vox say --reply-token " + mask);
assert.ok(describeLiveMentions([{ file: "x", mention: { line: 1, text: token } }]).includes("x:1: " + mask));

let calls = 0;
const server = createVoiceToolsServer({ port: 47999, sessionId: "s-42" }, async () => {
  calls++;
  return Response.json({ ok: true, outcome: "sent" });
});
const client = new Client({ name: "contract-mutation", version: "0.0.0" });
const [host, tool] = InMemoryTransport.createLinkedPair();
try {
  await server.connect(tool);
  await client.connect(host);
  const say = (await client.listTools()).tools.find(({ name }) => name === "say");
  assert.ok(say.inputSchema.properties.replyToken.description.includes("it starts with " + prefix));
  const result = await client.callTool({ name: "say", arguments: { text: "Token " + token } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /say text must not contain the reply token/);
  assert.equal(calls, 0);
  console.log(token);
} finally {
  await client.close();
  await server.close();
}
`;

it.each([
  ["prefix", 'REPLY_TOKEN_PREFIX = "vrt_";', 'REPLY_TOKEN_PREFIX = "vx.$&_";', "vx.$&_", 32],
  ["byte count", "REPLY_TOKEN_BYTES = 24;", "REPLY_TOKEN_BYTES = 25;", "vrt_", 34],
])("regenerates and uses the changed reply-token %s on every token surface", async (_value, original, changed, prefix, bodyLength) => {
  const root = copyOfMarketplace();
  const env = validationEnvironment("");
  copyBridge(root);
  cpSync(join(REPO, "packages/server/e2e"), join(root, "packages/server/e2e"), { recursive: true });
  mutateDefinition(join(root, "packages/contracts/src/reply-token.ts"), original, changed);

  const generated = await run("pnpm", ["generate:contracts"], root, env);
  expect(generated.status, generated.output).toBe(0);
  const etiquette = readFileSync(join(root, "agent-plugins/agentvox/skills/voice-etiquette/SKILL.md"), "utf8");
  expect(etiquette).toContain(`Each call has one, \`${prefix}\` and ${String(bodyLength)} more characters`);
  const declarations = await run("pnpm", ["--filter", "@agtvox/contracts", "build"], root, env);
  expect(declarations.status, declarations.output).toBe(0);

  const server = join(root, "packages/server");
  const probeFile = join(server, "token-surface-probe.mts");
  writeFileSync(probeFile, TOKEN_SURFACE_PROBE);
  const probe = await run(process.execPath, ["--import", "tsx", probeFile, prefix, String(bodyLength)], server, env);
  expect(probe.status, probe.output).toBe(0);

  const home = join(root, "home");
  mkdirSync(home);
  const callerEnv = { ...env, HOME: home, VOX_PORT: "47999", VOX_SESSION: "" };
  const vox = join(server, "bin/vox");
  const rejected = await run("/bin/bash", [vox, "say", "Token " + probe.stdout.trim()], root, callerEnv);
  expect(rejected.status, rejected.output).toBe(2);
  expect(rejected.stderr).toBe("vox: say text must not contain the reply token\n");
  const help = await run("/bin/bash", [vox, "say", "--help"], root, callerEnv);
  expect(help.status, help.output).toBe(0);
  expect(help.stdout).toContain("starts with " + prefix);
}, 90_000);

const ADAPTER_SURFACE_PROBE = `
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { listenInputSchema, shellEndResultSchema } from "@agtvox/contracts";
import { REJOIN_HEADER, RING_PATH, ringResultSchema } from "../../agent-plugins/agentvox/hooks/contracts.generated.js";
import { DEFAULT_CONFIG } from "./src/config.js";
import { AgentVoxServer } from "./src/server.js";
import { readyCall } from "./src/ready-command.js";
import { requestRing } from "./src/ring-command.js";
import { ShellAgentAdapter } from "./src/shell/adapter.js";
import { OwedSpeech } from "./src/shell/owed-speech.js";
import { runShellCommand } from "./src/shell/command.js";
import { listenRequest, replyNotHeardText } from "./src/shell/listen-client.js";
import { socketFetch } from "./src/socket-http.js";

const home = mkdtempSync(join(tmpdir(), "av-"));
const bridge = new AgentVoxServer({ home, publicDir: home, config: { ...DEFAULT_CONFIG, port: 0 }, emit() {} });
const sessionId = "10000000-0000-4000-8000-000000000001";
const signal = new AbortController().signal;
try {
  const port = await bridge.listen();
  const fetch = socketFetch(port, home);
  const paths = [];
  const statuses = new Map();
  const record = async (url, init) => {
    const path = new URL(url).pathname;
    paths.push(path);
    const result = await fetch(url, init);
    statuses.set(path, result.status);
    return result;
  };
  assert.equal(REJOIN_HEADER, "x-agentvox-test-rejoin");
  assert.equal(RING_PATH, "/api/tools/test-ring");
  assert.equal(ringResultSchema.safeParse({ message: "missing disposition" }).success, false);
  const ready = await readyCall(port, "missing-claude-session", {
    fetch: record, version: "0.0.0",
    start() { throw Error("Ready used the wrong route"); },
    stop() { throw Error("Ready tried to stop the bridge"); },
    startRefusal: () => null, exclusive: (work) => work(), open() {},
  });
  assert.equal(ready.ok, false);
  assert.equal(statuses.get("/api/tools/test-ready"), 200);
  assert.doesNotMatch(ready.text, /HTTP|older than|did not return|unreachable/);
  const ring = await requestRing(port, "missing-claude-session", record);
  assert.equal(ring.ok, false);
  assert.notEqual(ring.message, "Can't ring: Agent Vox did not return a ring result.");
  assert.equal(statuses.get("/api/tools/test-ring"), 409);

  assert.equal(await bridge.startShellSession(sessionId), true);
  assert.equal(listenInputSchema.parse({}).timeout, 46);
  assert.equal(listenInputSchema.safeParse({ timeout: 600 }).success, false);
  process.env.HOME = home;
  process.env.VOX_PORT = String(port);
  process.env.VOX_SESSION = sessionId;
  assert.equal(await runShellCommand(["listen", "--timeout", "600"]), 2);
  const listen = await listenRequest(port, sessionId, 0, sessionId, signal, record);
  assert.deepEqual(listen, { outcome: "timeout" });
  assert.ok(paths.includes("/api/tools/test-listen"));
  const end = await fetch("http://127.0.0.1:" + port + "/api/shell/test-end", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId }),
  });
  assert.deepEqual(shellEndResultSchema.parse(await end.json()), { ok: true, callerNotice: "test-none" });
  assert.equal(await runShellCommand(["session", "end"]), 0);

  const adapter = new ShellAgentAdapter(sessionId);
  try {
    await adapter.post({ id: "request-id", exchange: [{ speaker: "user", text: "Check the build" }] });
    const offer = await adapter.listen(sessionId, 0);
    assert.equal(offer.outcome, "request");
    assert.equal(adapter.validateDelivery(offer.deliveryId), true);
    assert.equal(adapter.beginOutput(offer.deliveryId), true);
    adapter.confirmOutput(offer.deliveryId);
    const owed = new OwedSpeech({
      speak: () => "refused",
      settle: (id, outcome) => { assert.equal(adapter.settle(id, outcome), true); },
      spoken() {},
      retryNotices: () => false,
    });
    try {
      const call = Symbol();
      owed.hold(call, "request-id", "Tests passed.");
      owed.settleAll(call);
      assert.equal(adapter.completion("request-id"), "test-held-for-call");
    } finally {
      owed.clear();
    }
    adapter.replyNotHeard("request-id");
    assert.equal(adapter.completion("request-id"), "test-not-heard");
    const notice = await adapter.listen(sessionId, 0, signal, sessionId, true);
    // Run the real listen client with the offer and check the capability it advertises.
    const publication = await listenRequest(port, sessionId, 0, sessionId, signal, async (url, init) => {
      if (new URL(url).pathname !== "/api/tools/test-listen") return Response.json({ outcome: "current" });
      assert.equal(new Headers(init.headers).get("agentvox-test-listen-receipts"), "test-reply-not-heard");
      return Response.json(notice);
    });
    assert.equal(publication.outcome, "test-reply-not-heard");
    assert.match(replyNotHeardText("request-id"), /Speech not confirmed/);
  } finally {
    adapter.close();
  }
} finally {
  await bridge.close();
}
`;

it("moves ready, ring, listen receipts, and session end with their shared definitions", async () => {
  const root = copyOfMarketplace();
  const env = validationEnvironment("");
  copyBridge(root);
  for (const [file, from, to] of [
    ["plugin-routes.ts", '"/api/tools/ready"', '"/api/tools/test-ready"'],
    ["plugin-routes.ts", '"/api/tools/ring"', '"/api/tools/test-ring"'],
    ["plugin-routes.ts", '"x-agentvox-rejoin"', '"x-agentvox-test-rejoin"'],
    ["shell-routes.ts", '"/api/tools/listen"', '"/api/tools/test-listen"'],
    ["shell-routes.ts", '"/api/shell/end"', '"/api/shell/test-end"'],
    ["tools.ts", 'LISTEN_RECEIPTS_HEADER = "agentvox-listen-receipts"', 'LISTEN_RECEIPTS_HEADER = "agentvox-test-listen-receipts"'],
    ["tools.ts", 'LISTEN_REPLY_NOTICE_RECEIPT = "reply-not-heard"', 'LISTEN_REPLY_NOTICE_RECEIPT = "test-reply-not-heard"'],
    ["tools.ts", 'SAY_HELD_FOR_CALL_OUTCOME = "held-for-call"', 'SAY_HELD_FOR_CALL_OUTCOME = "test-held-for-call"'],
    ["tools.ts", 'SAY_NOT_HEARD_OUTCOME = "not-heard"', 'SAY_NOT_HEARD_OUTCOME = "test-not-heard"'],
    ["tools.ts", "DEFAULT_LISTEN_TIMEOUT = 45", "DEFAULT_LISTEN_TIMEOUT = 46"],
    ["tools.ts", "MAX_LISTEN_TIMEOUT = 600", "MAX_LISTEN_TIMEOUT = 599"],
    ["tools.ts", 'SHELL_END_NO_NOTICE = "none"', 'SHELL_END_NO_NOTICE = "test-none"'],
  ] as const) {
    mutateDefinition(join(root, "packages/contracts/src", file), from, to);
  }
  const generated = await run("pnpm", ["generate:contracts"], root, env);
  expect(generated.status, generated.output).toBe(0);
  const build = await run("pnpm", ["--filter", "@agtvox/contracts", "build"], root, env);
  expect(build.status, build.output).toBe(0);

  const skill = readFileSync(join(root, "agent-plugins/agentvox/skills/voice-shell-session/SKILL.md"), "utf8");
  expect(skill).toContain("One-shot listen waits 46 seconds");
  const server = join(root, "packages/server");
  const probeFile = join(server, "adapter-contract-probe.mts");
  writeFileSync(probeFile, ADAPTER_SURFACE_PROBE);
  const probe = await run(process.execPath, ["--import", "tsx", probeFile], server, env);
  expect(probe.status, probe.output).toBe(0);
  expect(probe.stderr).toContain("timeout must be a whole number from 0 to 599 seconds");
  expect(probe.stdout).toContain("Shell session ended.");
}, 90_000);
