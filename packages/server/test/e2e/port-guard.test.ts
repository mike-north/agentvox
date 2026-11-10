/**
 * The call loop's port guard: the rules that keep a scratch session off the live bridge's port,
 * and the hook program as Claude Code runs it (payload on stdin, exit code 2 to block, the
 * session's Bash environment through `CLAUDE_ENV_FILE`).
 *
 * @see https://code.claude.com/docs/en/hooks
 * @see ../../../../docs/superpowers/specs/2026-11-10-call-test-loop.md
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { describeToolInput, guardToolCall, readGuardLog, sessionEnvLines, type GuardConfig } from "../../e2e/harness/port-guard.js";

const GUARD_PROGRAM = resolve(import.meta.dirname, "../../e2e/harness/port-guard.ts");
const RUN_PORT = 47_123;
const PROBE_PORT = 47_200;

function config(overrides: Partial<GuardConfig> = {}): GuardConfig {
  return { runPort: RUN_PORT, guardedPorts: [7331, PROBE_PORT], forbidVoxCli: false, voxBinDir: "/checkout/packages/server/bin", nodeDir: "/node/bin", log: "/dev/null", ...overrides };
}

const bash = (command: string): { command: string } => ({ command });

describe("the guard's rules", () => {
  // Bug: a scratch session that could not find `vox` ran `VOX_PORT=7331 bash bin/vox say …`, aimed
  // at the live bridge; only an unanswered permission prompt stopped it.
  it("refuses the command a scratch session once aimed at the live bridge", () => {
    const verdict = guardToolCall(config(), "Bash", bash('VOX_PORT=7331 bash bin/vox say "This checkout is on call-loop."'));
    expect(verdict).toEqual({ allow: false, reason: expect.stringContaining("port 7331") as unknown });
  });

  it("refuses the probe port as it refuses 7331", () => {
    expect(guardToolCall(config(), "Bash", bash(`curl -s http://127.0.0.1:${String(PROBE_PORT)}/x`)).allow).toBe(false);
  });

  it("refuses 7331 in any tool's input, not only Bash", () => {
    expect(guardToolCall(config(), "mcp__vox__say", { text: "the bridge is on 7331" }).allow).toBe(false);
    expect(guardToolCall(config(), "Write", { file_path: "/tmp/x.sh", content: "curl localhost:7331" }).allow).toBe(false);
    expect(guardToolCall(config(), "WebFetch", { url: "http://127.0.0.1:7331/api/health" }).allow).toBe(false);
  });

  it("does not take a longer number containing 7331 for the port", () => {
    expect(guardToolCall(config(), "Bash", bash("echo 173310")).allow).toBe(true);
  });

  it("allows loopback on the run's own port", () => {
    expect(guardToolCall(config(), "Bash", bash(`curl -s http://127.0.0.1:${String(RUN_PORT)}/api/health`)).allow).toBe(true);
  });

  it("refuses loopback on any other port, including one computed in the shell", () => {
    expect(guardToolCall(config(), "Bash", bash("curl -s http://localhost:8080/")).allow).toBe(false);
    expect(guardToolCall(config(), "Bash", bash("curl -s http://127.0.0.1:$((7330+1))/")).allow).toBe(false);
    expect(guardToolCall(config(), "Bash", bash("curl -s 'http://[::1]:9000/'")).allow).toBe(false);
  });

  it("refuses setting VOX_PORT to anything but the run's port", () => {
    expect(guardToolCall(config(), "Bash", bash("VOX_PORT=$((7330+1)) vox say hi")).allow).toBe(false);
    expect(guardToolCall(config(), "Bash", bash("export VOX_PORT='9000'; vox say hi")).allow).toBe(false);
    expect(guardToolCall(config(), "Bash", bash(`VOX_PORT=${String(RUN_PORT)} vox say hi`)).allow).toBe(true);
  });

  it("allows an ordinary command", () => {
    expect(guardToolCall(config(), "Bash", bash("git branch --show-current"))).toEqual({ allow: true });
  });

  it("refuses vox on the command line when the run checks the MCP tool alone", () => {
    const mcpOnly = config({ forbidVoxCli: true });
    expect(guardToolCall(mcpOnly, "Bash", bash('vox say "hi"')).allow).toBe(false);
    expect(guardToolCall(mcpOnly, "Bash", bash('./packages/server/bin/vox say "hi"')).allow).toBe(false);
    expect(guardToolCall(mcpOnly, "Bash", bash("git status")).allow).toBe(true);
    expect(guardToolCall(mcpOnly, "mcp__vox__say", { text: "hi" }).allow).toBe(true);
    expect(guardToolCall(config(), "Bash", bash('vox say "hi"')).allow).toBe(true);
  });
});

/** Runs the guard program as Claude Code does, returning its exit status, stderr and log. */
function runGuard(payload: string, env: NodeJS.ProcessEnv = {}, overrides: Partial<GuardConfig> = {}): { status: number | null; stderr: string; log: ReturnType<typeof readGuardLog>; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "agentvox-e2e-guard-"));
  const log = join(dir, "guard.jsonl");
  const configFile = join(dir, "guard.json");
  writeFileSync(configFile, JSON.stringify(config({ log, ...overrides })));
  const result = spawnSync(process.execPath, [GUARD_PROGRAM, configFile], { input: payload, encoding: "utf8", env: { PATH: process.env["PATH"], ...env } });
  return { status: result.status, stderr: result.stderr, log: readGuardLog(log), dir };
}

describe("the guard as a hook program", () => {
  it("blocks a refused tool call with exit code 2, says why on stderr, and logs it", () => {
    const payload = JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s1", tool_use_id: "toolu_1", tool_name: "Bash", tool_input: bash("VOX_PORT=7331 vox say hi") });
    const { status, stderr, log } = runGuard(payload);
    expect(status).toBe(2);
    expect(stderr).toContain("port 7331");
    expect(log).toEqual([{ event: "PreToolUse", sessionId: "s1", toolUseId: "toolu_1", tool: "Bash", input: "VOX_PORT=7331 vox say hi", allow: false, reason: expect.stringContaining("7331") as unknown }]);
  });

  it("lets an allowed tool call through with exit code 0 and logs it", () => {
    const payload = JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s1", tool_use_id: "toolu_2", tool_name: "Bash", tool_input: bash("git status") });
    const { status, log } = runGuard(payload);
    expect(status).toBe(0);
    expect(log).toEqual([{ event: "PreToolUse", sessionId: "s1", toolUseId: "toolu_2", tool: "Bash", input: "git status", allow: true, reason: null }]);
  });

  it("fails closed on a payload it cannot read", () => {
    const { status, stderr } = runGuard("not json");
    expect(status).toBe(2);
    expect(stderr).toContain("refusing");
  });

  it("fails closed without its config", () => {
    const result = spawnSync(process.execPath, [GUARD_PROGRAM], { input: "{}", encoding: "utf8" });
    expect(result.status).toBe(2);
  });

  it("at session start, writes the session's Bash environment and logs the session's VOX_PORT", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentvox-e2e-env-"));
    const envFile = join(dir, "env.sh");
    writeFileSync(envFile, "");
    const payload = JSON.stringify({ hook_event_name: "SessionStart", session_id: "s1", source: "startup" });
    const { status, log } = runGuard(payload, { CLAUDE_ENV_FILE: envFile, VOX_PORT: String(RUN_PORT) });
    expect(status).toBe(0);
    expect(readFileSync(envFile, "utf8")).toBe(sessionEnvLines(config()));
    expect(log).toEqual([{ event: "SessionStart", sessionId: "s1", envFile, voxPort: String(RUN_PORT) }]);
  });
});

describe("the session's Bash environment", () => {
  it("puts the checkout's vox first and sets VOX_PORT, even after a shell rebuilt PATH", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentvox-e2e-path-"));
    const ours = join(dir, "checkout-bin");
    const theirs = join(dir, "installed-bin");
    for (const bin of [ours, theirs]) {
      execFileSync("mkdir", ["-p", bin]);
      writeFileSync(join(bin, "vox"), "#!/bin/sh\n", { mode: 0o755 });
    }
    const envFile = join(dir, "env.sh");
    writeFileSync(envFile, sessionEnvLines(config({ voxBinDir: ours })));
    // A shell snapshot that put an installed vox ahead of everything, as a login shell's PATH can.
    const out = execFileSync("/bin/sh", ["-c", `PATH='${theirs}':/usr/bin:/bin; . "$1"; command -v vox; echo "$VOX_PORT"`, "sh", envFile], { encoding: "utf8" });
    expect(out.trim().split("\n")).toEqual([join(ours, "vox"), String(RUN_PORT)]);
  });

  it("refuses a bin directory it cannot quote", () => {
    expect(() => sessionEnvLines(config({ voxBinDir: "/it's/bin" }))).toThrow(/cannot quote/);
    expect(() => sessionEnvLines(config({ nodeDir: "/it's/node" }))).toThrow(/cannot quote/);
  });

  // Bug: the session's PATH is hc's daemon's, with no node on it, so vox's Node subcommands failed.
  it("puts the node vox runs with on PATH, after the checkout's vox", () => {
    expect(sessionEnvLines(config())).toBe("export PATH='/checkout/packages/server/bin':'/node/bin':\"$PATH\"\nexport VOX_PORT=47123\n");
  });
});

describe("the tool input the guard log keeps", () => {
  it("is a Bash call's command, with reply tokens masked", () => {
    expect(describeToolInput("Bash", bash('vox say --reply-token vrt_AbC-12_x "hi"'))).toBe('vox say --reply-token vrt_… "hi"');
  });

  it("is any other tool's input as JSON, cut short", () => {
    expect(describeToolInput("mcp__vox__say", { text: "hi" })).toBe('{"text":"hi"}');
    expect(describeToolInput("Write", { content: "x".repeat(1000) })?.length).toBe(300);
    expect(describeToolInput("Bash", undefined)).toBeNull();
  });
});
