/**
 * UAT for the `vox` command line: the real script runs as a subprocess, as Claude's Bash tool
 * or a user's shell would run it.
 *
 * `vox say` runs against the real `/api/*` routes with fake dependencies; the tests check what
 * reaches the bridge (field decoding, the session tag) and what Claude sees (stdout, stderr,
 * exit status). The Node subcommands (`start`, `mcp`, `--version`) run from an installed-looking
 * copy of the package reached through a PATH symlink, whose `dist/` entries link to the run's
 * bundle of the current sources (`test/support/server-build.ts`), so dispatch is exercised end to
 * end without the checkout's own build.
 *
 * @see https://curl.se/docs/manpage.html#--data-urlencode
 * @see https://url.spec.whatwg.org/#application/x-www-form-urlencoded
 * @see https://tc39.es/ecma262/#sec-trimstring
 * @see https://code.claude.com/docs/en/env-vars (CLAUDE_CODE_SESSION_ID)
 */
import { spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { connect, createServer, type Socket } from "node:net";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  CommandDispatcher,
  CommandRefusal,
  type CommandAnswer,
  type CommandHandlers,
} from "../../src/bridge/commands.js";
import { registerApiRoutes, type SayCall } from "../../src/http/api.js";
import { registerShellRoutes } from "../../src/http/shell-api.js";
import { ShellAgentAdapter } from "../../src/shell/adapter.js";
import { socketFetch } from "../../src/socket-http.js";
import { registerBridgeRoutes } from "../../src/http/bridge-api.js";
import { registerCommandRoutes } from "../../src/http/commands-api.js";
import { pageBindingGeneration, postSocketJson, startCall } from "../http/helpers.js";
import { Router, sendJson } from "../../src/http/router.js";
import {
  BRIDGE_STOP_PATH,
  listenResultSchema,
  SAY_EMPTY_MESSAGE,
  SAY_HOLDS_REPLY_TOKEN_MESSAGE,
  SAY_MAX_CHARS,
  SAY_RESULT_TEXT,
  SAY_TOKEN_BUDGET,
  estimateSayTokens,
  bridgeSocketPath,
  sayTooLongMessage,
  sayTooManyTokensMessage,
  type CommandArgs,
  type ShellEndCallerNotice,
  type BridgeState,
  type StopBridgeResponse,
  type CommandResult,
  type SayOutcome,
  type SurfaceIdentity,
} from "@agtvox/contracts";
import { readPackageVersion } from "../../src/package-version.js";
import { callBridge as oldCallBridge } from "../fixtures/old-clients/call-bridge.js";
import {
  ACCESS_DENIED,
  HANG,
  DOCUMENTED_RULES,
  EXPIRE_CALLS,
  REMOVE_DELETE_MARKERS,
  lifecycleAnswer,
  startFakeS3,
  versioningAnswer,
  type FakeS3,
} from "./fake-s3.js";
import {
  DIGITS_AT_CAP,
  englishOfLength,
  ENGLISH_AT_CAP,
  MIXED_AT_BUDGET,
  MIXED_ONE_OVER_BUDGET,
  PUNCTUATION_AT_CAP,
} from "../say-texts.js";
import { listen, listenPrivately, postJson, type RunningServer, type RunningSocket } from "../http/helpers.js";
import { guardedPath } from "../support/no-real-claude.js";
import { isRunning } from "../../src/util/process-liveness.js";
import { own, ownPidFile } from "../support/owned-children.js";
import { privateHome } from "../support/private-home.js";
import { CLI_BUNDLE, MCP_BUNDLE } from "../support/server-build.js";
import { FORMER_BUILT_IN_USER_NAME } from "../support/former-user-name.js";
import { startBridge } from "../conformance/bridge-fixture.js";
import { fakeStore } from "../mailbox/fake-store.js";
import { FAST_MAILBOX_TIMINGS, openOnPhone } from "../mailbox/fake-phone.js";
import { openRejoinResponse } from "../../src/mailbox/rejoin-wire.js";
import { DEFAULT_REPLY_HEARD_WINDOW_MS } from "../../src/core/reply-tracker.js";

const SCRIPT = fileURLToPath(new URL("../../bin/vox", import.meta.url));
let shellAdapter: ShellAgentAdapter | null = null;

describe("voice-shell-session skill", () => {
  const skill = readFileSync(new URL("../../../../agent-plugins/agentvox/skills/voice-shell-session/SKILL.md", import.meta.url), "utf8");
  const actions = ["session start", "listen", "say", "session end"];

  it("bug: invitation recovery guidance omits the private-socket trust boundary", () => {
    const spec = readFileSync(new URL("../../../../docs/superpowers/specs/2026-12-02-shell-agent-sessions.md", import.meta.url), "utf8");
    for (const guide of [skill, spec]) {
      expect(guide).toMatch(/any process with access to the (?:bridge’s )?private socket can recover\s+a pending invitation/i);
    }
  });

  it("bug: the skill names commands or flags that the installed vox CLI refuses", async () => {
    const opts = { command: installFixture({ built: true }), env: NODE_SUBCOMMAND_ENV, timeoutMs: 12_000 };
    const commands = [...skill.matchAll(/`(vox [^`\n]+)`|^ *(vox [^`\n]+)$/gm)].map((match) => {
      const example = match[1] ?? match[2] ?? "";
      // Examples use plain arguments and quoted single-word substitutions. Execute their argv
      // directly so this test checks the CLI without executing shell syntax from a Markdown file.
      return example.trim().replace(/ +&$/, "").split(/ +/).slice(1);
    });
    const usedFlags = commands.flat();
    for (const [flag] of skill.matchAll(/--[a-z][a-z-]*/g)) expect(usedFlags).toContain(flag);
    const actionOf = (args: readonly string[]): string => args.slice(0, args[0] === "session" ? 2 : 1).join(" ");
    expect([...new Set(commands.map(actionOf))]).toEqual(actions);

    const wrongSession = "10000000-0000-4000-8000-000000000001";
    const requestId = "skill-request";
    const reply = "The release is ready.";
    let sessionId: string | undefined;
    for (const command of commands) {
      const action = actionOf(command);
      const follow = command.includes("--follow");
      const args = command.map((arg) => {
        if (arg === '"$session_id"') {
          if (sessionId === undefined) throw new Error("The skill must start the session before using its ID.");
          return follow ? wrongSession : sessionId;
        }
        if (arg === '"$request_id"') return requestId;
        if (arg === '"$reply"') return reply;
        return arg;
      });
      if (action === "listen" && !follow) {
        if (shellAdapter === null) throw new Error("Start did not bind a shell session.");
        await shellAdapter.post({ id: requestId, exchange: [{ speaker: "user", text: "Check the release." }] });
      }
      const result = await run(args, opts);
      expect(result.code, `vox ${args.join(" ")}\n${result.stderr}`).toBe(follow ? 5 : 0);
      if (action === "session start") {
        const parsed = z.object({ sessionId: z.uuid(), link: z.url() }).parse(JSON.parse(result.stdout));
        // The first step names the fields that it reads from the actual CLI response.
        const documentedKeys = [...skill.matchAll(/returned `(\w+)`/g)].map((match) => match[1]);
        expect(documentedKeys).toEqual(Object.keys(parsed));
        sessionId = parsed.sessionId;
      }
      if (action === "listen" && !follow) expect(result.stdout).toContain(`Request: ${requestId}\n`);
    }
    expect(commands.some((args) => actionOf(args) === "listen" && args.includes("--follow"))).toBe(true);
    expect(events).toEqual([{ sessionId, shellSessionId: sessionId, requestId, text: reply }]);
    expect(shellAdapter?.closed).toBe(true);
  }, 30_000);

  it("bug: the skill's exit-code table drifts from the CLI's status definitions", async () => {
    const opts = { command: installFixture({ built: true }), env: NODE_SUBCOMMAND_ENV, timeoutMs: 12_000 };
    const expected: string[][] = [];
    for (const action of actions) {
      const help = await run([...action.split(" "), "--help"], opts);
      expect(help.code, help.stderr).toBe(0);
      if (action === "listen") {
        const documentedWait = /waits (\d+) seconds\s+by default/.exec(skill)?.[1];
        expect(documentedWait).toBeDefined();
        expect(help.stdout).toContain(`default wait: ${documentedWait ?? ""} seconds`);
      }
      const codes = help.stdout.split("Exit codes:\n")[1] ?? "";
      const statuses = [...codes.matchAll(/^ {2}(\d+) (.+)$/gm)];
      expect(statuses.length, `vox ${action} --help must list exit codes`).toBeGreaterThan(0);
      for (const [, code, meaning] of statuses) expected.push([action, code ?? "", meaning ?? ""]);
    }
    const table = skill.split("\n").filter((line) => line.startsWith("|")).slice(2);
    expect(table.map((row) => row.split("|").slice(1, -1).map((cell) => cell.trim().replace(/^`|`$/g, ""))))
      .toEqual(expected);
  }, 30_000);

  it("bug: the documented replay skips a saved reply before its first send or uses the wrong default wait", async () => {
    const command = installFixture({ built: true });
    const started = await run(["session", "start", "--json"], { command });
    const { sessionId } = z.object({ sessionId: z.uuid() }).parse(JSON.parse(started.stdout));
    const adapter = shellAdapter;
    if (adapter === null) throw new Error("expected shell binding");
    await adapter.post({ id: "first", exchange: [{ speaker: "user", text: "Check the release." }] });
    await adapter.post({ id: "second", exchange: [{ speaker: "user", text: "Check the build." }] });
    const listenExample = /`vox (listen --session "\$session_id") &`/.exec(skill)?.[1];
    const replayExample = /\x60{3}bash\n([\s\S]*?)\n\s*\x60{3}/.exec(skill)?.[1];
    if (listenExample === undefined || replayExample === undefined) throw new Error("expected the documented listen and replay examples");
    const waits = vi.spyOn(adapter, "listen");
    const listen = () => run(listenExample.replace('"$session_id"', sessionId).split(" "), { command });
    const first = await listen();
    expect(first.stdout).toContain("Request: first");
    expect(waits.mock.calls[0]?.[1]).toBe(45_000);
    // The persisted record exists, but the host stopped before it ran say.
    const saved = { reply: "The release is ready.", disposition: "pending" };
    const clock = vi.spyOn(Date, "now");
    clock.mockReturnValue(Date.now() + 11_000);
    try {
      const replay = await listen();
      expect(replay.stdout).toContain("Request: first");
      const env = { PATH: `${dirname(command)}:${NODE_PATH}`, session_id: sessionId,
        request_id: /^Request: (.+)$/m.exec(replay.stdout)?.[1] ?? "", ...saved };
      const executeReplay = (disposition: string) => run(["-c", replayExample], {
        command: "/bin/bash", env: { ...env, disposition },
      });
      expect(await executeReplay("completed")).toMatchObject({ code: 0, stdout: "" });
      expect(events).toHaveLength(0);
      expect(await executeReplay(saved.disposition)).toMatchObject({ code: 0, stdout: expect.stringContaining("Sent") as unknown });
      expect((await listen()).stdout).toContain("Request: second");
    } finally {
      clock.mockRestore();
    }
    expect(events.map(({ requestId, text }) => ({ requestId, text }))).toEqual([{ requestId: "first", text: saved.reply }]);
  }, 15_000);

});

describe("shell session CLI", () => {
  it.each([{ flag: ["--request", ""] }, { flag: ["--request="] }])("bug: legacy say silently drops an explicitly empty request ID ($flag)", async ({ flag }) => {
    expect((await run(["say", ...flag, "Done."])).code).toBe(2);
    expect(events).toEqual([]);
  });

  it.each(["x".repeat(65), "😀".repeat(65)])("bug: say accepts an over-limit reply token with no bridge", async (token) => {
    const bridgePort = await freePort();
    expect(await run(["say", "--reply-token", token, "Done."], { env: { VOX_PORT: String(bridgePort) } }))
      .toMatchObject({ code: 2, stdout: "", stderr: expect.stringContaining("--reply-token exceeds 64 characters") as unknown });
  });

  it("lists the full MCP tool set in top-level help", async () => {
    const help = (await run(["--help"])).stdout;
    expect(help).toContain('run the stdio MCP server for `say`, `listen`, `doctor`, `ring` and `ready`');
    expect(help).toContain("voice-shell-session skill");
    expect(help).toContain("npx skills add mike-north/agentvox");
  });

  it("starts, listens to the oldest request, and ends by exact ID", async () => {
    const started = await run(["session", "start", "--json"]);
    expect(started.code).toBe(0);
    const session: unknown = JSON.parse(started.stdout);
    if (typeof session !== "object" || session === null || !("sessionId" in session) || typeof session.sessionId !== "string" || !("link" in session) || typeof session.link !== "string") throw new Error("missing shell session response");
    expect(session.link).toMatch(/^https?:\/\//);
    const id = session.sessionId;
    await shellAdapter?.post({ id: "oldest", exchange: [{ speaker: "user", text: "First request" }] });
    expect(await run(["listen", "--session", id, "--timeout", "0"])).toMatchObject({ code: 0, stdout: "Request: oldest\nUser: First request\n" });
    expect((await run(["listen", "--session", id, "--timeout", "0"])).code).toBe(6);
    expect((await run(["session", "end", "--session", "10000000-0000-4000-8000-000000000001"])).code).toBe(5);
    expect((await run(["session", "end", "--session", id])).code).toBe(0);
    expect((await run(["listen", "--session", id, "--timeout", "0"])).code).toBe(5);
  }, 20_000);

  // Issue #268: an end whose notice the call could not take yet says the caller was not told.
  it.each([
    ["handed-to-call", "Shell session ended.\n"],
    ["held-for-call", "Shell session ended, but the caller has not been told yet: the call could not accept the notice. Agent Vox holds it and speaks it to that call once it can.\n"],
  ] as const)("reports a %s session-end notice", async (notice, stdout) => {
    const started = await run(["session", "start", "--json"]);
    const { sessionId } = JSON.parse(started.stdout) as { sessionId: string };
    endNotice = notice;
    expect(await run(["session", "end", "--session", sessionId])).toEqual({ code: 0, stdout, stderr: "" });
  }, 20_000);

  it("bug: Claude-tool session start rebinds or mints on an existing bridge", async () => {
    const id = "10000000-0000-4000-8000-000000000001";
    const original = shellAdapter = new ShellAgentAdapter(id);
    const result = await run(["session", "start"], { env: { CLAUDECODE: "1" } });
    expect(result).toEqual({ code: 1, stdout: "", stderr: "vox: phone links must be requested by typing /agentvox:link yourself in the session.\n" });
    expect(shellAdapter).toBe(original);
    expect(mints).toEqual([]);
  });

  function ownedStartup(bridgePort: number, directory: string, name: string, extraEnv: NodeJS.ProcessEnv = {}, childPreload = "", parentPreload = "") {
    const pidFile = join(directory, `${name}.pid`);
    const preload = join(directory, `${name}.mjs`);
    const release = join(directory, "release");
    ownPidFile(pidFile);
    writeFileSync(preload, `
import { existsSync, writeFileSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
if (process.argv.includes("--shell-id")) {
  ${childPreload}
  writeFileSync(process.env.SHELL_TEST_PID, String(process.pid));
  for (let i = 0; i < 400 && !existsSync(${JSON.stringify(release)}); i++) await setTimeout(10);
} else {
  ${parentPreload}
}
`);
    const child = own(spawn(installFixture({ built: true }), ["session", "start", "--json"], {
      env: { ...NODE_SUBCOMMAND_ENV, VOX_PORT: String(bridgePort), CLAUDECODE: "1",
        NODE_OPTIONS: `--import=${preload}`, SHELL_TEST_PID: pidFile, ...extraEnv },
      cwd: SCRATCH_CWD,
      stdio: ["ignore", "pipe", "pipe"],
    }));
    let stdout = "";
    let stderr = "";
    if (parentPreload === "") child.stdout.setEncoding("utf8").on("data", (part: string) => { stdout += part; });
    child.stderr.setEncoding("utf8").on("data", (part: string) => { stderr += part; });
    const result = new Promise<RunResult>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => { resolve({ code, stdout, stderr }); });
    });
    return { child, result, pidFile, release };
  }

  it("bug: concurrent starts accept the winner's generic health for an unbound session", async () => {
    const bridgePort = await freePort();
    const directory = mkdtempSync(join(tmpdir(), "vox-racing-starts-"));
    const left = ownedStartup(bridgePort, directory, "left");
    const right = ownedStartup(bridgePort, directory, "right");
    await expect.poll(async () => {
      for (const startup of [left, right]) {
        if (startup.child.exitCode !== null && !existsSync(startup.pidFile)) {
          throw new Error(`startup exited before launching its child: ${(await startup.result).stderr}`);
        }
      }
      return [left, right].every(({ pidFile }) => existsSync(pidFile));
    }, { timeout: 8000 }).toBe(true);
    writeFileSync(left.release, "");
    const results = await Promise.all([left.result, right.result]);
    const successful = results.filter((result) => result.code === 0);
    expect(successful).toHaveLength(1);
    const session: unknown = JSON.parse(successful[0]?.stdout ?? "");
    const health = await socketFetch(bridgePort, TEST_HOME)(`http://127.0.0.1:${String(bridgePort)}/api/shell/status`);
    expect(await health.json()).toMatchObject({ shell: { id: (session as { sessionId: string }).sessionId } });
    expect(results.find((result) => result.code !== 0)?.stdout).toBe("");
  }, 15_000);

  // A coding agent's sandbox (Codex's default) denied writes under ~/.agentvox, and session start
  // said only that its bridge did not start: the bridge's reason went to output nobody reads.
  it.skipIf(process.getuid?.() === 0)("bug: a bridge the system will not let start gives session start no reason", async () => {
    const home = join(privateHome(), "locked");
    mkdirSync(home, { mode: 0o500 });
    const bridgePort = await freePort();
    const child = own(spawn(installFixture({ built: true }), ["session", "start", "--json"], {
      env: { ...NODE_SUBCOMMAND_ENV, HOME: home, VOX_PORT: String(bridgePort) },
      cwd: SCRATCH_CWD,
      stdio: ["ignore", "pipe", "pipe"],
    }));
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (part: string) => { stdout += part; });
    child.stderr.setEncoding("utf8").on("data", (part: string) => { stderr += part; });
    const code = await new Promise<number | null>((resolve) => { child.once("close", resolve); });
    expect({ code, stdout, stderr }).toEqual({
      code: 4,
      stdout: "",
      stderr: "vox: owned bridge did not start: Agent Vox won't start: it is not allowed to write in ~/.agentvox (EACCES). If a sandbox runs this command, such as a coding agent's, allow it to write to ~/.agentvox and start again.\n",
    });
  }, 15_000);

  // A refusal met while the bridge listens (after its settings are read) reaches session start too,
  // not only one met before the bridge reads anything.
  it("tells session start why its bridge refused to listen", async () => {
    const home = privateHome();
    mkdirSync(join(home, ".agentvox"), { mode: 0o700 });
    mkdirSync(join(home, ".agentvox", "run"), { mode: 0o750 });
    const bridgePort = await freePort();
    const child = own(spawn(installFixture({ built: true }), ["session", "start", "--json"], {
      env: { ...NODE_SUBCOMMAND_ENV, HOME: home, VOX_PORT: String(bridgePort) },
      cwd: SCRATCH_CWD,
      stdio: ["ignore", "pipe", "pipe"],
    }));
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (part: string) => { stdout += part; });
    child.stderr.setEncoding("utf8").on("data", (part: string) => { stderr += part; });
    const code = await new Promise<number | null>((resolve) => { child.once("close", resolve); });
    expect({ code, stdout, stderr }).toEqual({
      code: 4,
      stdout: "",
      stderr: "vox: owned bridge did not start: Agent Vox won't start: ~/.agentvox/run must belong to you and be private (chmod 700 ~/.agentvox/run).\n",
    });
  }, 15_000);

  it("bug: interrupted session startup leaves its detached bridge running", async () => {
    const bridgePort = await freePort();
    const directory = mkdtempSync(join(tmpdir(), "vox-abandoned-start-"));
    const startup = ownedStartup(bridgePort, directory, "owned");
    await expect.poll(() => existsSync(startup.pidFile), { timeout: 4000 }).toBe(true);
    const pid = Number(readFileSync(startup.pidFile, "utf8"));
    expect(startup.child.kill("SIGTERM")).toBe(true);
    const outcome = await startup.result;
    writeFileSync(startup.release, "");
    expect(outcome).toMatchObject({ code: 6, stdout: "" });
    await expect.poll(() => isRunning(pid), { timeout: 5000 }).toBe(false);
    await expect(socketFetch(bridgePort, TEST_HOME)(`http://127.0.0.1:${String(bridgePort)}/api/health`)).rejects.toThrow();
  }, 15_000);

  it.each(["signal", "timeout"])("bug: a blocked startup pipe leaves the provisional bridge running after %s", async (interruption) => {
    const bridgePort = await freePort();
    const directory = mkdtempSync(join(tmpdir(), "vox-blocked-start-"));
    const writing = join(directory, "writing");
    const startup = ownedStartup(bridgePort, directory, "blocked", {}, "", `
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = (text, callback) => {
        write("x".repeat(2_000_000));
        writeFileSync(${JSON.stringify(writing)}, "");
        return write(text, callback);
      };
    `);
    writeFileSync(startup.release, "");
    await expect.poll(() => existsSync(writing), { timeout: 5000 }).toBe(true);
    const pid = Number(readFileSync(startup.pidFile, "utf8"));
    expect(isRunning(pid)).toBe(true);
    const exited = new Promise<number | null>((resolve) => { startup.child.once("exit", resolve); });
    if (interruption === "signal") expect(startup.child.kill("SIGTERM")).toBe(true);
    expect(await exited).toBe(interruption === "signal" ? 6 : 8);
    await expect.poll(() => isRunning(pid), { timeout: 5000 }).toBe(false);
  }, 15_000);

  it("bug: a blocked reused-bridge startup write loses its join record", async () => {
    const command = installFixture({ built: true });
    const directory = mkdtempSync(join(tmpdir(), "vox-reused-blocked-"));
    const preload = join(directory, "block-output.mjs");
    writeFileSync(preload, `
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (text, callback) => {
  write("x".repeat(2_000_000));
  return write(text, callback);
};
`);
    const child = own(spawn(command, ["session", "start", "--json"], {
      cwd: SCRATCH_CWD, env: { ...NODE_SUBCOMMAND_ENV, VOX_PORT: String(port), NODE_OPTIONS: `--import=${preload}` },
      stdio: ["ignore", "pipe", "pipe"],
    }));
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (text: string) => { stderr += text; });
    const code = await new Promise<number | null>((resolve) => { child.once("exit", resolve); });
    expect(code).toBe(8);
    const id = /--session ([a-f0-9-]+)/.exec(stderr)?.[1];
    if (id === undefined) throw new Error("expected a recovery session ID");
    const initial = shellAdapter;
    expect(initial?.id).toBe(id);
    const recovered = await run(["session", "start", "--session", id, "--json"], { command });
    expect(recovered.code).toBe(0);
    expect(JSON.parse(recovered.stdout)).toMatchObject({ sessionId: id, link: expect.any(String) as unknown });
    expect((await run(["session", "start", "--session", "10000000-0000-4000-8000-000000000001", "--json"], { command })).code).toBe(5);
    expect(shellAdapter).toBe(initial);
  }, 10_000);

  it("bug: detached startup survives a failed call after the parent disconnects", async () => {
    const bridgePort = await freePort();
    const directory = mkdtempSync(join(tmpdir(), "vox-start-failed-call-"));
    const voiceEntered = join(directory, "voice-entered");
    const voiceRelease = join(directory, "voice-release");
    const startup = ownedStartup(bridgePort, directory, "failed-call", { OPENAI_API_KEY: "synthetic-key" },
      `globalThis.fetch = async () => {
        writeFileSync(${JSON.stringify(voiceEntered)}, "");
        for (let i = 0; i < 600 && !existsSync(${JSON.stringify(voiceRelease)}); i++) await setTimeout(10);
        return new Response('{"error":{"message":"synthetic voice failure"}}', { status: 400 });
      };`);
    await expect.poll(() => existsSync(startup.pidFile), { timeout: 4000 }).toBe(true);
    const pid = Number(readFileSync(startup.pidFile, "utf8"));
    const base = `http://127.0.0.1:${String(bridgePort)}`;
    const local = socketFetch(bridgePort, TEST_HOME);
    expect(startup.child.kill("SIGSTOP")).toBe(true);
    try {
      writeFileSync(startup.release, "");
      await expect.poll(async () => (await local(base + "/api/health").catch(() => null))?.ok, { timeout: 5000 }).toBe(true);
      const call = startCall(base, { clientId: "startup-test" });
      void call.catch(() => undefined);
      await expect.poll(() => existsSync(voiceEntered), { timeout: 5000 }).toBe(true);
      expect(startup.child.kill("SIGKILL")).toBe(true);
      expect((await startup.result).stdout).toBe("");
      expect(isRunning(pid)).toBe(true);
      writeFileSync(voiceRelease, "");
      await expect.poll(() => isRunning(pid), { timeout: 5000 }).toBe(false);
      await expect(local(base + "/api/health")).rejects.toThrow();
    } finally {
      startup.child.kill("SIGCONT");
      writeFileSync(voiceRelease, "");
    }
  }, 20_000);

  it("bug: failed mailbox mint leaves the newly spawned idle bridge detached", async () => {
    const bridgePort = await freePort();
    const directory = mkdtempSync(join(tmpdir(), "vox-mint-failed-start-"));
    const s3 = await startFakeS3();
    try {
      const startup = ownedStartup(bridgePort, directory, "mint-failed", {
        VOX_MAILBOX_BUCKET: "synthetic-start-bucket",
        AWS_REGION: "us-east-1",
        AWS_ENDPOINT_URL: s3.endpoint,
        NODE_EXTRA_CA_CERTS: s3.certificatePath,
        AWS_ACCESS_KEY_ID: "not-real",
        AWS_SECRET_ACCESS_KEY: "not-real",
      });
      writeFileSync(startup.release, "");
      expect(await startup.result).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("cannot make shell join link") as unknown });
      expect(s3.requests.some((entry) => entry.startsWith("PUT /synthetic-start-bucket/calls/"))).toBe(true);
      const pid = Number(readFileSync(startup.pidFile, "utf8"));
      await expect.poll(() => isRunning(pid), { timeout: 5000 }).toBe(false);
    } finally {
      await s3.close();
    }
  }, 15_000);

  it("waits for a request and distinguishes timeout and missing bridge", async () => {
    const id = "10000000-0000-4000-8000-000000000001";
    shellAdapter = new ShellAgentAdapter(id);
    const waiting = run(["listen", "--session", id, "--timeout", "15"]);
    await expect.poll(() => shellAdapter?.waiting, { timeout: 10_000 }).toBe(true);
    await shellAdapter.post({ id: "new", exchange: [{ speaker: "voice", text: "Context" }, { speaker: "user", text: "Now" }] });
    expect(await waiting).toMatchObject({ code: 0, stdout: "Request: new\nVoice model: Context\nUser: Now\n" });
    shellAdapter.reply("new", () => "sent");
    expect((await run(["listen", "--session", id, "--timeout", "0"])).code).toBe(3);
    const unused = await freePort();
    expect((await run(["listen", "--session", id], { env: { VOX_PORT: String(unused) } })).code).toBe(4);
  }, 20_000);
});
it.each(["CLI", "MCP"] as const)("tells a waiting shell agent when its standby reply goes unheard (%s)", async (surface) => {
  const shellId = "10000000-0000-4000-8000-000000000001";
  const requestId = "d_standby";
  const reply = "The build is ready for review.";
  const notHeard = "Speech not confirmed for this reply. Put your reply in the terminal. The request is complete. Do not send it again.";
  const h = await startBridge(0, { home: TEST_HOME, standbyEnabled: true });
  const env = { ...NODE_SUBCOMMAND_ENV, HOME: TEST_HOME, VOX_PORT: String(h.port), VOX_SESSION: shellId };
  const client = new Client({ name: "standby-parity-test", version: "1" });
  const cli = installFixture({ built: true });
  try {
    if (surface === "MCP") {
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [MCP_BUNDLE], env, stderr: "pipe" }));
    }
    expect(await h.server.startShellSession(shellId)).toBe(true);
    await h.server.createVoiceSession({ sdpOffer: "v=0 offer", clientId: "tab-1", userName: null, standbyCues: true });
    h.voiceEvent({ event_id: "ready", type: "session.started", session: { id: "live_1" } });
    h.voiceEvent({ event_id: "input", type: "session.input_transcript.delta", delta: "Check the build", start_ms: 1000, end_ms: 1500 });
    h.voiceEvent({ event_id: "delegate", type: "session.delegation.created", offset_ms: 1600, delegation: { id: requestId, target: "client", type: "delegation" } });
    await expect.poll(() => h.server.shellStatus()?.queued).toBe(1);

    const waitForReply = (timeout: number, expected: object) => surface === "CLI"
      ? run(["listen", "--json", "--timeout", String(timeout)], { command: cli, env }).then(({ code, stdout }) => {
        expect(code).toBe(0);
        expect(JSON.parse(stdout)).toMatchObject(expected);
      })
      : client.callTool({ name: "listen", arguments: { timeout } }).then((result) => {
        expect(result).toMatchObject({ isError: false, structuredContent: expected });
      });
    const sayReply = (expected: string) => surface === "CLI"
      ? run(["say", "--request", requestId, reply], { command: cli, env }).then((result) => {
        expect(result).toEqual({ code: 0, stdout: expected + "\n", stderr: "" });
      })
      : client.callTool({ name: "say", arguments: { requestId, text: reply } }).then((result) => {
        expect(result).toMatchObject({ isError: false, content: [{ type: "text", text: expected }] });
      });

    await waitForReply(0, { outcome: "request", request: { id: requestId } });
    h.voiceEvent({ event_id: "paused", type: "session.paused" });
    await sayReply("Sent to the voice agent.");
    const notice = waitForReply(6, { outcome: "reply-not-heard", requestId });
    // Cleanup owns the call even if the listener disconnects or the assertions fail.
    void notice.catch(() => undefined);
    await expect.poll(() => h.server.shellStatus()?.waiting, { timeout: 5_000 }).toBe(true);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      h.voiceEvent({ event_id: "resumed", type: "session.resumed" });
      await vi.advanceTimersByTimeAsync(DEFAULT_REPLY_HEARD_WINDOW_MS);
      expect(h.server.shellStatus()?.waiting).toBe(true);
      await vi.advanceTimersByTimeAsync(DEFAULT_REPLY_HEARD_WINDOW_MS);
    } finally {
      vi.useRealTimers();
    }
    await notice;
    await sayReply(notHeard);
    expect(h.voiceSends().filter((event) => event.type === "session.commentary.append" && event.content.includes(reply))).toHaveLength(2);
  } finally {
    await client.close();
    await h.server.endVoice(null);
    await h.server.close();
  }
}, 15_000);

it.each(["CLI", "MCP"] as const)("bug: a reply notice is lost when %s disconnects after reservation", async (surface) => {
  const id = "10000000-0000-4000-8000-000000000001";
  const requestId = "unheard-reply";
  const command = installFixture({ built: true });
  const env = { ...NODE_SUBCOMMAND_ENV, HOME: TEST_HOME, VOX_PORT: String(port), VOX_SESSION: id };
  const adapter = shellAdapter = new ShellAgentAdapter(id);
  await adapter.post({ id: requestId, exchange: [] });
  const request = await adapter.listen(id, 0);
  if (request.outcome !== "request") throw new Error("Expected the original request");
  expect(adapter.validateDelivery(request.deliveryId)).toBe(true);
  expect(adapter.reply(requestId, () => "sent")).toBe("sent");
  adapter.replyNotHeard(requestId);

  // Hold the first HTTP response after the adapter selects the notice. Neither client can have
  // flushed the notice when its process dies. Observe the bridge's disconnect before retrying.
  let select = (_outcome: string): void => undefined;
  let disconnect = (): void => undefined;
  const selected = new Promise<string>((resolve) => { select = resolve; });
  const disconnected = new Promise<void>((resolve) => { disconnect = resolve; });
  const listen = adapter.listen.bind(adapter);
  vi.spyOn(adapter, "listen").mockImplementationOnce(async (...args) => {
    const result = await listen(...args);
    const signal = args[2];
    signal?.addEventListener("abort", disconnect, { once: true });
    select(result.outcome);
    await disconnected;
    return result;
  });
  const receipts = vi.spyOn(adapter, "confirmOutput");
  const child = own(spawn(surface === "CLI" ? command : process.execPath,
    surface === "CLI" ? ["listen", "--json"] : [MCP_BUNDLE],
    { cwd: SCRATCH_CWD, env, stdio: ["pipe", "pipe", "pipe"] }));
  const exited = new Promise<void>((resolve) => { child.once("close", () => { resolve(); }); });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
  if (surface === "MCP") {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "tools/call", id: 1, params: { name: "listen" } }) + "\n");
  }
  expect(await selected).toBe("reply-not-heard");
  expect(child.kill("SIGKILL")).toBe(true);
  await exited;
  await disconnected;
  expect(output).toBe("");
  expect(receipts).not.toHaveBeenCalled();

  const client = new Client({ name: "listen-retry-test", version: "1" });
  try {
    if (surface === "MCP") {
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [MCP_BUNDLE], env, stderr: "pipe" }));
    }
    const read = async (): Promise<unknown> => {
      if (surface === "MCP") return (await client.callTool({ name: "listen", arguments: { timeout: 0 } })).structuredContent;
      const result = await run(["listen", "--json", "--timeout", "0"], { command, env });
      return JSON.parse(result.stdout) as unknown;
    };
    expect(await read()).toEqual({ outcome: "reply-not-heard", requestId });
    await expect.poll(() => receipts.mock.calls.length).toBe(1);
    expect(await read()).toEqual({ outcome: "timeout" });
  } finally {
    await client.close();
  }
}, 15_000);

describe("vox listen --follow", () => {
  const id = "10000000-0000-4000-8000-000000000001";
  const otherId = "10000000-0000-4000-8000-000000000002";
  const poll = { timeout: 10_000 };
  const request = { id: "next", exchange: [{ speaker: "user" as const, text: "Next request" }] };

  function startFollowing(args: readonly string[] = [], bridgePort = port) {
    const child = own(spawn(installFixture({ built: true }), ["listen", "--follow", ...args], {
      cwd: SCRATCH_CWD,
      env: { ...NODE_SUBCOMMAND_ENV, VOX_PORT: String(bridgePort), VOX_SESSION: id },
      stdio: ["ignore", "pipe", "pipe"],
    }));
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    const exited = new Promise<RunResult>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => { resolve({ code, stdout, stderr }); });
    });
    return { child, exited, output: () => stdout };
  }

  it("documents repeated MCP listen calls as the equivalent of follow mode", async () => {
    const result = await run(["listen", "--help"], {
      command: installFixture({ built: true }),
      env: NODE_SUBCOMMAND_ENV,
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("--follow");
    expect(result.stdout).toContain("equivalent to calling the MCP listen tool repeatedly");
  });

  it("flushes each JSON result in FIFO order across idle polls and active turns", async () => {
    const adapter = shellAdapter = new ShellAgentAdapter(id);
    const claims = vi.spyOn(adapter, "listen");
    const stream = startFollowing(["--json"]);
    // The first empty poll must time out without ending the stream.
    await expect.poll(() => claims.mock.calls.length, poll).toBeGreaterThanOrEqual(2);

    const requests = [
      { id: "first", exchange: [{ speaker: "voice" as const, text: "Context" }, { speaker: "user" as const, text: "First\nrequest" }] },
      { id: "second", exchange: [{ speaker: "user" as const, text: "Second request" }] },
      { id: "third", exchange: [{ speaker: "user" as const, text: "Third request" }] },
    ];
    for (const entry of requests) await adapter.post(entry);

    const expected: unknown[] = [];
    const lines = (): unknown[] => stream.output().split("\n").slice(0, -1).map((line) => JSON.parse(line) as unknown);
    for (const entry of requests) {
      expected.push({ outcome: "request", deliveryId: expect.any(String) as unknown, expiresAt: expect.any(Number) as unknown, request: entry });
      await expect.poll(lines, poll).toMatchObject(expected);
      // Wait for a poll to hit the actual busy gate before simulating completion via say.
      const pollsBeforeReply = claims.mock.calls.length;
      await expect.poll(() => claims.mock.calls.length, poll).toBeGreaterThan(pollsBeforeReply);
      expect(lines()).toMatchObject(expected);
      expect(adapter.queuedCount).toBe(requests.length - expected.length);
      adapter.reply(entry.id, () => "sent");
    }
    await expect.poll(() => adapter.waiting, poll).toBe(true);
    expect((await run(["session", "end", "--session", id])).code).toBe(0);
    expect(await stream.exited).toMatchObject({ code: 5, stderr: "vox: wrong or ended shell session\n" });
    expect(stream.output()).toMatch(/\n$/);
    expect(lines()).toMatchObject(expected);
  }, 30_000);

  it("prints a single plain-text line with the ID and each speaker's words in order", async () => {
    const adapter = shellAdapter = new ShellAgentAdapter(id);
    const stream = startFollowing();
    await expect.poll(() => adapter.waiting, poll).toBe(true);
    await adapter.post({ id: "one", exchange: [
      { speaker: "voice", text: "Some context" },
      { speaker: "user", text: "Line one\r\nLine two" },
    ] });
    const line = "Request: one | Voice model: Some context | User: Line one Line two\n";
    await expect.poll(stream.output, poll).toBe(line);
    expect(stream.child.kill("SIGINT")).toBe(true);
    expect(await stream.exited).toEqual({ code: 6, stdout: line, stderr: "" });
  }, 20_000);

  it("prints a reply notice and keeps following the request queue", async () => {
    const adapter = shellAdapter = new ShellAgentAdapter(id);
    const stream = startFollowing(["--json"]);
    const earlier = { id: "earlier", exchange: request.exchange };
    await adapter.post(earlier);
    const lines = (): unknown[] => stream.output().split("\n").slice(0, -1).map((line) => JSON.parse(line) as unknown);
    const offered = (entry: typeof request) => ({ outcome: "request", request: entry });
    await expect.poll(lines, poll).toMatchObject([offered(earlier)]);
    expect(adapter.reply(earlier.id, () => "sent")).toBe("sent");
    adapter.replyNotHeard(earlier.id);
    adapter.replyNotHeard(earlier.id);
    await adapter.post(request);
    await expect.poll(lines, poll).toMatchObject([offered(earlier), { outcome: "reply-not-heard", requestId: earlier.id }, offered(request)]);
    expect(stream.child.kill("SIGINT")).toBe(true);
    expect(await stream.exited).toMatchObject({ code: 6, stderr: "" });
  }, 20_000);

  it("exits 5 for the wrong session", async () => {
    shellAdapter = new ShellAgentAdapter(id);
    const stream = startFollowing(["--session", otherId]);
    expect(await stream.exited).toEqual({ code: 5, stdout: "", stderr: "vox: wrong or ended shell session\n" });
  }, 20_000);

  it("exits 4 when the private socket drops an in-flight listen", async () => {
    const adapter = shellAdapter = new ShellAgentAdapter(id);
    const stream = startFollowing();
    await expect.poll(() => adapter.waiting, poll).toBe(true);
    await privateSocket.close();
    expect(await stream.exited).toMatchObject({ code: 4, stdout: "" });
    await expect.poll(() => adapter.waiting, poll).toBe(false);
  }, 20_000);

  it("bug: follow hangs after SIGTERM when an accepting socket never answers", async () => {
    const unanswered = new Router();
    let entered = (): void => undefined;
    const polling = new Promise<void>((resolve) => { entered = resolve; });
    unanswered.on("POST", "/api/tools/listen", () => { entered(); });
    const bridgePort = await freePort();
    const socket = await listenPrivately(unanswered, TEST_HOME, bridgePort);
    try {
      const stream = startFollowing([], bridgePort);
      await polling;
      expect(stream.child.kill("SIGTERM")).toBe(true);
      expect(await stream.exited).toEqual({ code: 6, stdout: "", stderr: "" });
    } finally {
      await socket.close();
    }
  }, 10_000);

  it("bug: one-shot listen reports a generic failure if the bridge drops its socket", async () => {
    const adapter = shellAdapter = new ShellAgentAdapter(id);
    const pending = run(["listen", "--session", id]);
    await expect.poll(() => adapter.waiting, poll).toBe(true);
    await privateSocket.close();
    expect(await pending).toMatchObject({ code: 4, stdout: "" });
  }, 15_000);

  it("exits 4 when vox stop shuts down a real bridge with a pending listen", async () => {
    const bridgePort = await freePort();
    const command = installFixture({ built: true });
    own(spawn(command, ["start", "--shell-id", id, "--port", String(bridgePort), "--no-open"], {
      cwd: SCRATCH_CWD,
      env: { ...NODE_SUBCOMMAND_ENV, VOX_PORT: String(bridgePort) },
    }));
    const fetchBridge = socketFetch(bridgePort, TEST_HOME);
    const baseUrl = `http://127.0.0.1:${String(bridgePort)}`;
    await expect.poll(async () => {
      const res = await fetchBridge(`${baseUrl}/api/health`).catch(() => null);
      return res?.ok;
    }, poll).toBe(true);
    const stream = startFollowing([], bridgePort);
    await expect.poll(async (): Promise<unknown> => {
      const res = await fetchBridge(`${baseUrl}/api/shell/status`);
      return res.json();
    }, poll).toMatchObject({ shell: { id, waiting: true } });
    expect(await run(["stop"], { command, env: { ...NODE_SUBCOMMAND_ENV, VOX_PORT: String(bridgePort) } })).toMatchObject({ code: 0 });
    expect(await stream.exited).toMatchObject({ code: 4, stdout: "" });
  }, 30_000);

  it("on SIGTERM while idle, leaves the next request for another listener", async () => {
    const adapter = shellAdapter = new ShellAgentAdapter(id);
    const stream = startFollowing();
    await expect.poll(() => adapter.waiting, poll).toBe(true);
    expect(stream.child.kill("SIGTERM")).toBe(true);
    expect(await stream.exited).toEqual({ code: 6, stdout: "", stderr: "" });
    expect(adapter.waiting).toBe(false);

    await adapter.post(request);
    expect(await run(["listen", "--session", id, "--timeout", "0"])).toMatchObject({
      code: 0, stdout: "Request: next\nUser: Next request\n",
    });
  }, 20_000);

  it.each(["SIGINT", "SIGTERM"] as const)("bug: %s cannot stop follow with a backpressured stdout pipe", async (signal) => {
    const adapter = shellAdapter = new ShellAgentAdapter(id);
    await adapter.post({ id: "backpressured", exchange: [{ speaker: "user", text: "x".repeat(2_000_000) }] });
    const child = own(spawn(installFixture({ built: true }), ["listen", "--follow", "--json"], {
      cwd: SCRATCH_CWD, env: { ...NODE_SUBCOMMAND_ENV, VOX_PORT: String(port), VOX_SESSION: id },
      stdio: ["ignore", "pipe", "ignore"],
    }));
    const exited = new Promise<number | null>((resolve) => { child.once("exit", resolve); });
    await new Promise<void>((resolve) => { child.stdout.once("readable", () => { resolve(); }); });
    expect(child.kill(signal)).toBe(true);
    expect(await exited).toBe(6);
  }, 10_000);

  it.each([[410, 7, "delivery-expired"], [409, 5, "wrong-session"], [0, 4, "bridge-unavailable"]] as const)(
    "bug: validation HTTP %s emits a successful CLI request before failure",
    async (status, code, outcome) => {
      const router = new Router();
      router.on("POST", "/api/tools/listen", (_req, res) => {
        sendJson(res, 200, { outcome: "request", deliveryId: id, expiresAt: Date.now() + 10_000,
          request: { id: "do-not-print", exchange: [] } });
      });
      router.on("POST", "/api/tools/listen/validate", (_req, res) => {
        if (status === 0) res.destroy();
        else sendJson(res, status, { outcome });
      });
      const bridgePort = await freePort();
      const socket = await listenPrivately(router, TEST_HOME, bridgePort);
      try {
        const result = await run(["listen", "--session", id, "--timeout", "0", "--json"], { env: { VOX_PORT: String(bridgePort) } });
        expect(result.code).toBe(code);
        expect(result.stdout).toBe(JSON.stringify({ outcome }) + "\n");
      } finally {
        await socket.close();
      }
    },
  );

  it("bug: a validated CLI result prints after a same-claim retry supersedes it", async () => {
    const adapter = new ShellAgentAdapter(id);
    const claim = "10000000-0000-4000-8000-000000000002";
    const router = new Router();
    await adapter.post(request);
    registerShellRoutes(router, {
      start: () => Promise.resolve(null), end: () => null, status: () => null, mint: () => Promise.resolve(null),
      startResult: () => null,
      listen: (...args) => adapter.listen(...args),
      validateDelivery: (_session, deliveryId) => {
        const validated = adapter.validateDelivery(deliveryId);
        if (supersede) {
          supersede = false;
          pauseFirst();
        }
        return validated ? "current" : "delivery-expired";
      },
      beginOutput: (_session, deliveryId) => adapter.beginOutput(deliveryId) ? "current" : "delivery-expired",
      confirmOutput: (deliveryId) => { adapter.confirmOutput(deliveryId); },
    });
    const bridgePort = await freePort();
    const socket = await listenPrivately(router, TEST_HOME, bridgePort);
    let pauseFirst = (): void => undefined;
    let firstValidated = (): void => undefined;
    const validated = new Promise<void>((resolve) => { firstValidated = resolve; });
    let supersede = true;
    const command = installFixture({ built: true });
    const args = ["listen", "--session", id, "--timeout", "0", "--claim", claim];
    const env = { ...NODE_SUBCOMMAND_ENV, VOX_PORT: String(bridgePort) };
    const first = own(spawn(command, args, { cwd: SCRATCH_CWD, env, stdio: ["ignore", "pipe", "pipe"] }));
    let stdout = "";
    first.stdout.setEncoding("utf8").on("data", (part: string) => { stdout += part; });
    const exited = new Promise<number | null>((resolve) => { first.once("close", resolve); });
    pauseFirst = (): void => {
      first.kill("SIGSTOP");
      firstValidated();
    };
    try {
      await validated;
      expect(await run(args, { command, env })).toMatchObject({ code: 0, stdout: "Request: next\nUser: Next request\n" });
      expect(first.kill("SIGCONT")).toBe(true);
      expect(await exited).toBe(7);
      expect(stdout).toBe("");
    } finally {
      first.kill("SIGCONT");
      adapter.close();
      await socket.close();
    }
  }, 15_000);

  it("bug: the CLI abandons a listen exchange within the MCP transport allowance", async () => {
    const router = new Router();
    router.on("POST", "/api/tools/listen", async (_req, res) => {
      await new Promise<void>((resolve) => { setTimeout(resolve, 2200); });
      sendJson(res, 200, { outcome: "timeout" });
    });
    const bridgePort = await freePort();
    const socket = await listenPrivately(router, TEST_HOME, bridgePort);
    try {
      expect(await run(["listen", "--session", id, "--timeout", "0", "--json"], { env: { VOX_PORT: String(bridgePort) } }))
        .toMatchObject({ code: 3, stdout: '{"outcome":"timeout"}\n' });
    } finally {
      await socket.close();
    }
  }, 10_000);

  it("bug: a reset after listen headers escapes CLI transport classification", async () => {
    const router = new Router();
    router.on("POST", "/api/tools/listen", (_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-length": 50 });
      res.write("{", () => { res.destroy(); });
    });
    const bridgePort = await freePort();
    const socket = await listenPrivately(router, TEST_HOME, bridgePort);
    try {
      expect(await run(["listen", "--session", id, "--timeout", "0", "--json"], { env: { VOX_PORT: String(bridgePort) } }))
        .toMatchObject({ code: 4, stdout: '{"outcome":"bridge-unavailable"}\n' });
    } finally {
      await socket.close();
    }
  });

  it("bug: losing the say response body reports an absent bridge in MCP but a CLI request error", async () => {
    const router = new Router();
    router.on("POST", "/api/tools/say", (_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-length": 50 });
      res.write("{", () => { res.destroy(); });
    });
    const bridgePort = await freePort();
    const socket = await listenPrivately(router, TEST_HOME, bridgePort);
    const env = { ...NODE_SUBCOMMAND_ENV, VOX_PORT: String(bridgePort), VOX_SESSION: id };
    const transport = new StdioClientTransport({ command: process.execPath, args: [MCP_BUNDLE], env, stderr: "pipe" });
    const client = new Client({ name: "parity-test", version: "1" });
    try {
      await client.connect(transport);
      expect(await run(["say", "--request", "stable-id", "Done."], { env: { VOX_PORT: String(bridgePort), VOX_SESSION: id } }))
        .toMatchObject({ code: 1, stderr: expect.stringContaining("request failed") as unknown });
      expect(await client.callTool({ name: "say", arguments: { requestId: "stable-id", text: "Done." } }))
        .toMatchObject({ isError: true, content: [{ text: expect.stringContaining("request failed") as unknown }] });
    } finally {
      await client.close();
      await socket.close();
    }
  });

  it("bug: lease expiry during the final listen fence disagrees between MCP and the CLI", async () => {
    const router = new Router();
    router.on("POST", "/api/tools/listen", (_req, res) => {
      sendJson(res, 200, {
        outcome: "request", deliveryId: "10000000-0000-4000-8000-000000000002", expiresAt: Date.now() + 900,
        request: { id: "stable-id", exchange: [{ speaker: "user", text: "Check the release." }] },
      });
    });
    router.on("POST", "/api/tools/listen/validate", (_req, res) => { sendJson(res, 200, { outcome: "current" }); });
    let checks = 0;
    router.on("POST", "/api/tools/listen/output", (_req, res) => {
      checks += 1;
      const timer = setTimeout(() => { sendJson(res, 410, { outcome: "delivery-expired" }); }, 1500);
      res.once("close", () => { clearTimeout(timer); });
    });
    const bridgePort = await freePort();
    const socket = await listenPrivately(router, TEST_HOME, bridgePort);
    const env = { ...NODE_SUBCOMMAND_ENV, VOX_PORT: String(bridgePort), VOX_SESSION: id };
    const transport = new StdioClientTransport({ command: process.execPath, args: [MCP_BUNDLE], env, stderr: "pipe" });
    const client = new Client({ name: "parity-test", version: "1" });
    try {
      await client.connect(transport);
      expect(await run(["listen", "--timeout", "0", "--json"], { env }))
        .toMatchObject({ code: 7, stdout: '{"outcome":"delivery-expired"}\n' });
      expect(await client.callTool({ name: "listen", arguments: { timeout: 0 } }))
        .toMatchObject({ isError: true, structuredContent: { outcome: "delivery-expired" } });
      expect(checks).toBe(2);
    } finally {
      await client.close();
      await socket.close();
    }
  }, 10_000);

  it.each([{ lease: 1200, code: 7 }, { lease: 10_000, code: 8 }])(
    "bug: a stalled listen stdout write within a $lease ms lease exits differently in CLI and MCP",
    async ({ lease, code }) => {
      const preload = join(mkdtempSync(join(tmpdir(), "vox-listen-flush-")), "stall.mjs");
      const timestamp = 1_800_000_000_000;
      // Start the lease clock at the stalled write so subprocess scheduling before the fence
      // cannot turn this into a test of expiry during validation.
      writeFileSync(preload, `
const now = Date.now;
let stalledAt;
Date.now = () => ${String(timestamp)} + (stalledAt === undefined ? 0 : now() - stalledAt);
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (text, ...args) => {
  if (String(text).includes('"outcome":"request"')) {
    stalledAt = now();
    process.stderr.write("request write stalled\\n");
    return false;
  }
  return write(text, ...args);
};
`);
      const router = new Router();
      router.on("POST", "/api/tools/listen", (_req, res) => {
        sendJson(res, 200, { outcome: "request", expiresAt: timestamp + lease,
          deliveryId: "10000000-0000-4000-8000-000000000002", request });
      });
      router.on("POST", "/api/tools/listen/validate", (_req, res) => { sendJson(res, 200, { outcome: "current" }); });
      const fence = vi.fn();
      router.on("POST", "/api/tools/listen/output", (_req, res) => {
        fence();
        sendJson(res, 200, { outcome: "current" });
      });
      const receipt = vi.fn();
      router.on("POST", "/api/tools/listen/receipt", (_req, res) => {
        receipt();
        sendJson(res, 200, {});
      });
      const bridgePort = await freePort();
      const socket = await listenPrivately(router, TEST_HOME, bridgePort);
      const env = { ...NODE_SUBCOMMAND_ENV, VOX_PORT: String(bridgePort), VOX_SESSION: id, NODE_OPTIONS: `--import=${preload}` };
      try {
        expect(await run(["listen", "--timeout", "0", "--json"], { command: installFixture({ built: true }), env }))
          .toMatchObject({ code, stderr: "request write stalled\n" });
        const mcp = own(spawn(process.execPath, [MCP_BUNDLE], { env, cwd: SCRATCH_CWD, stdio: "pipe" }));
        let stderr = "";
        mcp.stderr.setEncoding("utf8").on("data", (text: string) => { stderr += text; });
        const result = new Promise<number | null>((resolve) => { mcp.once("close", resolve); });
        mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: "listen", arguments: { timeout: 0 } } }) + "\n");
        expect(await result).toBe(code);
        expect(stderr).toBe("request write stalled\n");
        expect(fence).toHaveBeenCalledTimes(2);
        expect(receipt).not.toHaveBeenCalled();
      } finally {
        await socket.close();
      }
    }, 10_000,
  );

  it("bug: a suspended CLI prints a request after the delivery lease expires", async () => {
    const adapter = shellAdapter = new ShellAgentAdapter(id);
    const stream = startFollowing(["--json"]);
    await expect.poll(() => adapter.waiting, poll).toBe(true);
    expect(stream.child.kill("SIGSTOP")).toBe(true);
    let clock: { mockRestore(): void } | undefined;
    try {
      await adapter.post(request);
      clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10_001);
      expect(stream.child.kill("SIGCONT")).toBe(true);
      expect(await stream.exited).toMatchObject({ code: 7, stdout: "" });
    } finally {
      clock?.mockRestore();
      stream.child.kill("SIGCONT");
    }
    expect(await run(["listen", "--session", id, "--timeout", "0"])).toMatchObject({ code: 0, stdout: "Request: next\nUser: Next request\n" });
  }, 10_000);

  it("prints a claim racing with SIGTERM exactly once before exit", async () => {
    const adapter = shellAdapter = new ShellAgentAdapter(id);
    const stream = startFollowing(["--json"]);
    await expect.poll(() => adapter.waiting, poll).toBe(true);
    // Queue termination while the client cannot read, then let the bridge send the claim.
    expect(stream.child.kill("SIGSTOP")).toBe(true);
    try {
      expect(stream.child.kill("SIGTERM")).toBe(true);
      await adapter.post(request);
    } finally {
      stream.child.kill("SIGCONT");
    }
    const result = await stream.exited;
    expect(result).toMatchObject({ code: 6, stderr: "" });
    expect(listenResultSchema.parse(JSON.parse(result.stdout))).toMatchObject({ outcome: "request", request });
    expect(adapter.queuedCount).toBe(0);
  }, 20_000);
});

/** The `bin/vox` of the release before the reply token, frozen (see `fixtures/old-clients`). */
const OLD_VOX = fileURLToPath(new URL("../fixtures/old-clients/vox", import.meta.url));
/**
 * A scratch working directory: the processes run away from the repository, so a `.env` kept
 * somewhere above the checkout (a developer's own keys) is never picked up by the configuration
 * lines `doctor` adds.
 */
const SCRATCH_CWD = mkdtempSync(join(tmpdir(), "vox-cli-cwd-"));

/** The real node binary first on PATH: a version-manager shim may not survive a stripped env. */
const NODE_PATH = guardedPath(`${dirname(process.execPath)}:/usr/bin:/bin`);
/**
 * Where every bridge and probe these tests start writes its event log: a throwaway directory, so
 * no test writes into the developer's own `~/.agentvox/events`.
 */
const EVENTS_DIR = mkdtempSync(join(tmpdir(), "agentvox-events-"));
/**
 * The home every `vox` these tests run sees, unless a case gives its own: a throwaway directory,
 * so a bridge's private socket (`~/.agentvox/run/<port>.sock`) is never bound, probed or removed at
 * the real user's path. A child with no `HOME` would fall back to the account's real home.
 */
let TEST_HOME: string;
/** The environment the Node subcommands run with, unless a case adds to it. */
const NODE_SUBCOMMAND_ENV = {
  PATH: NODE_PATH,
  get HOME(): string { return TEST_HOME; },
  VOX_EVENTS_DIR: EVENTS_DIR,
};
interface RunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

let server: RunningServer;
/** The fake bridge's private socket, beside its TCP port. */
let privateSocket: RunningSocket;
let events: SayCall[];
let port: number;
/** What the fake bridge reports it did with each `say` call. */
let sayOutcome: SayOutcome;
/** What the fake bridge answers a session end with about telling the caller. */
let endNotice: ShellEndCallerNotice;
/** What the fake bridge's `remoteLink.mint` handler does: resolve a link or throw a refusal. */
let mintHandler: () => Promise<CommandResult<"remoteLink.mint">>;
/** Every `remoteLink.mint` the fake bridge's handler ran: who sent it, and its arguments. */
let mints: { surface: SurfaceIdentity; args: CommandArgs<"remoteLink.mint"> }[];
/** When set, the command route answers this instead of dispatching, as a differently built bridge might. */
let commandAnswerOverride: CommandAnswer | null;

/** What the fake bridge's snapshot route answers; null answers 404, as a bridge without the route would. */
let snapshotAnswer: { status: number; body: unknown } | null;
/** The query of every snapshot poll the fake bridge received. */
let snapshotQueries: URLSearchParams[];

/** An idle, unbound bridge state, which a case overrides field by field. */
function bridgeState(overrides: Partial<BridgeState> = {}): BridgeState {
  return {
    tcp: "listening",
    call: { phase: "idle", media: null, placement: null },
    muted: false,
    session: null,
    agent: { requests: [], lastEnded: null },
    permission: null,
    features: { remoteLinks: false, voice: { missing: [] } },
    ...overrides,
  };
}

/** The snapshot answer a poll with no cursors gets: the run, the revision and the full state. */
function snapshotOf(state: BridgeState): { status: number; body: unknown } {
  return { status: 200, body: { run: "run-test-1", rev: 12, state, answers: [] } };
}

/** The fake link the bridge mints: an obviously fake presigned page URL whose fragment is the key. */
const FAKE_LINK =
  "https://fake-bucket.example/m-fake-1/page.html?X-Amz-Signature=not-real#m=fake-key-not-real";
const FAKE_MINTED: CommandResult<"remoteLink.mint"> = {
  id: "m-fake-1",
  link: FAKE_LINK,
  expiresAt: "2026-11-02T19:16:13.412Z",
};

/** Handlers for the fake bridge's commands: only `remoteLink.mint` does anything. */
function fakeCommandHandlers(): CommandHandlers {
  const none = () => Promise.resolve(undefined);
  return {
    "remoteLink.mintForSession": () => Promise.reject(new CommandRefusal("unavailable", "no session command in this fake")),
    "call.start": () => Promise.reject(new CommandRefusal("unavailable", "no voice in this fake")),
    "call.setMuted": none,
    "call.reportMicrophone": none,
    "call.hangUp": none,
    "conversation.end": none,
    "remoteLink.cancel": () => Promise.resolve(undefined),
    "call.reportPeer": () => Promise.resolve({ outcome: "logged" as const }),
    "remoteLink.mint": (surface, args) => {
      mints.push({ surface, args });
      return mintHandler();
    },
    "page.focus": () => Promise.resolve({ focused: false }),
    "session.bind": none,
    "call.place": () => Promise.resolve({ outcome: "here" }),
  };
}

/** A port the OS reports free right now. */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  await new Promise<void>((resolve) =>
    probe.close(() => {
      resolve();
    }),
  );
  if (address === null || typeof address === "string") throw new Error("no port");
  return address.port;
}

beforeEach(async () => {
  shellAdapter = null;
  TEST_HOME = privateHome();
  events = [];
  sayOutcome = "sent";
  endNotice = "none";
  mintHandler = () => Promise.resolve(FAKE_MINTED);
  mints = [];
  commandAnswerOverride = null;
  snapshotAnswer = snapshotOf(bridgeState());
  snapshotQueries = [];
  const router = new Router();
  router.on("POST", "/api/tools/ring", async (_req, res, ctx) => {
    const body = await ctx.json();
    if (ctx.listener === "socket" && JSON.stringify(body) === '{"sessionId":"ring-session"}') {
      sendJson(res, 200, { ok: true, message: "Ringing. Press Start call." });
    } else {
      sendJson(res, 409, { ok: false, message: "Wrong session or transport." });
    }
  });
  router.on("GET", "/api/surface/snapshot", (_req, res, ctx) => {
    snapshotQueries.push(ctx.url.searchParams);
    if (snapshotAnswer === null) sendJson(res, 404, { error: "not found" });
    else sendJson(res, snapshotAnswer.status, snapshotAnswer.body);
  });
  registerApiRoutes(router, { ready: () => Promise.resolve({ outcome: "unknown-session" as const, message: "not under test" }),
    replyToken: () => ({ token: null, handoff: null }),
    say: (e) => {
      events.push(e);
      if (e.shellSessionId !== undefined && shellAdapter?.matches(e.shellSessionId) === true) {
        return shellAdapter.reply(e.requestId, () => sayOutcome);
      }
      return sayOutcome;
    },
    run: "run-test-1",
  });
  registerShellRoutes(router, {
    start: (id) => {
      if (shellAdapter?.matches(id) !== true) {
        shellAdapter?.close();
        shellAdapter = new ShellAgentAdapter(id);
      }
      return Promise.resolve({ link: null });
    },
    startResult: (id) => shellAdapter?.matches(id) === true ? { link: null } : null,
    end: (id) => { if (shellAdapter?.matches(id) !== true) return null; shellAdapter.close(); return endNotice; },
    listen: (...args) => shellAdapter?.listen(...args) ?? Promise.resolve({ outcome: "wrong-session" }),
    validateDelivery: (id, deliveryId) => shellAdapter?.matches(id) !== true ? "wrong-session" : shellAdapter.validateDelivery(deliveryId) ? "current" : "delivery-expired",
    beginOutput: (id, deliveryId) => shellAdapter?.matches(id) !== true ? "wrong-session" : shellAdapter.beginOutput(deliveryId) ? "current" : "delivery-expired",
    confirmOutput: (deliveryId) => { shellAdapter?.confirmOutput(deliveryId); },
    mint: () => Promise.resolve("unconfigured"),
    status: () => shellAdapter === null ? null : { id: shellAdapter.id, waiting: shellAdapter.waiting, queued: shellAdapter.queuedCount },
  });
  // The real surface command route and dispatcher (with its real allow list), fake handlers.
  const dispatcher = new CommandDispatcher({
    handlers: fakeCommandHandlers(),
    currentRev: () => 7,
  });
  registerCommandRoutes(router, {
    dispatch: (surface, command, transport) =>
      commandAnswerOverride === null
        ? dispatcher.dispatch(surface, command, transport)
        : Promise.resolve(commandAnswerOverride),
  });
  server = await listen(router);
  port = Number(new URL(server.baseUrl).port);
  // The same router on the private socket the bridge would bind beside that port, under the
  // throwaway home every `vox` here runs with, as the real bridge serves both listeners.
  privateSocket = await listenPrivately(router, TEST_HOME, port);
});

afterEach(async () => {
  await privateSocket.close();
  await server.close();
});

interface RunOptions {
  readonly input?: string;
  readonly env?: Record<string, string>;
  /** Which `vox` to run; defaults to the script in this package. */
  readonly command?: string;
  /** Bounds startup-only probes and reaps their whole process group if shell redirection stalls. */
  readonly timeoutMs?: number;
}

/** Runs the script asynchronously (the bridge lives in this process) with an optional stdin. */
function run(args: readonly string[], opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(opts.command ?? SCRIPT, args, {
      cwd: SCRATCH_CWD,
      detached: opts.timeoutMs !== undefined,
      env: {
        PATH: process.env["PATH"] ?? "/usr/bin:/bin",
        HOME: TEST_HOME,
        VOX_PORT: String(port),
        CLAUDE_CODE_SESSION_ID: "s-42",
        ...opts.env,
      },
    });
    let timedOut = false;
    const deadline = opts.timeoutMs === undefined ? undefined : setTimeout(() => {
      timedOut = true;
      // A heredoc may block in a fork before exec; killing only the dispatcher leaves that child alive.
      if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
    }, opts.timeoutMs);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
    child.on("error", (error) => {
      clearTimeout(deadline);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(deadline);
      if (timedOut) reject(new Error("vox help/usage stalled before exit"));
      else resolve({ code, stdout, stderr });
    });
    // A command that exits without reading its input (help, usage errors) closes the pipe before the
    // write completes; that is expected and must not escape as an unhandled error.
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") reject(error);
    });
    child.stdin.end(opts.input ?? "");
  });
}

describe("terminal callers with a TCP-only bridge", () => {
  it.each(["say", "doctor", "link"])("treats %s as not running without a private socket", async (command) => {
    const home = privateHome();
    const args = command === "say" ? [command, "hello"] : [command];
    const result = await run(args, {
      command: installFixture({ built: true }),
      env: { ...NODE_SUBCOMMAND_ENV, HOME: home },
    });
    if (command === "stop") {
      expect(result).toEqual({ code: 0, stdout: "No Agent Vox bridge answered on the private socket.\n", stderr: "" });
    } else {
      expect(`${result.stdout}${result.stderr}`).toMatch(/not running/i);
    }
    expect(events).toEqual([]);
    expect(snapshotQueries).toEqual([]);
    expect(mints).toEqual([]);
  });

  it("does not report a TCP-only bridge as stopped when its private socket is absent", async () => {
    const result = await run(["stop"], {
      command: installFixture({ built: true }),
      env: { ...NODE_SUBCOMMAND_ENV, HOME: privateHome() },
    });

    expect(result).toEqual({
      code: 1,
      stdout: "",
      stderr: `vox: no reachable Agent Vox private bridge on port ${String(port)}; an older TCP-only bridge may still be running.\n`,
    });
    expect(events).toEqual([]);
    expect(snapshotQueries).toEqual([]);
    expect(mints).toEqual([]);
  });
});

it("does not send say through a socket directory owned by someone else", async () => {
  const home = privateHome();
  const bin = mkdtempSync(join(tmpdir(), "vox-owner-curl-"));
  const marker = join(bin, "called");
  symlinkSync("/var/empty", join(home, ".agentvox"));
  writeFileSync(join(bin, "curl"), `#!/bin/sh\ntouch '${marker}'\nprintf '{}\\n200'\n`, { mode: 0o755 });
  const result = await run(["say", "hello"], { env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` } });
  expect(result.stdout).toMatch(/not running/i);
  expect(existsSync(marker)).toBe(false);
});

describe("vox say", () => {
  it("accepts an explicit shell session and VOX_SESSION", async () => {
    const id = "10000000-0000-4000-8000-000000000001";
    expect((await run(["say", "--session", id, "--request", "r1", "Hello"])).code).toBe(0);
    expect(events.at(-1)).toMatchObject({ sessionId: id, text: "Hello" });
    expect((await run(["say", "--request", "r1", "Hello"], { env: { VOX_SESSION: id } })).code).toBe(0);
    expect(events.at(-1)).toMatchObject({ sessionId: id });
  });

  it("bug: say help asks shell callers for a Claude reply token", async () => {
    const result = await run(["say", "--help"]);
    expect(result.stdout).toContain("request ID returned by listen (required for shell replies)");
    expect(result.stdout).toContain("for Claude replies, the token");
  });

  it("bug: say accepts Unicode-only whitespace after changing the UUID locale", async () => {
    const result = await run(["say", "\u2003"], { env: { LC_ALL: process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8" } });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("say needs the text to speak");
    expect(events).toEqual([]);
  });

  it("refuses a malformed shell session before contacting the bridge", async () => {
    const result = await run(["say", "--session", "wrong", "Hello"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("say: --session must be a UUID");
    expect(events).toEqual([]);
  });
  it("speaks the arguments as one text, tagged with the calling session", async () => {
    const res = await run(["say", "All", "done."]);

    expect(res).toEqual({ code: 0, stdout: `${SAY_RESULT_TEXT.sent}\n`, stderr: "" });
    expect(events).toEqual([{ sessionId: "s-42", text: "All done." }]);
  });

  it("say-no-call: reports that nobody heard the reply, with MCP wording and exit status 0", async () => {
    sayOutcome = "no-live-call";
    const expected = "Not spoken: no live call could accept this reply; nobody heard it. Put your reply in the terminal.";
    expect(SAY_RESULT_TEXT["no-live-call"]).toBe(expected);
    expect(await run(["say", "Test reply."])).toEqual({ code: 0, stdout: `${expected}\n`, stderr: "" });
  });

  it("B2: tells Claude, with exit status 0, that a call from a session the bridge is not bound to was not spoken", async () => {
    sayOutcome = "not-bound-session";

    const res = await run(["say", "Not my call."]);

    // The same text the MCP tool returns for this outcome (MCP/CLI parity).
    expect(res).toEqual({
      code: 0,
      stdout: "Not spoken: Agent Vox is bound to another session; carry on in the terminal.\n",
      stderr: "",
    });
  });

  it("prints each hold and refusal outcome's shared text, with exit status 0 (MCP/CLI parity)", async () => {
    for (const outcome of ["held-for-call", "held-for-permission", "hold-full", "contains-trigger-phrase"] as const) {
      sayOutcome = outcome;
      expect(await run(["say", "Reply."]), outcome).toEqual({ code: 0, stdout: `${SAY_RESULT_TEXT[outcome]}\n`, stderr: "" });
    }
  });

  it("reads the bridge's 403 token refusal as the shared outcome text, with exit status 0", async () => {
    sayOutcome = "reply-token-refused";
    expect(await run(["say", "Reply."])).toEqual({
      code: 0,
      stdout: `${SAY_RESULT_TEXT["reply-token-refused"]}\n`,
      stderr: "",
    });
  });

  it("tells the shell agent to retry a temporarily refused reply", async () => {
    sayOutcome = "reply-unavailable";
    const expected = "Not spoken yet: the call could not accept this reply. Keep it pending and retry the same request ID and saved reply.";
    expect(await run(["say", "--session", "10000000-0000-4000-8000-000000000001", "--request", "saved-id", "Reply."]))
      .toEqual({ code: 0, stdout: `${expected}\n`, stderr: "" });
  });

  it("passes the reply token with --reply-token, in either spelling, and the text after it", async () => {
    const token = `vrt_${"T".repeat(32)}`;
    expect((await run(["say", "--reply-token", token, "Tests", "pass."])).code).toBe(0);
    expect((await run(["say", `--reply-token=${token}`, "--", "--verbose is on."])).code).toBe(0);
    expect(events).toEqual([
      { sessionId: "s-42", text: "Tests pass.", replyToken: token },
      { sessionId: "s-42", text: "--verbose is on.", replyToken: token },
    ]);
  });

  it("refuses --reply-token with no token as a usage error", async () => {
    const res = await run(["say", "--reply-token"]);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("vox: say: --reply-token needs the token");
    expect(events).toEqual([]);
  });

  it("refuses text holding a reply token before sending anything, with the schema's wording", async () => {
    expect(SAY_HOLDS_REPLY_TOKEN_MESSAGE).toBe("say text must not contain the reply token");
    const res = await run(["say", `My token is vrt_${"a-_9".repeat(8)}.`]);
    expect(res).toEqual({ code: 2, stdout: "", stderr: `vox: ${SAY_HOLDS_REPLY_TOKEN_MESSAGE}\n` });
    expect(events).toEqual([]);
  });

  it("lets text through that only looks like the start of a token", async () => {
    expect((await run(["say", "The vrt_ prefix marks tokens."])).code).toBe(0);
    expect(events).toHaveLength(1);
  });

  it("delivers characters the shell and form encoding treat specially, unchanged", async () => {
    const text = `It's done: 2 + 2 = 4 & "quoted" 100% ✓ $HOME \`x\``;
    const res = await run(["say", text]);

    expect(res.code).toBe(0);
    expect(events).toEqual([{ sessionId: "s-42", text }]);
  });

  it("reads the text from stdin when no arguments are given", async () => {
    const res = await run(["say"], { input: "Tests pass.\n" });

    expect(res.code).toBe(0);
    // The schema trims, so the trailing newline from stdin does not reach the voice agent.
    expect(events).toEqual([{ sessionId: "s-42", text: "Tests pass." }]);
  });

  it("sends no session id when Claude Code did not set one", async () => {
    await run(["say", "Hi."], { env: { CLAUDE_CODE_SESSION_ID: "" } });

    expect(events).toEqual([{ sessionId: null, text: "Hi." }]);
  });

  // Curl failures retain their status and diagnostic detail without exposing an internal name.
  it.each([
    [28, "Agent Vox did not respond in time"],
    [6, "Agent Vox request failed (curl exit 6)"],
  ])("reports curl exit %s as a command failure", async (curlExit, message) => {
    const bin = mkdtempSync(join(tmpdir(), "agentvox-curl-"));
    const curl = join(bin, "curl");
    writeFileSync(curl, `#!/bin/bash\nexit ${String(curlExit)}\n`, { mode: 0o755 });

    const res = await run(["say", "Hi."], { env: { PATH: `${bin}:${NODE_PATH}` } });

    expect(res).toEqual({ code: 1, stdout: "", stderr: `${message}\n` });
    expect(events).toEqual([]);
  });

  it("reports a rejected call on stderr with exit status 1", async () => {
    await privateSocket.close();
    const router = new Router().on("POST", "/api/tools/say", (_req, res) => {
      sendJson(res, 400, { error: "text: refused" });
    });
    privateSocket = await listenPrivately(router, TEST_HOME, port);

    const res = await run(["say", "Hi."]);

    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe('Agent Vox rejected the call (400): {"error":"text: refused"}\n');
  });

  /**
   * MCP/CLI parity: `vox say` refuses text the shared schema refuses, before posting, with the
   * schema's wording. Lengths are the spec's: trimmed text in Unicode code points, as JSON
   * Schema's maxLength and zod's `.max()` count, so an emoji and a precomposed accented letter are
   * one each and a combining accent is a code point of its own.
   *
   * @see https://json-schema.org/draft/2020-12/json-schema-validation#section-6.3.1
   */
  describe("the text length limit, counted as the shared schema counts it", () => {
    // The cap fits six sentences (about 25 words each); `bin/vox` repeats it, so pin both here.
    it("is 900 characters on the shared schema and in the script's help", async () => {
      expect(SAY_MAX_CHARS).toBe(900);
      const help = await run(["say", "--help"]);
      expect(help.stdout).toContain("at most 900 characters");
      expect(help.stdout).toContain(
        "as short as you can while giving the user what they need to understand and decide, at most six sentences",
      );
      expect(help.stdout).not.toContain("judicious");
    });

    it("speaks 900 characters and refuses 901, by literal count", async () => {
      expect(await run(["say", englishOfLength(900)])).toEqual({
        code: 0,
        stdout: `${SAY_RESULT_TEXT.sent}\n`,
        stderr: "",
      });
      expect(await run(["say", englishOfLength(901)])).toEqual({
        code: 2,
        stdout: "",
        stderr: "vox: say text is 901 characters; the limit is 900\n",
      });
    });

    /** The length the schema's `.trim().max()` compares against the limit. */
    const schemaLength = (text: string): number => Array.from(text.trim()).length;

    it.each([
      ["ordinary English", ENGLISH_AT_CAP],
      ["English padded with whitespace the schema trims", `  ${ENGLISH_AT_CAP}\t\n`],
    ])("speaks text exactly at the limit: %s", async (_label, text) => {
      expect(schemaLength(text)).toBe(SAY_MAX_CHARS);

      const res = await run(["say", text]);

      expect(res).toEqual({ code: 0, stdout: `${SAY_RESULT_TEXT.sent}\n`, stderr: "" });
      expect(events).toEqual([{ sessionId: "s-42", text: text.trim() }]);
    });

    it.each(["C", "C.UTF-8"])("does not count nonbreaking space padding toward the text cap in %s", async (locale) => {
      const res = await run(["say", `\u00a0${ENGLISH_AT_CAP}\u00a0`], { env: { LC_ALL: locale } });

      expect(res).toEqual({ code: 0, stdout: `${SAY_RESULT_TEXT.sent}\n`, stderr: "" });
      expect(events).toEqual([{ sessionId: "s-42", text: ENGLISH_AT_CAP }]);
    });

    // Bug: `vox say` left the limit to the bridge, so over-long text exited 0 with the
    // bridge-down text when no bridge was running, while the MCP tool rejected it.
    it.each([
      ["ASCII", "a".repeat(SAY_MAX_CHARS + 1)],
      ["accented letters", "é".repeat(SAY_MAX_CHARS + 1)],
      ["emoji", "😀".repeat(SAY_MAX_CHARS + 1)],
      [
        "a combining accent, which is a code point of its own",
        `${"e".repeat(SAY_MAX_CHARS)}\u0301`,
      ],
      ["mixed text", `Café ✓ 😀 ${"x".repeat(SAY_MAX_CHARS)}`],
    ])(
      "refuses text over the limit with exit status 2, and sends nothing: %s",
      async (_label, text) => {
        expect(schemaLength(text)).toBeGreaterThan(SAY_MAX_CHARS);

        const res = await run(["say", text]);

        expect(res).toEqual({
          code: 2,
          stdout: "",
          stderr: `vox: ${sayTooLongMessage(schemaLength(text))}\n`,
        });
        expect(events).toEqual([]);
      },
    );

    it("refuses over-long text from stdin the same way", async () => {
      const text = "b".repeat(SAY_MAX_CHARS + 5);

      const res = await run(["say"], { input: `${text}\n` });

      expect(res).toEqual({
        code: 2,
        stdout: "",
        stderr: `vox: ${sayTooLongMessage(SAY_MAX_CHARS + 5)}\n`,
      });
    });

    it("refuses over-long text even when no bridge is running", async () => {
      await server.close();

      const res = await run(["say", "a".repeat(SAY_MAX_CHARS + 1)]);

      expect(res).toEqual({
        code: 2,
        stdout: "",
        stderr: `vox: ${sayTooLongMessage(SAY_MAX_CHARS + 1)}\n`,
      });
      server = await listen(new Router()); // afterEach closes something
    });
  });

  /**
   * MCP/CLI parity for the voice model's append limit. The bridge's `/api/tools/say` is the one
   * place the script's token check runs (bash has no tokenizer), so `vox say` prints the bridge's
   * refusal as its own usage error: the same text the MCP tool gives, with exit status 2, the
   * shape of the length refusal above. The MCP side is pinned in `test/mcp/voice-tools.test.ts`
   * with the same texts (`test/say-texts.ts`).
   *
   * Bug: text within the character cap that tokenizes badly passed `say`, was answered "sent",
   * and was then refused by the voice model; nobody was told.
   */
  describe("the voice model's append limit", () => {
    it("speaks 900 characters of ordinary English", async () => {
      expect(await run(["say", ENGLISH_AT_CAP])).toEqual({
        code: 0,
        stdout: `${SAY_RESULT_TEXT.sent}\n`,
        stderr: "",
      });
    });

    it.each([
      ["punctuation", PUNCTUATION_AT_CAP],
      ["digits", DIGITS_AT_CAP],
    ])(
      "refuses 900 characters of %s with exit status 2, the shortening message, and sends nothing",
      async (_label, text) => {
        expect(Array.from(text).length).toBe(SAY_MAX_CHARS);

        const res = await run(["say", text]);

        expect(res).toEqual({
          code: 2,
          stdout: "",
          stderr: `vox: ${sayTooManyTokensMessage(estimateSayTokens(text))}\n`,
        });
        expect(events).toEqual([]);
      },
    );

    it("speaks a mixed text at the budget and refuses it one token over", async () => {
      expect(estimateSayTokens(MIXED_AT_BUDGET)).toBe(SAY_TOKEN_BUDGET);
      expect((await run(["say", MIXED_AT_BUDGET])).code).toBe(0);

      expect(await run(["say", MIXED_ONE_OVER_BUDGET])).toEqual({
        code: 2,
        stdout: "",
        stderr: `vox: ${sayTooManyTokensMessage(SAY_TOKEN_BUDGET + 1)}\n`,
      });
      expect(events).toHaveLength(1);
    });

    it("refuses the same text from stdin the same way", async () => {
      const res = await run(["say"], { input: `${PUNCTUATION_AT_CAP}\n` });

      expect(res.code).toBe(2);
      expect(res.stderr).toBe(`vox: ${sayTooManyTokensMessage(estimateSayTokens(PUNCTUATION_AT_CAP))}\n`);
    });

    it("mentions the limit in its help", async () => {
      const help = await run(["say", "--help"]);

      expect(help.stdout).toContain("voice model");
      expect(help.stdout).toContain("tokens");
    });

    it("still reports any other rejection as the bridge's, exit status 1", async () => {
      await privateSocket.close();
      const router = new Router().on("POST", "/api/tools/say", (_req, res) => {
        sendJson(res, 400, { unexpected: "shape" });
      });
      privateSocket = await listenPrivately(router, TEST_HOME, port);

      const res = await run(["say", "Hi."]);

      expect(res.code).toBe(1);
      expect(res.stderr).toBe('Agent Vox rejected the call (400): {"unexpected":"shape"}\n');
    });
  });

  it("carries on with exit status 0 when no bridge is running", async () => {
    await privateSocket.close();
    const res = await run(["say", "Hi."]);

    // Bug: the message named `/voice` (the plugin's command is `/agentvox:vox`) and not the port tried.
    expect(res).toEqual({
      code: 0,
      stdout: `Agent Vox is not running on port ${String(port)}; start it with /agentvox:vox\n`,
      stderr: "",
    });
  });

  it.each(["--session", "VOX_SESSION"])("bug: shell say with %s needs saved-reply steps when the bridge is missing", async (source) => {
    const id = "10000000-0000-4000-8000-000000000001";
    const sessionArgs = source === "--session" ? ["--session", id] : [];
    const env = source === "VOX_SESSION" ? { VOX_SESSION: id } : {};
    await privateSocket.close();
    expect(await run(["say", ...sessionArgs, "--request", "saved-id", "The release is ready."], { env })).toEqual({
      code: 0,
      stdout: `Agent Vox is not running on port ${String(port)}. Give the reply in the terminal and keep it pending. If the session returns, retry the same request ID and saved reply. See steps 5 and 6 of the voice-shell-session skill.\n`,
      stderr: "",
    });
  });

  it("uses shell recovery guidance when there is no private socket directory even with SANDBOX_RUNTIME set", async () => {
    const result = await run(["say", "--session", "10000000-0000-4000-8000-000000000001", "--request", "saved-id", "The release is ready."],
      { env: { HOME: privateHome(), SANDBOX_RUNTIME: "1" } });
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(result.stdout).toContain("steps 5 and 6 of the voice-shell-session skill");
  });

  // Bug: inside Claude Code's sandbox (which sets SANDBOX_RUNTIME=1 for the commands it runs) a
  // refused connection to the bridge is not evidence that no bridge is running: the sandbox refuses
  // loopback connections from the Bash tool while a bridge is up, with the same curl exit status (7)
  // and error text as a closed port. `vox say` told Claude "Agent Vox is not running ... start it with
  // /agentvox:vox", so Claude told the user to start a bridge that was already running. In the sandbox
  // the message must name the sandbox as a possible cause. Checked against the sandbox's behavior in
  // the recorded runs of Claude Code 2.1.322 on macOS.
  it("names the Claude Code sandbox as a possible cause when it cannot connect inside it", async () => {
    await privateSocket.close();
    const res = await run(["say", "Hi."], { env: { SANDBOX_RUNTIME: "1" } });

    // Leads with the exclusion that keeps the CLI path, then the MCP tool; says the bridge may be
    // running; never offers the broader local-binding grant; and still ends the command with status 0.
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toMatch(/sandbox/i);
    expect(res.stdout).toContain('"excludedCommands": ["vox say *", "vox doctor", "vox ready"]');
    expect(res.stdout).not.toContain('"vox *"');
    // The allow rule travels with the exclusion (it ends the sandbox's auto-approval), in user settings.
    expect(res.stdout).toContain('"allow": ["Bash(vox say:*)", "Bash(vox ready:*)"]');
    expect(res.stdout).toContain("~/.claude/settings.json");
    expect(res.stdout).not.toMatch(/project settings/);
    // The exclusion matches only a bare command, and managed settings may refuse it.
    expect(res.stdout).toMatch(/single command that begins with vox/);
    expect(res.stdout).toMatch(/no VOX_PORT= prefix, full path, pipe, heredoc, && or ;/);
    expect(res.stdout).toMatch(/managed settings/);
    expect(res.stdout).toMatch(/may well be running/);
    expect(res.stdout.indexOf("excludedCommands")).toBeLessThan(res.stdout.indexOf("MCP"));
    expect(res.stdout).toMatch(/MCP/);
    expect(res.stdout).not.toMatch(/allowLocalBinding/);
  });

  // Only the exact marker SANDBOX_RUNTIME=1 selects the sandbox wording: a looser test (any non-empty
  // value) would tell users outside the sandbox to edit their settings.
  it.each(["0", "", "true"])("keeps the not-running message when SANDBOX_RUNTIME is %j", async (value) => {
    await privateSocket.close();
    const res = await run(["say", "Hi."], { env: { SANDBOX_RUNTIME: value } });

    expect(res.code).toBe(0);
    expect(res.stdout.trim()).toBe(`Agent Vox is not running on port ${String(port)}; start it with /agentvox:vox`);
  });

  // Bug: `vox say --help` posted the literal text "--help" to the bridge, to be spoken in the call.
  it.each([["--help"], ["-h"]])(
    "prints its own help for %s, exit status 0, and sends nothing",
    async (flag) => {
      const res = await run(["say", flag]);

      expect(res.code).toBe(0);
      expect(res.stderr).toBe("");
      expect(res.stdout).toContain("vox say <text...>");
      expect(res.stdout).toContain(`${String(SAY_MAX_CHARS)} characters`);
      expect(events).toEqual([]);
    },
  );

  it("help tells Claude to run vox say on its own when the sandbox is on", async () => {
    const res = await run(["say", "--help"]);

    expect(res.stdout).toMatch(/sandbox on, run vox say "<text>" on its own: a pipe, heredoc, prefix or full path stays sandboxed/);
  });

  it("help says the no-argument form reads stdin until end of file", async () => {
    const res = await run(["say", "--help"]);

    expect(res.stdout).toMatch(/reads? the text from stdin until end of file/);
  });

  // Bug (N3): the unknown-option error printed every command's usage, not the say usage.
  it("is a usage error for an unknown option, showing the say usage, and sends nothing", async () => {
    const res = await run(["say", "--loud", "Hi."]);

    expect(res.code).toBe(2);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("say: unknown option --loud");
    expect(res.stderr).toContain("vox say -- <text...>");
    expect(res.stderr).not.toContain("vox start [options]");
    expect(events).toEqual([]);
  });

  it("speaks text after -- verbatim, even when it looks like an option", async () => {
    const res = await run(["say", "--", "--help", "is", "a", "flag."]);

    expect(res.code).toBe(0);
    expect(events).toEqual([{ sessionId: "s-42", text: "--help is a flag." }]);
  });

  it("speaks text that starts with a single dash, such as a negative number", async () => {
    const res = await run(["say", "-5 degrees", "outside."]);

    expect(res.code).toBe(0);
    expect(events).toEqual([{ sessionId: "s-42", text: "-5 degrees outside." }]);
  });

  it("is a usage error with no text, showing the say usage rather than every command", async () => {
    const res = await run(["say"]);

    expect(res.code).toBe(2);
    expect(res.stderr).toContain(`vox: ${SAY_EMPTY_MESSAGE}\n`);
    expect(res.stderr).toContain("vox say -- <text...>");
    expect(res.stderr).not.toContain("vox start [options]");
  });
});

/**
 * Help must be local output: no bridge, Node, stdin transport or external cat is needed.
 * Bash can deadlock while preloading a heredoc into a pipe smaller than its build-time capacity.
 * Cat refusal and a DEBUG trap rejecting heredoc commands guard the transport boundary on CI,
 * including builtin read heredocs, even when native pipes have ample room.
 * @see https://ftp.gnu.org/gnu/bash/bash-5.3-patches/bash53-016
 */
describe.each(["inherited Bash", "without cat", "/bin/bash without cat", "without heredoc transport"])("vox help/usage: %s", (mode) => {
  it.each([
    { args: ["--help"], code: 0, heading: "  vox say <text...>" },
    { args: ["-h"], code: 0, heading: "  vox say <text...>" },
    { args: ["help"], code: 0, heading: "  vox say <text...>" },
    { args: ["say", "--help"], code: 0, heading: "  vox say -- <text...>" },
    { args: ["say", "-h"], code: 0, heading: "  vox say -- <text...>" },
    { args: ["mcp", "--help"], code: 0, heading: "  claude mcp add -s user vox -- vox mcp" },
    { args: ["mcp", "-h"], code: 0, heading: "  claude mcp add -s user vox -- vox mcp" },
    { args: [], code: 2, heading: "vox: missing command" },
    { args: ["shout"], code: 2, heading: "vox: unknown command: shout" },
    { args: ["say", "--loud"], code: 2, heading: "vox: say: unknown option --loud" },
    { args: ["say"], code: 2, heading: "vox: say needs the text to speak" },
    { args: ["say", "   "], code: 2, heading: "vox: say needs the text to speak" },
  ])("$args prints complete usage and exits $code without sending anything", async ({ args, code, heading }) => {
    const bin = mkdtempSync(join(tmpdir(), "agentvox-help-"));
    try {
      // Keep the real shebang and selected Bash; make external help delivery fail on every platform.
      writeFileSync(join(bin, "cat"), "#!/bin/bash\nprintf '%s\\n' 'help invoked external cat' >&2\nexit 97\n", { mode: 0o755 });
      if (mode === "/bin/bash without cat") symlinkSync("/bin/bash", join(bin, "bash"));
      // DEBUG runs before redirection; functrace carries it into usage functions. This forbids
      // heredoc transport itself, rather than assuming every future heredoc would invoke cat.
      const guard = join(bin, "guard.bash");
      writeFileSync(guard, `set -T
trap 'case $BASH_COMMAND in *"<<"*) printf "%s\\n" "help attempted heredoc transport" >&2; exit 97 ;; esac' DEBUG
`);
      const inherited = process.env["PATH"] ?? "/usr/bin:/bin";
      const result = await run(args, {
        env: {
          PATH: mode === "inherited Bash" ? inherited : `${bin}:${inherited}`,
          ...(mode === "without heredoc transport" ? { BASH_ENV: guard } : {}),
        },
        timeoutMs: 1000,
      });
      expect(result.code).toBe(code);
      const output = code === 0 ? result.stdout : result.stderr;
      expect(code === 0 ? result.stderr : result.stdout).toBe("");
      expect(output).toContain(heading);
      expect(output).toContain("Usage:\n");
      expect(output.endsWith("Environment: VOX_PORT (default 7331), CLAUDE_CODE_SESSION_ID (set by Claude Code)\n")).toBe(true);
      expect(output).not.toContain("help invoked external cat");
      expect(output).not.toContain("help attempted heredoc transport");
      expect(events).toEqual([]);
      expect(snapshotQueries).toEqual([]);
      expect(mints).toEqual([]);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });
});

/**
 * `VOX_PORT` is spliced into the URL `vox say` posts the spoken text to, so only a whole number
 * from 1 to 65535 may reach it; a set value that is anything else is refused (exit 2, nothing
 * posted) rather than replaced by the default port, which may be a live call. A stand-in `curl`
 * records the URL instead of connecting, so no value here can reach a real bridge. The full table
 * of values and messages is in `vox-port.test.ts`.
 */
/**
 * Version skew: a `vox` or MCP server from the release before the reply token, still running after
 * the bridge is upgraded. The bridge answers its token-less say with a 403 so these clients report
 * a failure rather than misreading an unknown 200 outcome as spoken. This pins what reaches Claude:
 * the update-or-restart text arrives, but embedded in the raw JSON body of the 403.
 * @see ../../../../docs/superpowers/specs/2026-11-09-reply-token.md ("Version skew")
 */
describe("clients released before the reply token, against a bridge that refuses their say", () => {
  const REFUSAL_TEXT = SAY_RESULT_TEXT["reply-token-refused"];
  /** The text as it appears inside the JSON body the old clients print verbatim. */
  const REFUSAL_IN_JSON = JSON.stringify(REFUSAL_TEXT).slice(1, -1);

  beforeEach(() => {
    sayOutcome = "reply-token-refused";
  });

  it("old vox say fails with exit status 1 and prints the update-or-restart text inside the raw 403 body", async () => {
    const res = await run(["say", "Reply."], { command: OLD_VOX });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr.startsWith("Agent Vox rejected the call (403): {")).toBe(true);
    expect(res.stderr).toContain(REFUSAL_IN_JSON);
    expect(res.stderr).toContain("update Agent Vox, then restart the Claude Code session");
  });

  it("the old MCP say returns an error result whose text holds the update-or-restart text inside the raw 403 body", async () => {
    const result = await oldCallBridge("say", { text: "Reply." }, { port, sessionId: "s-42" });
    expect(result.isError).toBe(true);
    const text = result.content.map((c) => (c.type === "text" ? c.text : "")).join("");
    expect(text.startsWith("Agent Vox rejected the call (403): {")).toBe(true);
    expect(text).toContain(REFUSAL_IN_JSON);
  });

  it("never reports the refused say as sent", async () => {
    const cli = await run(["say", "Reply."], { command: OLD_VOX });
    const mcp = await oldCallBridge("say", { text: "Reply." }, { port, sessionId: "s-42" });
    expect(cli.stdout).not.toContain(SAY_RESULT_TEXT.sent);
    expect(JSON.stringify(mcp.content)).not.toContain(SAY_RESULT_TEXT.sent);
  });
});

describe("vox say preflight with a recording transport", () => {
  let fakeBin: string;
  let urlFile: string;

  beforeEach(() => {
    fakeBin = mkdtempSync(join(tmpdir(), "vox-fake-curl-"));
    urlFile = join(fakeBin, "url.txt");
    // Records curl's last argument (the URL) and answers like the bridge's 200 for `say`.
    writeFileSync(
      join(fakeBin, "curl"),
      `#!/bin/sh\nfor a; do last=$a; done\nprintf '%s' "$last" > "${urlFile}"\nprintf '{"ok":true}\\n200'\n`,
    );
    chmodSync(join(fakeBin, "curl"), 0o755);
  });

  afterEach(() => {
    rmSync(fakeBin, { recursive: true, force: true });
  });

  it.each(["C", "C.UTF-8"])("rejects nonbreaking-space-only text before calling curl in %s", async (locale) => {
    const res = await run(["say", "\u00a0\u00a0"], { env: { LC_ALL: locale, PATH: `${fakeBin}:/usr/bin:/bin` } });

    expect(existsSync(urlFile)).toBe(false);
    expect(res.code).toBe(2);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("vox: say needs the text to speak\n");
  });

  // The shared say contract caps the optional reply token at 64 code points.
  // @see ../../../../docs/superpowers/specs/2026-11-09-reply-token.md ("The say contract")
  it.each(["x", "😀"])("calls curl at 64 reply-token code points and rejects 65 before transport (%s)", async (point) => {
    const options = { env: { PATH: `${fakeBin}:/usr/bin:/bin` } };

    expect((await run(["say", "--reply-token", point.repeat(64), "Hi."], options)).code).toBe(0);
    expect(readFileSync(urlFile, "utf8")).toBe(`http://127.0.0.1:${String(port)}/api/tools/say`);
    rmSync(urlFile);

    const res = await run(["say", "--reply-token", point.repeat(65), "Hi."], options);

    expect(existsSync(urlFile)).toBe(false);
    expect(res).toMatchObject({ code: 2, stdout: "", stderr: expect.stringContaining("--reply-token exceeds 64 characters") as unknown });
  });

  async function urlPostedFor(voxPort: string): Promise<string> {
    const res = await run(["say", "Hi."], {
      // The recording stub receives the default port's URL and never connects; the bridge guard's
      // curl shim otherwise refuses a guarded URL.
      env: { VOX_PORT: voxPort, PATH: `${fakeBin}:/usr/bin:/bin`, VOX_TEST_STUB_SEES_GUARDED_URL: "1" },
    });
    expect(res.code).toBe(0);
    return readFileSync(urlFile, "utf8");
  }

  /** Runs `vox say` with `voxPort` and expects a refusal that posted nothing. */
  async function refusedFor(voxPort: string): Promise<string> {
    const res = await run(["say", "Hi."], {
      env: { VOX_PORT: voxPort, PATH: `${fakeBin}:/usr/bin:/bin` },
    });
    expect(res.code).toBe(2);
    expect(res.stdout).toBe("");
    expect(existsSync(urlFile)).toBe(false);
    return res.stderr;
  }

  // Bug: VOX_PORT='7331@localhost:<n>/collect?' made the URL
  // http://127.0.0.1:7331@localhost:<n>/collect?/api/tools/say, whose host is localhost:<n>, so the
  // spoken text went to whatever listened there. It is refused now, so nothing is posted anywhere.
  it("never lets a VOX_PORT that names another host or path redirect the spoken text", async () => {
    const other = createServer();
    const received: string[] = [];
    other.on("connection", (socket) => {
      socket.on("data", (chunk) => received.push(chunk.toString("utf8")));
    });
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    const otherPort = (other.address() as { port: number }).port;
    try {
      const stderr = await refusedFor(`7331@localhost:${String(otherPort)}/collect?`);

      expect(stderr).toContain("VOX_PORT has characters other than digits");
      expect(received).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => other.close(() => {
          resolve();
        }));
    }
  });

  it.each([
    ["1", "1"],
    ["65535", "65535"],
    ["7331", "7331"],
    ["08080", "8080"],
    ["000008080", "8080"],
  ])("uses VOX_PORT=%s (a whole number from 1 to 65535) as port %s", async (value, expected) => {
    expect(await urlPostedFor(value)).toBe(`http://127.0.0.1:${expected}/api/tools/say`);
  });

  it.each([
    ["0"],
    ["65536"],
    ["99999999999999999999"],
    ["18446744073709559696"],
    ["+8080"],
    [" 8080"],
    ["8080 "],
    ["-1"],
    ["80.5"],
    ["8e3"],
    ["0x1F90"],
    ["8080/x"],
    ["8080@evil.example:1"],
    ["evil.example"],
  ])("refuses VOX_PORT=%j instead of falling back to the default port", async (value) => {
    expect(await refusedFor(value)).toMatch(/^vox: VOX_PORT /);
  });

  it("refuses an empty VOX_PORT (set, but naming no port) instead of using the default", async () => {
    expect(await refusedFor("")).toBe(
      "vox: VOX_PORT is empty. Use a whole number from 1 to 65535, or unset it to use 7331.\n",
    );
  });
});

describe("vox usage", () => {
  it("is a usage error for an unknown command", async () => {
    const res = await run(["shout", "hi"]);

    expect(res.code).toBe(2);
    expect(res.stderr).toContain("unknown command: shout");
  });

  it("no longer accepts the retired present command", async () => {
    const res = await run(["present", "--title", "T", "--summary", "S", "--markdown", "x"]);

    expect(res.code).toBe(2);
    expect(res.stderr).toContain("unknown command: present");
    expect(events).toEqual([]);
  });

  it("prints help listing every subcommand with exit status 0", async () => {
    const res = await run(["--help"]);

    expect(res.code).toBe(0);
    for (const usage of [
      "vox say <text...>",
      "vox start [options]",
      "vox probe [options] <text>",
      "vox link [options]",
      "vox doctor",
      "vox ready",
      "vox stop [--hang-up]",
      "vox mcp",
    ]) {
      expect(res.stdout).toContain(usage);
    }
  });

  it("points to every subcommand's own help, probe included", async () => {
    const res = await run(["--help"]);

    for (const help of [
      "vox say --help",
      "vox start --help",
      "vox probe --help",
      "vox link --help",
      "vox doctor --help",
      "vox ready --help",
      "vox stop --help",
      "vox mcp --help",
    ]) {
      expect(res.stdout).toContain(help);
    }
  });

  it("is a usage error with no command", async () => {
    const res = await run([]);

    expect(res.code).toBe(2);
    expect(res.stderr).toContain("missing command");
  });
});

/**
 * `vox ready`: `bin/vox` hands it to the Node CLI. Its outcomes are covered against a real bridge
 * in `ready-parity.test.ts`; here, that the installed script reaches it and prints its help
 * without contacting any bridge.
 */
describe("vox ready", () => {
  it("prints its help, which says it never starts a call, and exits 0", async () => {
    const res = await run(["ready", "--help"], { command: installFixture({ built: true }), env: { ...NODE_SUBCOMMAND_ENV, VOX_PORT: "1" } });

    expect(res.code).toBe(0);
    expect(res.stdout).toContain("usage: vox ready");
    expect(res.stdout).toContain("starts the bridge if needed");
    expect(res.stdout).toContain("It never starts a call");
  });

  it("refuses to start the bridge when voice settings are missing", async () => {
    const home = mkdtempSync(join(tmpdir(), "vh-cli-"));
    const port = await freePort();
    const res = await run(["ready"], {
      command: installFixture({ built: true }),
      env: { ...NODE_SUBCOMMAND_ENV, HOME: home, VOX_PORT: String(port), CLAUDE_CODE_SESSION_ID: "s-thread" },
    });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe("vox: Not readied: Set OPENAI_API_KEY and OPENAI_PROJECT_ID in ~/.agentvox/.env or your shell, then try again.\n");
    expect(existsSync(join(home, ".agentvox", "run"))).toBe(false);
  });
});

/**
 * `vox link`: mints a remote link through the surface command contract as a one-shot `launcher`
 * surface and prints it for the person at the terminal. The bridge here is the real command route
 * and dispatcher on its own port, with a fake `remoteLink.mint` handler; the script runs from the
 * installed-looking package, so `bin/vox` hands `link` to the Node CLI as a user's shell would.
 *
 * The invitation and expiry are printed together. Refusals belong on stderr with exit status 1;
 * usage errors exit 2, as `vox say`'s do. Agent-tool calls must refuse before contacting a bridge.
 */
describe("vox hang-up", () => {
  const hangUp = (args: readonly string[], env: Record<string, string> = {}) => run(["hang-up", ...args], {
    command: installFixture({ built: true }), env: { ...NODE_SUBCOMMAND_ENV, ...env },
  });

  it("reports an acknowledged hang-up and exits successfully", async () => {
    expect(await hangUp([])).toEqual({ code: 0, stdout: "Call ended.\n", stderr: "" });
  });

  it("refuses inherited tool invocations and invalid arguments", async () => {
    expect(await hangUp([], { CLAUDECODE: "1" })).toEqual({
      code: 1, stdout: "", stderr: "vox: run vox hang-up from your own terminal.\n",
    });
    expect((await hangUp(["unexpected"])).code).toBe(2);
  });

  it("fails if the private socket is absent", async () => {
    const unused = await freePort();
    const result = await hangUp([], { VOX_PORT: String(unused) });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Agent Vox");
  });
});

describe("vox link", () => {
  const link = (args: readonly string[], env: Record<string, string> = {}): Promise<RunResult> =>
    run(["link", ...args], {
      command: installFixture({ built: true }),
      env: { ...NODE_SUBCOMMAND_ENV, ...env },
    });

  it("refuses the installed engine's agent-tool environment before any mint", async () => {
    const res = await link([], { CLAUDECODE: "1" });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe("vox: phone links must be requested by typing /agentvox:link yourself in the session.\n");
    expect(mints).toEqual([]);
  });

  it("an ordinary terminal with no agent marker still mints", async () => {
    const res = await link([], { CLAUDECODE: "" });
    expect(res.code).toBe(0);
    expect(mints).toHaveLength(1);
  });

  it("prints the minted link on a line of its own, then when it expires, and exits 0", async () => {
    const res = await link([]);

    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    const lines = res.stdout.split("\n");
    expect(lines[0]).toBe(FAKE_LINK);
    expect(lines[1]).toBe("Good for one call; expires at 2026-11-02T19:16:13.412Z.");
    expect(res.stdout).toContain("Anyone with this unused link can join and take over the call");
    expect(res.stdout).toContain("conversation history");
    expect(res.stdout).toContain("syncs to remote viewers");
    expect(res.stdout).toContain("visible to the model");
    expect(res.stdout).toContain("type /agentvox:link yourself");
  });

  it("prints no QR code when its output goes to a program, even from an image-capable terminal", async () => {
    // The code is for a person looking at the terminal; piped output stays the link text alone.
    const res = await link([], { TERM_PROGRAM: "iTerm.app", KITTY_WINDOW_ID: "1" });

    expect(res.code).toBe(0);
    expect(res.stdout.split("\n")[0]).toBe(FAKE_LINK);
    expect(res.stdout).not.toContain("\x1b");
    expect(res.stdout).not.toContain("QR code");
    expect(res.stderr).toBe("");
  });

  it("accepts --no-qr and still prints the link", async () => {
    const res = await link(["--no-qr"]);

    expect(res.code).toBe(0);
    expect(res.stdout.split("\n")[0]).toBe(FAKE_LINK);
    expect(mints).toHaveLength(1);
  });

  it("sends remoteLink.mint as a cli launcher surface, with a fresh surface id on every run", async () => {
    await link([]);
    await link([]);

    expect(mints).toHaveLength(2);
    const [first, second] = mints;
    expect(first?.surface).toMatchObject({ host: "cli", role: "launcher" });
    expect(second?.surface).toMatchObject({ host: "cli", role: "launcher" });
    expect(first?.surface.id).not.toBe(second?.surface.id);
    expect(first?.args).toEqual({});
  });

  it.each([
    ["--user", ["--user", "Ada"], {}, { user: "Ada" }],
    ["VOX_USER_NAME when no --user is given", [], { VOX_USER_NAME: "Grace" }, { user: "Grace" }],
    ["--user over VOX_USER_NAME", ["--user", "Ada"], { VOX_USER_NAME: "Grace" }, { user: "Ada" }],
  ])("names the user on the link with %s", async (_label, args, env, expected) => {
    await link(args, env);

    expect(mints.map((m) => m.args)).toEqual([expected]);
  });

  /** The rule a refused name's message ends with, written from the call contract's wording. */
  const LINK_NAME_RULE =
    "a name is 1 to 40 characters, without control characters, bidirectional controls, zero-width spaces, brackets, double quotes, backticks, backslashes or a vertical bar";

  it("refuses a typed --user the phone page could not use, as a usage error, and mints nothing", async () => {
    const res = await link(["--user", "x".repeat(41)]);

    expect(res.code).toBe(2);
    expect(res.stderr).toContain(`vox: invalid --user: is longer than 40 characters; ${LINK_NAME_RULE}\n`);
    expect(mints).toEqual([]);
  });

  it("names what was found when a typed --user holds structural punctuation", async () => {
    // Regression: the message said "printable characters", which "Ana [dev]" already is.
    const res = await link(["--user", "Ana [dev]"]);

    expect(res.code).toBe(2);
    expect(res.stderr).toContain(`vox: invalid --user: contains a square bracket ([); ${LINK_NAME_RULE}\n`);
    expect(mints).toEqual([]);
  });

  it("mints an unnamed link when the configured VOX_USER_NAME cannot be used, and warns why", async () => {
    const res = await link([], { VOX_USER_NAME: "Ada\u202eevil" });

    expect(res.code).toBe(0);
    expect(res.stderr).toContain(
      `vox: VOX_USER_NAME not used: contains a bidirectional control (U+202E); ${LINK_NAME_RULE}. The voice agent says "the user".\n`,
    );
    expect(mints.map((m) => m.args)).toEqual([{}]);
  });

  it("says which settings turn remote links on, never their values, when the bridge has none configured", async () => {
    mintHandler = () =>
      Promise.reject(new CommandRefusal("unavailable", "Remote links are not configured."));

    const res = await link([], {
      VOX_MAILBOX_BUCKET: "bucket-value-not-real",
      AWS_REGION: "region-value-not-real",
    });

    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("remote links are not configured in Agent Vox");
    expect(res.stderr).toContain("VOX_MAILBOX_BUCKET");
    expect(res.stderr).toContain("AWS_REGION");
    expect(res.stderr).not.toContain("bucket-value-not-real");
    expect(res.stderr).not.toContain("region-value-not-real");
  });

  it("reports a bridge that does not let the terminal mint, with exit status 1", async () => {
    commandAnswerOverride = {
      type: "rejected",
      commandId: "x",
      reason: "not-allowed",
      message: "A launcher surface may not send remoteLink.mint.",
    };

    const res = await link([]);

    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("this Agent Vox instance does not let the terminal mint links");
    expect(res.stderr).toContain("A launcher surface may not send remoteLink.mint.");
  });

  it("reports a mint that failed upstream with the bridge's reason, and exit status 1", async () => {
    mintHandler = () => Promise.reject(new Error("S3 PutObject denied"));

    const res = await link([]);

    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe("vox: minting the link failed: S3 PutObject denied\n");
  });

  it("prints the bridge's credential diagnosis for a failed link", async () => {
    mintHandler = () => Promise.reject(new CommandRefusal("failed", "The bridge's storage credentials are missing, invalid or expired. Check the credentials configured for phone links, then try again."));
    const res = await link([]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("The bridge's storage credentials are missing, invalid or expired. Check the credentials configured for phone links, then try again.");
  });

  it("reports that the bridge refused its endpoint, using the bridge's settings", async () => {
    mintHandler = () => Promise.reject(new CommandRefusal(
      "unavailable", "VOX_MAILBOX_ENDPOINT must be an HTTPS origin with no path, query, fragment or user information.",
    ));
    const res = await link([], { VOX_MAILBOX_ENDPOINT: "https://fake-caller-endpoint.example" });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe("vox: remote links are off. VOX_MAILBOX_ENDPOINT must be an HTTPS origin with no path, query, fragment or user information.\n");
  });

  it("reports a mint refused for now, such as while a phone holds the call", async () => {
    mintHandler = () =>
      Promise.reject(new CommandRefusal("not-allowed-now", "A phone already holds the call."));

    const res = await link([]);

    expect(res.code).toBe(1);
    expect(res.stderr).toBe("vox: no link minted: A phone already holds the call.\n");
  });

  it("says the bridge is not running on its port, with exit status 1, when nothing listens there", async () => {
    const nobody = await freePort();

    const res = await link([], { VOX_PORT: String(nobody) });

    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe(
      `vox: Agent Vox is not running on port ${String(nobody)}; start it with /agentvox:vox\n`,
    );
  });

  it("says the bridge is too old when it has no surface command route", async () => {
    const router = new Router();
    const bare = await listen(router);
    const socket = await listenPrivately(router, TEST_HOME, Number(new URL(bare.baseUrl).port));
    try {
      const res = await link([], { VOX_PORT: new URL(bare.baseUrl).port });

      expect(res.code).toBe(1);
      expect(res.stdout).toBe("");
      expect(res.stderr).toBe(
        `vox: Agent Vox on port ${new URL(bare.baseUrl).port} has no surface command route (HTTP 404); it is older than this vox, so restart it with this version\n`,
      );
    } finally {
      await socket.close();
      await bare.close();
    }
  });

  it.each([
    [503, { error: "unavailable" }, 'Agent Vox refused the request (HTTP 503): {"error":"unavailable"}'],
    [200, {}, "Agent Vox's answer was not a command answer"],
    [200, { type: "ack", commandId: "mint", rev: 7 }, "Agent Vox acknowledged the mint without a link"],
    [200, { type: "rejected", commandId: "mint", reason: "unknown-command", message: "unsupported" },
      "Agent Vox refused the mint (unknown-command): unsupported; it may be older than this vox"],
  ])("reports a link response at HTTP %s with unchanged failure status", async (status, body, message) => {
    const router = new Router().on("POST", "/api/surface/commands", (_req, res) => {
      sendJson(res, status, body);
    });
    const fake = await listen(router);
    const socket = await listenPrivately(router, TEST_HOME, Number(new URL(fake.baseUrl).port));
    try {
      const res = await link([], { VOX_PORT: new URL(fake.baseUrl).port });
      expect(res).toEqual({ code: 1, stdout: "", stderr: `vox: ${message}\n` });
      expect(mints).toEqual([]);
    } finally {
      await socket.close();
      await fake.close();
    }
  });

  it.each([["--help"], ["-h"]])("%s prints link's own help and mints nothing", async (flag) => {
    const res = await link([flag]);

    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toContain("vox link [options]");
    expect(res.stdout).toContain("/agentvox:link");
    expect(res.stdout).toContain("conversation history");
    expect(res.stdout).toContain("syncs to remote viewers");
    expect(res.stdout).toContain("visible to the model");
    expect(res.stdout).not.toContain("keep it out of chats");
    expect(res.stdout).toContain("--user <name>");
    expect(res.stdout).toContain("VOX_PORT");
    expect(res.stdout).toMatch(/Exit status: 0 when the link was printed; 1 when/);
    expect(res.stdout).not.toContain("vox start [options]");
    expect(mints).toEqual([]);
  });

  it("is a usage error, exit 2, for a stray argument, even after --", async () => {
    for (const args of [["bogus"], ["--", "bogus"]]) {
      const res = await link(args);

      expect(res.code).toBe(2);
      expect(res.stdout).toBe("");
      expect(res.stderr).toContain("vox: link: unexpected argument: bogus");
      expect(res.stderr).toContain("vox link [options]");
    }
    expect(mints).toEqual([]);
  });

  it("is a usage error, exit 2, for an unknown option", async () => {
    const res = await link(["--port", "7444"]);

    expect(res.code).toBe(2);
    expect(res.stderr).toContain("vox: link: unknown option --port");
    expect(mints).toEqual([]);
  });

  it("accepts a bare -- with nothing after it", async () => {
    const res = await link(["--"]);

    expect(res.code).toBe(0);
    expect(mints).toHaveLength(1);
  });
});

/**
 * Lays out an installed-looking package in a temp directory: a copy of `bin/vox`, and (when
 * `built`) `dist/cli.js` and `dist/mcp/voice-tools.js` as symlinks to the run's bundle of them.
 * Returns the `vox` on a separate PATH directory: a relative symlink to the copy, as
 * `ln -s` onto PATH or a package manager's bin shim would leave it.
 */
function installFixture({ built }: { built: boolean }): string {
  const root = mkdtempSync(join(tmpdir(), "agentvox-bin-"));
  const pkg = join(root, "lib", "agentvox");
  mkdirSync(join(pkg, "bin"), { recursive: true });
  copyFileSync(SCRIPT, join(pkg, "bin", "vox"));
  chmodSync(join(pkg, "bin", "vox"), 0o755);
  if (built) {
    mkdirSync(join(pkg, "dist", "mcp"), { recursive: true });
    symlinkSync(CLI_BUNDLE, join(pkg, "dist", "cli.js"));
    symlinkSync(MCP_BUNDLE, join(pkg, "dist", "mcp", "voice-tools.js"));
  }
  mkdirSync(join(root, "bin"));
  const onPath = join(root, "bin", "vox");
  symlinkSync(join("..", "lib", "agentvox", "bin", "vox"), onPath);
  return onPath;
}

/**
 * `vox doctor`: reports the running bridge from the surface snapshot, as the MCP `doctor` tool
 * does, and prints no secret. The bridge here serves a snapshot route the test controls, so each
 * field's wording is checked by hand-written expected text; the script runs from the
 * installed-looking package, as a user's shell would run it.
 *
 * Exit status: 0 for a valid snapshot; 1 when no bridge answers or its answer is not a snapshot;
 * 2 for a usage error, as `vox link`'s.
 */
describe("vox doctor", () => {
  const doctor = (
    args: readonly string[] = [],
    env: Record<string, string> = {},
  ): Promise<RunResult> =>
    run(["doctor", ...args], {
      command: installFixture({ built: true }),
      // The throwaway HOME the fake bridge's socket lives under; doctor reads ~/.agentvox/.env there, never the real one.
      env: { ...NODE_SUBCOMMAND_ENV, HOME: TEST_HOME, ...env },
    });

  // The fake bridge serves the real /api/health, so its version is this package's own.
  // Both listeners answer as one bridge: the socket's health names the snapshot's run.
  const header = (rev = 12): string =>
    `Agent Vox bridge on port ${String(port)}\n` +
    `Listeners: TCP 127.0.0.1:${String(port)} and the private socket ~/.agentvox/run/${String(port)}.sock\n` +
    `Run: run-test-1, revision ${String(rev)}\nVersion: ${readPackageVersion()}\n`;

  it("says Windows is unsupported without contacting the bridge", async () => {
    const dir = privateHome();
    const platformStub = join(dir, "platform.cjs");
    writeFileSync(platformStub, 'Object.defineProperty(process, "platform", { value: "win32" });\n');
    const res = await doctor([], { NODE_OPTIONS: `--require=${platformStub}` });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("Windows is unsupported");
    expect(snapshotQueries).toEqual([]);
  });

  it("reports when the private bridge says its TCP page port is occupied", async () => {
    snapshotAnswer = snapshotOf(bridgeState({ tcp: "port-in-use" }));
    const res = await doctor();
    expect(res.stdout).toContain(`TCP port ${String(port)} is in use`);
    expect(res.stdout).not.toContain(`TCP 127.0.0.1:${String(port)} and the private socket`);
  });

  it("warns when user sandbox settings can block the CLI and names the required settings", async () => {
    const settingsDir = join(TEST_HOME, ".claude");
    mkdirSync(settingsDir, { recursive: true });
    writeFileSync(join(settingsDir, "settings.json"), JSON.stringify({
      sandbox: { enabled: true, excludedCommands: ["vox say *", "vox doctor"] },
    }));
    try {
      const res = await doctor();
      expect(res.stdout).toContain("sandbox may be blocking vox");
      expect(res.stdout).toContain('"excludedCommands": ["vox say *", "vox doctor", "vox ready"]');
      expect(res.stdout).toContain("Bash(vox say:*)");
      expect(res.stdout).toContain("Bash(vox ready:*)");
      expect(res.stdout).toContain("~/.claude/settings.json");
    } finally {
      rmSync(settingsDir, { recursive: true, force: true });
    }
  });

  it("reports an idle, unbound bridge field by field, and exits 0", async () => {
    const res = await doctor();

    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toBe(
      `${header()}Call: idle\nSession: not bound\nRequests in flight: none\nPermission: none pending\nRemote links: not configured\n`,
    );
  });

  it("reports a live call on the phone, a bound session and remote links being configured", async () => {
    snapshotAnswer = snapshotOf(
      bridgeState({
        call: { phase: "live", media: "phone", placement: null },
        session: {
          agent: "claude-code",
          label: "proj",
          cwd: "/x/proj",
          id: "s-42",
          bindingGeneration: 1,
          reachable: true,
          activitySeen: true,
        },
        features: { remoteLinks: true, voice: { missing: [] } },
      }),
    );
    const res = await doctor();

    expect(res.code).toBe(0);
    expect(res.stdout).toBe(
      `${header()}Call: live on the phone\nSession: proj (claude-code), id s-42, reachable, activity seen\n` +
        "Requests in flight: none\nPermission: none pending\nRemote links: configured\nPhone link signing: could not check the bridge\n",
    );
  });

  /**
   * With remote links on, the doctor always reports the phone link's bucket, read-only: whether it
   * keeps object versions and whether the documented lifecycle rules are applied. The bucket is a
   * stand-in S3 endpoint the test controls; the exact lines are written by hand from the setup guide.
   *
   * @see ../../../../docs/phone-link.md
   */
  describe("the phone link's bucket", () => {
    let s3: FakeS3;
    beforeEach(async () => {
      s3 = await startFakeS3();
    });
    afterEach(async () => {
      await s3.close();
    });

    const bucketDoctor = (extra: Record<string, string> = {}): Promise<RunResult> => {
      snapshotAnswer = snapshotOf(bridgeState({ features: { remoteLinks: true, voice: { missing: [] } } }));
      return doctor([], {
        VOX_MAILBOX_BUCKET: "pin-test-bucket",
        AWS_REGION: "us-east-1",
        AWS_ENDPOINT_URL: s3.endpoint,
        NODE_EXTRA_CA_CERTS: s3.certificatePath,
        AWS_ACCESS_KEY_ID: "not-real",
        AWS_SECRET_ACCESS_KEY: "not-real",
        ...extra,
      });
    };
    const bucketLines = (res: RunResult): string[] => res.stdout.split("\n").filter((l) => l.startsWith("Phone link bucket"));

    it("reports a versioned bucket with the documented rules applied, and only reads", async () => {
      s3.answers = { versioning: versioningAnswer("Enabled"), lifecycle: lifecycleAnswer(DOCUMENTED_RULES) };
      const res = await bucketDoctor();

      expect(res.code).toBe(0);
      expect(res.stdout).toContain("Note: phone link bucket checks use this process's storage settings and credentials.");
      expect(bucketLines(res)).toEqual([
        "Phone link bucket versioning: enabled",
        "Phone link bucket lifecycle rules: applied",
      ]);
      // Exactly the two read-only bucket calls: a stray object read or listing would fail this.
      expect([...s3.requests].sort()).toEqual(["GET /pin-test-bucket/?lifecycle=", "GET /pin-test-bucket/?versioning="]);
    });

    it("reads a gateway with the endpoint and profile from the settings file and flags unverified version cleanup", async () => {
      const file = join(TEST_HOME, ".agentvox", ".env");
      const credentials = join(TEST_HOME, "fake-credentials");
      const config = join(TEST_HOME, "fake-config");
      writeFileSync(file, `VOX_MAILBOX_ENDPOINT=${s3.endpoint}\nVOX_MAILBOX_PROFILE=fake-mailbox\n`, { mode: 0o600 });
      writeFileSync(credentials, "[fake-mailbox]\naws_access_key_id=fake-mailbox-id\naws_secret_access_key=fake-mailbox-secret\n", { mode: 0o600 });
      writeFileSync(config, "[profile fake-mailbox]\nendpoint_url = https://fake-profile-host.example\n");
      s3.answers = {
        versioning: { error: "NotImplemented", status: 501 },
        lifecycle: lifecycleAnswer([{ id: "expire-calls", prefix: "calls/", expirationDays: 1 }]),
      };
      const res = await bucketDoctor({
        AWS_REGION: "auto",
        AWS_ENDPOINT_URL_S3: "http://ignored-endpoint.example",
        AWS_SHARED_CREDENTIALS_FILE: credentials,
        AWS_CONFIG_FILE: config,
        AWS_ACCESS_KEY_ID: "",
        AWS_SECRET_ACCESS_KEY: "",
        AWS_EC2_METADATA_DISABLED: "true",
      });
      expect(res.code).toBe(0);
      expect(res.stdout).toContain("Note: phone link bucket checks use this process's storage settings and credentials.");
      expect(bucketLines(res)).toEqual([
        "Phone link bucket versioning: could not be read (the bucket setting could not be read)",
        "Phone link bucket lifecycle rules: current-object expiry applied; version cleanup could not be checked",
      ]);
      expect(s3.signingKeyIds).toEqual(["fake-mailbox-id", "fake-mailbox-id"]);
      for (const value of ["pin-test-bucket", "fake-mailbox", s3.endpoint]) expect(res.stdout).not.toContain(value);
    });

    it("diagnoses an invalid local endpoint without reaching storage, even when remote links are off", async () => {
      snapshotAnswer = snapshotOf(bridgeState());
      const res = await doctor([], {
        VOX_MAILBOX_BUCKET: "pin-test-bucket",
        AWS_REGION: "auto",
        VOX_MAILBOX_ENDPOINT: "https://fake-user:fake-secret@fake-account.r2.cloudflarestorage.com",
        AWS_ENDPOINT_URL: s3.endpoint,
      });
      expect(res.code).toBe(0);
      expect(res.stdout).toContain("Remote links: not configured");
      expect(res.stdout).toContain("Note: this process's mailbox settings are invalid. VOX_MAILBOX_ENDPOINT must be an HTTPS origin with no path, query, fragment or user information.");
      for (const value of ["pin-test-bucket", "fake-secret", "fake-account"]) expect(res.stdout).not.toContain(value);
      expect(s3.requests).toEqual([]);
    });

    it("uses the endpoint and profile in a writable settings target without changing its mode", async () => {
      const target = join(TEST_HOME, "linked-settings");
      writeFileSync(target, `VOX_MAILBOX_ENDPOINT=${s3.endpoint}\nVOX_MAILBOX_PROFILE=file-mailbox\n`);
      chmodSync(target, 0o664);
      symlinkSync(target, join(TEST_HOME, ".agentvox", ".env"));
      const credentials = join(TEST_HOME, "test-credentials");
      writeFileSync(credentials, "[file-mailbox]\naws_access_key_id=fake-file-id\naws_secret_access_key=fake-file-secret\n");
      const res = await bucketDoctor({
        AWS_ENDPOINT_URL: s3.endpoint,
        AWS_SHARED_CREDENTIALS_FILE: credentials,
        AWS_CONFIG_FILE: "/dev/null",
      });
      expect(res.code).toBe(0);
      expect(s3.signingKeyIds).toEqual(["fake-file-id", "fake-file-id"]);
      expect(statSync(target).mode & 0o777).toBe(0o664);
      for (const value of ["file-mailbox", s3.endpoint]) {
        expect(res.stdout + res.stderr).not.toContain(value);
      }
    });

    it("cannot confirm version cleanup when the gateway sends a bare 501", async () => {
      s3.answers = {
        versioning: { status: 501 },
        lifecycle: lifecycleAnswer([{ id: "expire-calls", prefix: "calls/", expirationDays: 1 }]),
      };
      expect(bucketLines(await bucketDoctor())).toEqual([
        "Phone link bucket versioning: could not be read (the bucket setting could not be read)",
        "Phone link bucket lifecycle rules: current-object expiry applied; version cleanup could not be checked",
      ]);
    });

    it("says R2 rejected the credentials without exposing the provider's message", async () => {
      const revoked = { error: "Unauthorized", status: 401, message: "fake-provider-internal-value" };
      s3.answers = { versioning: revoked, lifecycle: revoked };
      const result = await bucketDoctor();
      expect(bucketLines(result)).toEqual([
        "Phone link bucket versioning: could not be read (storage credentials are missing, invalid or expired)",
        "Phone link bucket lifecycle rules: could not be read (storage credentials are missing, invalid or expired)",
      ]);
      expect(result.stdout + result.stderr).not.toContain(revoked.message);
    });

    it("reports a rejected request signature without exposing the provider's message", async () => {
      const rejected = { error: "SignatureDoesNotMatch", status: 403, message: "fake-provider-internal-value" };
      s3.answers.lifecycle = rejected;
      const result = await bucketDoctor();
      expect(bucketLines(result)).toContain(
        "Phone link bucket lifecycle rules: could not be read (storage rejected the request signature. Check the secret key)",
      );
      expect(result.stdout + result.stderr).not.toContain(rejected.message);
    });

    it("says a never-versioned bucket leaves the page unpinned, and that no rules are applied", async () => {
      const res = await bucketDoctor();

      expect(bucketLines(res)).toEqual([
        'Phone link bucket versioning: never enabled, so its phone page is not pinned: anyone who can write to the bucket could swap the page under a link; turn versioning on once (docs/phone-link.md, "Pin the phone page")',
        "Phone link bucket lifecycle rules: none are applied; configure call objects under calls/ to expire after one day (docs/phone-link.md)",
      ]);
    });

    it("says a suspended bucket is not pinned", async () => {
      s3.answers = { versioning: versioningAnswer("Suspended"), lifecycle: lifecycleAnswer(DOCUMENTED_RULES) };
      const res = await bucketDoctor();

      expect(bucketLines(res)[0]).toBe(
        'Phone link bucket versioning: suspended, so its phone page is not pinned; turn versioning back on (docs/phone-link.md, "Pin the phone page")',
      );
    });

    it("names the documented rule that is missing", async () => {
      s3.answers = {
        versioning: versioningAnswer("Enabled"),
        lifecycle: lifecycleAnswer([EXPIRE_CALLS]),
      };
      const res = await bucketDoctor();

      expect(bucketLines(res)[1]).toBe(
        'Phone link bucket lifecycle rules: missing remove-expired-delete-markers; apply lifecycle.json so call objects and older versions expire (docs/phone-link.md, "Bucket setup")',
      );
    });

    it("does not count a disabled rule or one on another prefix as applied", async () => {
      s3.answers = {
        versioning: versioningAnswer("Enabled"),
        lifecycle: lifecycleAnswer([
          { ...EXPIRE_CALLS, status: "Disabled" },
          { ...REMOVE_DELETE_MARKERS, prefix: "other/" },
        ]),
      };
      const res = await bucketDoctor();

      expect(bucketLines(res)[1]).toContain("missing expire-calls, remove-expired-delete-markers");
    });

    it("names AccessDenied and the permission each setting needs when the bucket refuses, and prints no message, policy or credential", async () => {
      s3.answers = { versioning: ACCESS_DENIED, lifecycle: ACCESS_DENIED };
      const res = await bucketDoctor();

      expect(bucketLines(res)).toEqual([
        "Phone link bucket versioning: could not be read (AccessDenied; storage refused s3:GetBucketVersioning on the bucket)",
        "Phone link bucket lifecycle rules: could not be read (AccessDenied; storage refused s3:GetLifecycleConfiguration on the bucket)",
      ]);
      expect(res.stdout).not.toContain("not-real");
      expect(res.stdout).not.toContain("pin-test-bucket");
    });

    it("names a missing bucket, without blaming the policy", async () => {
      const missing = { error: "NoSuchBucket", status: 404 } as const;
      s3.answers = { versioning: missing, lifecycle: missing };
      const res = await bucketDoctor();

      expect(bucketLines(res)).toEqual([
        "Phone link bucket versioning: could not be read (NoSuchBucket; the bucket does not exist)",
        "Phone link bucket lifecycle rules: could not be read (NoSuchBucket; the bucket does not exist)",
      ]);
    });

    it("says storage credentials are missing, invalid or expired, without blaming the policy", async () => {
      const res = await bucketDoctor({
        AWS_ACCESS_KEY_ID: "",
        AWS_SECRET_ACCESS_KEY: "",
        AWS_EC2_METADATA_DISABLED: "true",
        AWS_CONFIG_FILE: "/dev/null",
        AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
      });

      expect(bucketLines(res)).toEqual([
        "Phone link bucket versioning: could not be read (storage credentials are missing, invalid or expired)",
        "Phone link bucket lifecycle rules: could not be read (storage credentials are missing, invalid or expired)",
      ]);
    });

    // Regression: the read was unbounded, so an unreachable S3 held every doctor run (and the MCP tool) for ~12 s.
    it("reports an unreachable S3 within a few seconds, naming the class and not the policy", async () => {
      const endpoint = s3.endpoint;
      await s3.close();
      const started = Date.now();
      const res = await bucketDoctor({ AWS_ENDPOINT_URL: endpoint });
      s3 = await startFakeS3();

      expect(Date.now() - started).toBeLessThan(8_000);
      expect(bucketLines(res)).toHaveLength(2);
      for (const line of bucketLines(res)) {
        expect(line).toMatch(/\(could not reach the storage service\)/);
        expect(line).not.toContain("policy");
      }
    });

    it("gives up on an S3 that accepts the connection and never answers, within the bound", async () => {
      s3.answers = { versioning: HANG, lifecycle: HANG };
      const res = await bucketDoctor();

      // Both reads share one 3 s deadline, so both were waiting on S3 at once; one after the other,
      // each with its own deadline, they would take about 6 s. Judged by what S3 saw rather than by
      // the run's wall time, which also counts the CLI's start-up and grows with the machine's load.
      expect(s3.peakHanging).toBe(2);
      expect(s3.requests).toHaveLength(2);
      expect(bucketLines(res)).toEqual([
        "Phone link bucket versioning: could not be read (could not reach the storage service)",
        "Phone link bucket lifecycle rules: could not be read (could not reach the storage service)",
      ]);
    }, 12_000);

    it("adds nothing when no bucket or region is configured", async () => {
      const res = await bucketDoctor({ VOX_MAILBOX_BUCKET: "" });

      expect(res.code).toBe(0);
      expect(bucketLines(res)).toEqual([]);
      expect(s3.requests).toEqual([]);
    });

    it("does not look at the bucket when remote links are off", async () => {
      snapshotAnswer = snapshotOf(bridgeState());
      const res = await doctor([], { VOX_MAILBOX_BUCKET: "pin-test-bucket", AWS_REGION: "us-east-1", AWS_ENDPOINT_URL: s3.endpoint });

      expect(res.code).toBe(0);
      expect(s3.requests).toEqual([]);
      expect(res.stdout).not.toContain("Phone link bucket");
    });
  });

  it("reports two requests in flight by delivery state, and the tool a permission is pending for", async () => {
    snapshotAnswer = snapshotOf(
      bridgeState({
        call: { phase: "connecting", media: "laptop", placement: null },
        agent: {
          requests: [
            { id: "r1", delivery: "delivered" },
            { id: "r2", delivery: "queued" },
          ],
          lastEnded: null,
        },
        permission: { id: "perm-1", toolName: "Bash", description: "rm -rf build" },
      }),
    );
    const res = await doctor();

    expect(res.stdout).toBe(
      `${header()}Call: connecting on the laptop\nSession: not bound\n` +
        "Requests in flight: 2 (1 queued, 1 delivered)\nPermission: pending for Bash\nRemote links: not configured\n",
    );
    // The permission's description can carry a command's text; the report names only the tool.
    expect(res.stdout).not.toContain("rm -rf build");
  });

  it("reports an unreachable session that has shown no activity, with its id unknown", async () => {
    snapshotAnswer = snapshotOf(
      bridgeState({
        session: {
          agent: "claude-code",
          label: "proj",
          cwd: null,
          id: null,
          bindingGeneration: 1,
          reachable: false,
          activitySeen: false,
        },
      }),
    );
    const res = await doctor();

    expect(res.stdout).toContain(
      "Session: proj (claude-code), id unknown, unreachable, no activity yet\n",
    );
  });

  it("polls as a cli launcher with a fresh surface id per run and no cursors", async () => {
    await doctor();
    await doctor();

    expect(snapshotQueries).toHaveLength(2);
    const [first, second] = snapshotQueries;
    expect(first?.get("host")).toBe("cli");
    expect(first?.get("role")).toBe("launcher");
    expect(first?.get("surfaceId")).toBeTruthy();
    expect(first?.get("surfaceId")).not.toBe(second?.get("surfaceId"));
    for (const cursor of ["run", "since", "seen"]) expect(first?.has(cursor)).toBe(false);
  });

  it("exits 1 with the not-running message, and no stack, when no bridge answers", async () => {
    const res = await doctor([], { VOX_PORT: String(await freePort()) });

    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toMatch(
      /^vox: Agent Vox is not running on port \d+; start it with \/agentvox:vox\n$/,
    );
    expect(res.stderr).not.toContain("Phone link signing:");
  });

  it("exits 1 when the bridge answers something that is not a snapshot", async () => {
    snapshotAnswer = { status: 200, body: { run: "run-test-1", rev: 12, answers: [] } };
    const res = await doctor();

    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("Agent Vox's answer was not a state snapshot");
    expect(res.stderr).not.toContain("    at ");
  });

  it("exits 1 for a bridge with no snapshot route, naming that it is older than this vox", async () => {
    snapshotAnswer = null;
    const res = await doctor();

    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe(
      `vox: Agent Vox on port ${String(port)} has no state snapshot route (HTTP 404); it is older than this vox, so restart it with this version\n`,
    );
  });

  it.each([["--help"], ["-h"]])(
    "%s prints doctor's own help and exits 0 without asking the bridge",
    async (flag) => {
      const res = await doctor([flag]);

      expect(res.code).toBe(0);
      expect(res.stdout).toContain("vox doctor");
      expect(res.stdout).toContain("Bash(vox doctor:*)");
      expect(snapshotQueries).toEqual([]);
    },
  );

  it("is a usage error, exit 2, for an unknown option or a stray argument, with the doctor usage", async () => {
    const option = await doctor(["--verbose"]);
    expect(option.code).toBe(2);
    expect(option.stderr).toContain("doctor: unknown option --verbose");
    expect(option.stderr).toContain("Usage:");

    const stray = await doctor(["now"]);
    expect(stray.code).toBe(2);
    expect(stray.stderr).toContain("doctor: unexpected argument: now");
    expect(snapshotQueries).toEqual([]);
  });
});

describe("vox node subcommands, reached through a PATH symlink", () => {
  it("vox start --help reaches the bridge CLI's own help", async () => {
    const res = await run(["start", "--help"], {
      command: installFixture({ built: true }),
      env: NODE_SUBCOMMAND_ENV,
    });

    expect(res.code).toBe(0);
    expect(res.stdout).toContain(`Agent Vox ${readPackageVersion()}`);
    expect(res.stdout).toContain("vox start [options]");
    expect(res.stdout).toContain("--session <name|id|pid>");
  });

  // Bug: help never said the bridge needs a running Claude Code session, or how to start one.
  it("vox start --help says the bridge binds to a running Claude Code session and names /agentvox:vox", async () => {
    const res = await run(["start", "--help"], {
      command: installFixture({ built: true }),
      env: NODE_SUBCOMMAND_ENV,
    });

    expect(res.stdout).toMatch(/running interactive Claude Code session/);
    expect(res.stdout).toContain("/agentvox:vox");
    expect(res.stdout).not.toContain("(used by /voice)");
  });

  it("vox start --help says the plugin's hooks report only to the default port", async () => {
    const res = await run(["start", "--help"], {
      command: installFixture({ built: true }),
      env: NODE_SUBCOMMAND_ENV,
    });

    expect(res.stdout).toMatch(/--port <n>\s+HTTP port \(default 7331\)/);
    expect(res.stdout).toContain("the plugin's hooks report only to 7331");
  });

  // Bug (W2-8): `vox probe --help` printed the start help, and nothing said probe types a real
  // message into the session it finds.
  it.each([["--help"], ["-h"]])(
    "vox probe %s prints probe's own help: what it posts, where, and its exit codes",
    async (flag) => {
      const res = await run(["probe", flag], {
        command: installFixture({ built: true }),
        env: NODE_SUBCOMMAND_ENV,
      });

      expect(res.code).toBe(0);
      expect(res.stderr).toBe("");
      expect(res.stdout).toContain("vox probe [session options] <text>");
      expect(res.stdout).toContain("inbox socket");
      expect(res.stdout).toMatch(/arrives as a real message typed into the session/);
      expect(res.stdout).toMatch(/needs that session to be running/);
      expect(res.stdout).toContain("--session <name|id|pid>");
      expect(res.stdout).toContain("posted; no reply bytes");
      expect(res.stdout).toMatch(
        /Exit status: 0 when the message was written to the socket; 1 when/,
      );
      expect(res.stdout).not.toContain("vox start [options]");
      expect(res.stdout).not.toContain("--port <n>");
    },
  );

  it("vox --version prints the package.json version", async () => {
    const res = await run(["--version"], {
      command: installFixture({ built: true }),
      env: NODE_SUBCOMMAND_ENV,
    });

    expect(res).toEqual({ code: 0, stdout: `${readPackageVersion()}\n`, stderr: "" });
  });

  it("vox start --help describes --user as naming the user in the page address, with no default", async () => {
    const res = await run(["start", "--help"], {
      command: installFixture({ built: true }),
      env: NODE_SUBCOMMAND_ENV,
    });

    expect(res.stdout).toMatch(
      /--user <name>\s+name the voice agent calls you, added to the page address/,
    );
    expect(res.stdout).toContain("?user=<name>");
    expect(res.stdout).not.toContain(FORMER_BUILT_IN_USER_NAME);
  });

  it("vox start passes its arguments to the bridge CLI, which rejects a stray one with the vox prefix", async () => {
    const res = await run(["start", "bogus"], {
      command: installFixture({ built: true }),
      env: NODE_SUBCOMMAND_ENV,
    });

    expect(res.code).toBe(1);
    expect(res.stderr).toBe("vox: unexpected argument: bogus\n");
  });

  it("vox mcp serves the vox MCP server over stdio", async () => {
    const client = new Client({ name: "uat-host", version: "0.0.0" }, { capabilities: {} });
    await client.connect(
      new StdioClientTransport({
        command: installFixture({ built: true }),
        args: ["mcp"],
        cwd: SCRATCH_CWD,
        env: { ...NODE_SUBCOMMAND_ENV, VOX_PORT: "1" },
        stderr: "pipe",
      }),
    );
    try {
      expect(client.getServerVersion()).toEqual({ name: "vox", version: readPackageVersion() });
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(["say", "listen", "doctor", "ring", "ready"]);
    } finally {
      await client.close();
    }
  });

  // Bug: `vox mcp --help` ignored the flag and silently started the stdio server.
  it("vox mcp --help prints how to register and allow the say tool, without starting the server", async () => {
    const res = await run(["mcp", "--help"], {
      command: installFixture({ built: false }),
      env: { PATH: NODE_PATH },
    });

    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toContain("claude mcp add -s user vox -- vox mcp");
    expect(res.stdout).toContain("mcp__vox__say");
  });

  // Bug: help showed `claude mcp add -s user -e VOX_PORT=<port> vox -- vox mcp`, which fails
  // because `-e` takes every following word as a variable, so the server name has to come first.
  it("vox mcp --help names the server before -e when registering another port", async () => {
    const res = await run(["mcp", "--help"], {
      command: installFixture({ built: false }),
      env: { PATH: NODE_PATH },
    });

    expect(res.stdout).toContain("claude mcp add -s user vox -e VOX_PORT=<port> -- vox mcp");
    expect(res.stdout).not.toMatch(/-e VOX_PORT=\S+ vox --/);
  });

  it.each([
    ["start", "dist/cli.js"],
    ["mcp", "dist/mcp/voice-tools.js"],
  ])("vox %s explains a missing build instead of failing obscurely", async (subcommand, entry) => {
    const res = await run([subcommand], {
      command: installFixture({ built: false }),
      env: { PATH: NODE_PATH },
    });

    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain(
      `/lib/agentvox/${entry} is missing; build the package first (pnpm build)`,
    );
  });
});

/**
 * `vox start` as a user runs it: the bridge comes up on a free loopback port and prints the
 * companion page address it would open. `--user` / `VOX_USER_NAME` only add `?user=` to that
 * address. The bridge is bound to a socket path that does not exist (nothing is posted to it) and
 * is stopped once the address is printed.
 *
 * @see https://url.spec.whatwg.org/#urlencoded-serializing
 */
describe("vox start with unusable session listing", () => {
  /** Keeps these startup checks from reaching listen, even if the CLI accepts an invalid port. */
  function startWithoutSession(args: readonly string[]): Promise<RunResult> {
    const bin = mkdtempSync(join(tmpdir(), "vox-claude-"));
    writeFileSync(join(bin, "claude"), "#!/bin/sh\nprintf 'private non-json text'\n", { mode: 0o755 });
    return run(["start", ...args, "--session", "session-x", "--no-open"], {
      command: installFixture({ built: true }),
      env: { ...NODE_SUBCOMMAND_ENV, PATH: `${bin}:${NODE_PATH}` },
    });
  }

  it.each(["7331abc", "80.5", "1e4", "70000", "65536"])(
    "rejects invalid --port %s before starting the bridge",
    async (value) => {
      const res = await startWithoutSession(["--port", value]);

      expect(res.code).toBe(1);
      expect(res.stdout).toBe("");
      expect(res.stderr).toBe(`vox: invalid --port: ${value}\n`);
    },
  );

  it("accepts the highest port, including leading zeros", async () => {
    const res = await startWithoutSession(["--port", "065535"]);

    expect(res.stderr).toBe("vox: Could not list Claude Code sessions here. Session listing may be turned off in this environment.\n");
  });

  it("prints a plain unavailable message without the subprocess output or a stack", async () => {
    const res = await startWithoutSession([]);
    expect(res.code).not.toBe(0);
    expect(res.stderr).toBe("vox: Could not list Claude Code sessions here. Session listing may be turned off in this environment.\n");
  });
});

describe("vox start, naming the user in the page address", () => {
  /** Runs `vox start` with `args` until it prints the companion page line; resolves to that address. */
  async function pageAddress(args: readonly string[], env: Record<string, string> = {}): Promise<string> {
    return (await startUntilPage(args, env)).address;
  }

  /**
   * Runs `vox start` with `args` through the remote-link status line, then stops it; resolves
   * to the page address and the startup output. `VOX_USER_NAME` defaults to empty so a
   * developer's own `.env` cannot leak in.
   */
  async function startUntilPage(
    args: readonly string[],
    env: Record<string, string | undefined> = {},
  ): Promise<{ address: string; stdout: string; stderr: string }> {
    const bridgePort = await freePort();
    // VOX_USER_NAME is set empty unless the case sets it; a case gives undefined to leave it unset.
    const childEnv: Record<string, string> = { ...NODE_SUBCOMMAND_ENV, VOX_USER_NAME: "" };
    for (const [name, value] of Object.entries(env)) {
      if (value === undefined) Reflect.deleteProperty(childEnv, name);
      else childEnv[name] = value;
    }
    const child = own(spawn(
      installFixture({ built: true }),
      [
        "start",
        "--port",
        String(bridgePort),
        "--no-open",
        "--socket",
        join(mkdtempSync(join(tmpdir(), "agentvox-sock-")), "absent.sock"),
        "--cwd",
        mkdtempSync(join(tmpdir(), "agentvox-cwd-")),
        ...args,
      ],
      { cwd: SCRATCH_CWD, env: childEnv },
    ));
    try {
      return await new Promise<{ address: string; stdout: string; stderr: string }>((resolve, reject) => {
        let stdout = "";
        let stderr = "";
        const ready = (): void => {
          const line = /companion page: (\S+)/.exec(stdout);
          if (line?.[1] !== undefined && /remote links: .*\n/.test(stdout + stderr)) {
            resolve({ address: line[1], stdout, stderr });
          }
        };
        child.stdout.on("data", (c: Buffer) => {
          stdout += c.toString("utf8");
          ready();
        });
        child.stderr.on("data", (c: Buffer) => {
          stderr += c.toString("utf8");
          ready();
        });
        child.on("close", (code) => {
          reject(
            new Error(`vox start exited (${String(code)}) before printing the page: ${stderr}`),
          );
        });
      });
    } finally {
      child.kill("SIGTERM");
    }
  }

  it.each(["", "https://fake-account.r2.cloudflarestorage.com"])("reports enabled storage without printing the endpoint or profile (%s)", async (endpoint) => {
    const { stdout, stderr } = await startUntilPage([], {
      VOX_MAILBOX_BUCKET: "fake-bucket",
      AWS_REGION: endpoint === "" ? "us-east-1" : "auto",
      VOX_MAILBOX_ENDPOINT: endpoint,
      VOX_MAILBOX_PROFILE: "fake-private-profile",
    });
    expect(stdout).toContain("remote links: enabled");
    expect(stdout + stderr).not.toContain("fake-account");
    expect(stdout + stderr).not.toContain("fake-private-profile");
  });

  it("keeps the local page available while refusing an invalid mailbox endpoint", async () => {
    const { address, stdout, stderr } = await startUntilPage([], {
      VOX_MAILBOX_BUCKET: "fake-bucket",
      AWS_REGION: "auto",
      VOX_MAILBOX_ENDPOINT: "http://fake-user:fake-secret@fake-storage.example",
    });
    expect(new URL(address).hostname).toBe("127.0.0.1");
    expect(stdout + stderr).toContain(
      "remote links: off. VOX_MAILBOX_ENDPOINT must be an HTTPS origin with no path, query, fragment or user information.",
    );
    expect(stdout + stderr).not.toContain("fake-secret");
    expect(stdout + stderr).not.toContain("remote links: enabled");
  });

  it("reports a writable settings target and validates the mailbox endpoint it supplies", async () => {
    const home = privateHome();
    mkdirSync(join(home, ".agentvox"), { mode: 0o700 });
    const target = join(home, "linked-settings");
    writeFileSync(target, "VOX_MAILBOX_ENDPOINT=http://file-endpoint.example\nVOX_MAILBOX_PROFILE=file-profile\n");
    chmodSync(target, 0o666);
    symlinkSync(target, join(home, ".agentvox", ".env"));
    const { stdout, stderr } = await startUntilPage([], { HOME: home, VOX_MAILBOX_BUCKET: "fake-bucket", AWS_REGION: "us-east-1" });
    expect(stdout + stderr).toContain("other users may still be able to read it because permissions could not be narrowed");
    expect(stdout + stderr).toContain("remote links: off. VOX_MAILBOX_ENDPOINT must be an HTTPS origin");
    expect(stdout + stderr).not.toContain("file-endpoint.example");
    expect(stdout + stderr).not.toContain("file-profile");
  });

  it("prints the page with ?user=Ada for --user Ada", async () => {
    const address = new URL(await pageAddress(["--user", "Ada"]));

    expect(address.hostname).toBe("127.0.0.1");
    expect(address.pathname).toBe("/");
    expect(address.search).toBe("?user=Ada");
  });

  it("encodes a name with spaces and reserved characters", async () => {
    const address = new URL(await pageAddress(["--user", "Grace Hopper & co"]));

    expect(address.search).toBe("?user=Grace+Hopper+%26+co");
    expect(address.searchParams.get("user")).toBe("Grace Hopper & co");
  });

  it("takes the name from VOX_USER_NAME when no --user is given", async () => {
    const address = new URL(await pageAddress([], { VOX_USER_NAME: "Ada" }));

    expect(address.searchParams.get("user")).toBe("Ada");
  });

  it("prefers --user over VOX_USER_NAME", async () => {
    const address = new URL(await pageAddress(["--user", "Grace"], { VOX_USER_NAME: "Ada" }));

    expect(address.searchParams.get("user")).toBe("Grace");
  });

  it("adds no user parameter, and names nobody, without --user or VOX_USER_NAME", async () => {
    const address = new URL(await pageAddress([]));

    expect(address.search).toBe("");
    expect(address.searchParams.has("user")).toBe(false);
  });

  /** The rule every "not used" warning ends with, written from the call contract's wording. */
  const NAME_RULE =
    'a name is 1 to 40 characters, without control characters, bidirectional controls, zero-width spaces, brackets, double quotes, backticks, backslashes or a vertical bar. The voice agent says "the user".';

  it("starts without a --user the page could not use, and warns why", async () => {
    const { address, stderr } = await startUntilPage(["--user", "x".repeat(41)]);

    expect(new URL(address).searchParams.has("user")).toBe(false);
    expect(stderr).toContain(`vox: --user not used: is longer than 40 characters; ${NAME_RULE}\n`);
  });

  it("starts without a configured VOX_USER_NAME holding quotes, and warns what was found", async () => {
    // Regression: a VOX_USER_NAME the display-text rule refuses stopped the bridge, so Call and
    // /agentvox:vox, which start it with the session's environment, could not start a call at all.
    const { address, stderr } = await startUntilPage([], { VOX_USER_NAME: 'Robert "Bob" Smith' });

    expect(new URL(address).searchParams.has("user")).toBe(false);
    expect(stderr).toContain(`vox: VOX_USER_NAME not used: contains a double quote ("); ${NAME_RULE}\n`);
  });

  it("names the settings file in the warning for a refused VOX_USER_NAME it holds, as doctor does", async () => {
    // The warning once said only "VOX_USER_NAME", so the server log did not say which setting to fix.
    const home = mkdtempSync(join(tmpdir(), "agentvox-home-"));
    mkdirSync(join(home, ".agentvox"));
    writeFileSync(join(home, ".agentvox", ".env"), 'VOX_USER_NAME="Ada [dev]"\n', { mode: 0o600 });
    const { address, stderr } = await startUntilPage([], { HOME: home, VOX_USER_NAME: undefined });

    expect(new URL(address).searchParams.has("user")).toBe(false);
    expect(stderr).toContain(`vox: VOX_USER_NAME in ~/.agentvox/.env not used: contains a square bracket ([); ${NAME_RULE}\n`);
  });

  it.each([false, true])("starts through the session script with an unusable page name (ring only: %s)", async (ringOnly) => {
    // Regression: Call and /agentvox:vox run start-bridge.sh, which runs `vox start --no-open` with
    // the session's environment; a refused VOX_USER_NAME made the bridge exit, so Call failed with
    // only "did not start; see the log". The bridge runs on a free test port with a throwaway HOME.
    const bridgePort = await freePort();
    // A short prefix: the bridge's socket under this HOME must fit the platform's path limit.
    const work = mkdtempSync(join(tmpdir(), "vox-cp-"));
    const home = join(work, "home");
    mkdirSync(home);
    const pidFile = join(work, "vox.pid");
    // start-bridge.sh leaves the bridge running in the background; the worker stops it by this pid.
    ownPidFile(pidFile);
    // Stands in for `vox` on the session's PATH: the real installed script, binding to an absent
    // inbox socket instead of resolving a live Claude Code session, and recording its pid.
    const voxBin = join(work, "vox");
    writeFileSync(
      voxBin,
      [
        "#!/bin/bash",
        `echo $$ > ${JSON.stringify(pidFile)}`,
        "args=()",
        'unset VOX_SESSION_HANDOFF',
        'while [ $# -gt 0 ]; do',
        `  if [ "$1" = --session ]; then args+=(--session-id "$2"); shift 2`,
        '  else args+=("$1"); shift; fi',
        "done",
        `args+=(--socket ${JSON.stringify(join(work, "absent.sock"))})`,
        `exec ${JSON.stringify(installFixture({ built: true }))} "\${args[@]}"`,
        "",
      ].join("\n"),
    );
    chmodSync(voxBin, 0o755);
    // The bridge looks its session up with `claude agents --json` once its socket is absent; a fake
    // that lists no sessions answers, so the real claude is never run.
    const fakeBin = join(work, "bin");
    mkdirSync(fakeBin);
    writeFileSync(join(fakeBin, "claude"), "#!/bin/sh\necho '[]'\n", { mode: 0o755 });
    const script = fileURLToPath(new URL("../../../../agent-plugins/agentvox/scripts/start-bridge.sh", import.meta.url));
    try {
      const env = {
        ...NODE_SUBCOMMAND_ENV, HOME: home, PATH: `${fakeBin}:${NODE_PATH}`,
        VOX_PORT: String(bridgePort), VOX_BIN: voxBin, VOX_USER_NAME: 'Robert "Bob" Smith',
        OPENAI_API_KEY: "test-key-not-real", OPENAI_PROJECT_ID: "test-project", CLAUDE_CODE_SESSION_ID: "session-1",
      };
      const res = await run([script, "session-1", work, ...(ringOnly ? ["--for-ring"] : [])], {
        command: "bash",
        env,
      });

      expect(res.stderr).toBe("");
      expect(res.stdout).toContain("vox: Agent Vox started");
      expect(res.code).toBe(0);
      if (ringOnly) {
        const local = socketFetch(bridgePort, home);
        const base = `http://127.0.0.1:${String(bridgePort)}`;
        const snapshot = () => local(`${base}/api/surface/snapshot?host=cli&role=launcher&surfaceId=test`);
        expect(await (await snapshot()).json()).toMatchObject({ state: { session: null } });
        const ring = await run(["ring"], { command: installFixture({ built: true }), env });
        expect(ring).toMatchObject({ code: 0 });
        expect(await (await snapshot()).json()).toMatchObject({ state: { session: { id: "session-1" }, call: { placement: { status: "waiting" } } } });
      }
      expect(readFileSync(join(home, ".agentvox", "server.log"), "utf8")).toContain(
        `vox: VOX_USER_NAME not used: contains a double quote ("); ${NAME_RULE}\n`,
      );
    } finally {
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      if (Number.isInteger(pid) && pid > 0) process.kill(pid, "SIGTERM");
    }
  }, 30_000);

  it("keeps a name spelled with a zero-width non-joiner, without a warning", async () => {
    const { address, stderr } = await startUntilPage([], { VOX_USER_NAME: "علی\u200cرضا" });

    expect(new URL(address).searchParams.get("user")).toBe("علی\u200cرضا");
    expect(stderr).not.toContain("not used");
  });
});

/**
 * The private socket's start-up refusals, through the real `vox start`: a run directory that is
 * not private, a symlinked one, a home whose socket path is too long, and a bridge already on the
 * port. Each exits 1 with the design's message and leaves nothing listening; each case has its own
 * throwaway home and a free port, never the real user's socket or 7331.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-09-local-trust.md ("Failure modes")
 */
/** A directory whose `claude` lists no sessions, so a start-up session lookup never reaches the real CLI. */
const NO_SESSIONS_BIN = mkdtempSync(join(tmpdir(), "agentvox-no-sessions-"));
writeFileSync(join(NO_SESSIONS_BIN, "claude"), "#!/bin/sh\necho '[]'\n", { mode: 0o755 });

describe("vox start refusing an unsafe private socket", () => {
  /** Runs `vox start` under `home` on `bridgePort` until it prints the page (started) or exits (refused). */
  function start(home: string, bridgePort: number, eventsDir = EVENTS_DIR): Promise<{ started: boolean; code: number | null; stderr: string; pid: number | undefined; stop: () => Promise<void> }> {
    const child = own(spawn(
      installFixture({ built: true }),
      [
        "start",
        "--port",
        String(bridgePort),
        "--no-open",
        "--socket",
        join(mkdtempSync(join(tmpdir(), "agentvox-sock-")), "absent.sock"),
        "--session-id",
        "uat-session",
        "--cwd",
        mkdtempSync(join(tmpdir(), "agentvox-cwd-")),
      ],
      { cwd: SCRATCH_CWD, env: { ...NODE_SUBCOMMAND_ENV, PATH: `${NO_SESSIONS_BIN}:${NODE_PATH}`, HOME: home, VOX_USER_NAME: "", VOX_EVENTS_DIR: eventsDir } },
    ));
    const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
    const stop = async (): Promise<void> => {
      if (child.exitCode === null) child.kill("SIGTERM");
      await exited;
    };
    return new Promise((resolve) => {
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c: Buffer) => {
        stdout += c.toString("utf8");
        if (stdout.includes("companion page: ")) resolve({ started: true, code: null, stderr, pid: child.pid, stop });
      });
      child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
      void exited.then((code) => {
        resolve({ started: false, code, stderr, pid: child.pid, stop });
      });
    });
  }

  /**
   * Starts a bridge expected to come up, on a port nothing else holds. `freePort` only finds a
   * port that was free a moment ago, and another test's process can bind it before this bridge
   * does; that start then fails with the bridge's own refusal for a taken port, which says nothing
   * about the behavior under test, so it is retried on a fresh port. Another test's bridge on that
   * port answers as an older Agent Vox would, so that refusal counts as a taken port too. Any other
   * failure is returned.
   */
  async function startOnFreePort(home: string, eventsDir = EVENTS_DIR): Promise<Awaited<ReturnType<typeof start>> & { port: number }> {
    for (let attempt = 1; ; attempt += 1) {
      const port = await freePort();
      const result = await start(home, port, eventsDir);
      const taken = !result.started && result.code === 1 && [
        `Port ${String(port)} is already in use.`,
        `Port ${String(port)} is held by what appears to be an older Agent Vox;`,
      ].some((refusal) => result.stderr.includes(refusal));
      if (!taken || attempt === 3) return { ...result, port };
    }
  }

  /** Creates `dir` with exactly `mode`, by clearing the umask for the one call. */
  function mkdirWithMode(dir: string, mode: number): void {
    const previous = process.umask(0);
    try {
      mkdirSync(dir, { mode });
    } finally {
      process.umask(previous);
    }
  }

  it("identifies an older Agent Vox holding the port without a private socket", async () => {
    const home = privateHome();
    const result = await start(home, port);
    try {
      expect(result.started).toBe(false);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("an older Agent Vox");
    } finally {
      await result.stop();
    }
  });

  /** Whether anything accepts a TCP connection on `bridgePort`. */
  function listening(bridgePort: number): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = connect(bridgePort, "127.0.0.1");
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => {
        resolve(false);
      });
    });
  }

  const RUN_DIR_REFUSAL =
    "Agent Vox won't start: ~/.agentvox/run must belong to you and be private (chmod 700 ~/.agentvox/run).";

  it("refuses a writable state directory without changing it", async () => {
    const home = privateHome();
    const state = join(home, ".agentvox");
    mkdirWithMode(state, 0o777);
    const settings = join(state, ".env");
    writeFileSync(settings, "VOX_USER_NAME=Ada\n");
    chmodSync(settings, 0o644);
    const result = await start(home, await freePort());
    try {
      expect(result.started).toBe(false);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("Agent Vox won't start: ~/.agentvox must belong to you and be private (chmod 700 ~/.agentvox).");
      expect(statSync(state).mode & 0o777).toBe(0o777);
      expect(statSync(settings).mode & 0o777).toBe(0o644);
      expect(existsSync(join(state, "events"))).toBe(false);
    } finally {
      await result.stop();
    }
  });

  it("preserves state mode when events points to the state directory", async () => {
    const home = privateHome();
    const state = join(home, ".agentvox");
    mkdirWithMode(state, 0o755);
    symlinkSync(state, join(state, "events"));
    const result = await startOnFreePort(home, "");
    try {
      expect(result.started, result.stderr).toBe(true);
      expect(statSync(state).mode & 0o777).toBe(0o755);
    } finally {
      await result.stop();
    }
  });

  it("leaves a non-writable existing state directory's mode unchanged", async () => {
    const home = privateHome();
    const state = join(home, ".agentvox");
    mkdirWithMode(state, 0o755);
    const result = await startOnFreePort(home);
    try {
      expect(result.started, result.stderr).toBe(true);
      expect(statSync(state).mode & 0o777).toBe(0o755);
    } finally {
      await result.stop();
    }
  });

  it("exits 1 for a run directory others can read, saying how to fix it, and listens on nothing", async () => {
    const home = privateHome();
    mkdirWithMode(join(home, ".agentvox"), 0o700);
    mkdirWithMode(join(home, ".agentvox", "run"), 0o755);
    const bridgePort = await freePort();
    const res = await start(home, bridgePort);
    expect(res.started).toBe(false);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(RUN_DIR_REFUSAL);
    expect(await listening(bridgePort)).toBe(false);
  });

  it("exits 1 for a run directory that is a symlink", async () => {
    const home = privateHome();
    mkdirWithMode(join(home, ".agentvox"), 0o700);
    mkdirWithMode(join(home, "elsewhere"), 0o700);
    symlinkSync(join(home, "elsewhere"), join(home, ".agentvox", "run"));
    const res = await start(home, await freePort());
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(RUN_DIR_REFUSAL);
  });

  it("exits 1 when the socket path in the home folder is too long for this system", async () => {
    const home = join(privateHome(), "h".repeat(120));
    mkdirSync(home);
    const res = await start(home, await freePort());
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("Agent Vox won't start: the socket path in your home folder is too long for this system.");
  });

  it("exits 1 saying Agent Vox is already running when a bridge holds the port's socket, and leaves it serving", async () => {
    const home = privateHome();
    const first = await startOnFreePort(home);
    const bridgePort = first.port;
    try {
      expect(first.started, first.stderr).toBe(true);
      const second = await start(home, bridgePort);
      expect(second.started).toBe(false);
      expect(second.code).toBe(1);
      expect(second.stderr).toContain("Agent Vox is already running.");
      expect(await listening(bridgePort)).toBe(true);
    } finally {
      await first.stop();
    }
  });

  // Regression (B2): on macOS a live bridge whose listen queue is full refuses connections exactly
  // as a dead one does, so a second start on its port took the socket for stale and unlinked it
  // before the port could stop it. A stopped process (SIGSTOP) is a bridge that cannot accept.
  it("leaves a stalled bridge its socket when a second start finds its listen queue full", async () => {
    const home = privateHome();
    const bridgePort = await freePort();
    const path = join(home, ".agentvox", "run", `${String(bridgePort)}.sock`);
    const first = await start(home, bridgePort);
    const held: Socket[] = [];
    try {
      expect(first.started).toBe(true);
      if (first.pid === undefined) throw new Error("no pid");
      process.kill(first.pid, "SIGSTOP");
      // Hold connections open until one is refused: the queue is then full.
      let refused = false;
      for (let i = 0; i < 2_000 && !refused; i += 1) {
        refused = await new Promise<boolean>((resolve) => {
          const c = connect(path);
          held.push(c);
          c.once("connect", () => { resolve(false); });
          c.once("error", () => { resolve(true); });
        });
      }
      expect(refused).toBe(true);

      const second = await start(home, bridgePort);

      expect(second.started).toBe(false);
      expect(second.code).toBe(1);
      expect(lstatSync(path).isSocket()).toBe(true);
    } finally {
      for (const c of held) c.destroy();
      if (first.pid !== undefined) process.kill(first.pid, "SIGCONT");
      await first.stop();
    }
  }, 30_000);

  // Regression (B1): a start that could not connect to a live bridge's socket deleted it.
  it("exits 1, leaving the file alone, when it cannot check the port's socket", async () => {
    const home = privateHome();
    const bridgePort = await freePort();
    const path = join(home, ".agentvox", "run", `${String(bridgePort)}.sock`);
    mkdirWithMode(join(home, ".agentvox"), 0o700);
    mkdirWithMode(join(home, ".agentvox", "run"), 0o700);
    // A listening socket whose mode-000 file this process may not connect to (EACCES).
    const holder = createServer();
    const previous = process.umask(0o777);
    try {
      await new Promise<void>((resolve) => holder.listen(path, resolve));
    } finally {
      process.umask(previous);
    }
    try {
      const res = await start(home, bridgePort);
      expect(res.started).toBe(false);
      expect(res.code).toBe(1);
      expect(res.stderr).toContain(
        `Agent Vox won't start: it can't tell whether a running Agent Vox owns ~/.agentvox/run/${String(bridgePort)}.sock (EACCES), so it left the file alone.`,
      );
      expect(lstatSync(path).isSocket()).toBe(true);
      expect(await listening(bridgePort)).toBe(false);
    } finally {
      await new Promise<void>((resolve) => holder.close(() => { resolve(); }));
    }
  });

  it("starts with no refusal on a fresh home, binding its socket under that home", async () => {
    const home = privateHome();
    const res = await startOnFreePort(home);
    const bridgePort = res.port;
    try {
      expect(res.started, res.stderr).toBe(true);
      expect(res.stderr).not.toContain("won't start");
      expect(lstatSync(join(home, ".agentvox", "run", `${String(bridgePort)}.sock`)).isSocket()).toBe(true);
    } finally {
      await res.stop();
    }
    // A clean stop removes the socket.
    expect(existsSync(join(home, ".agentvox", "run", `${String(bridgePort)}.sock`))).toBe(false);
  });
});

/**
 * `vox start` records its events: the terminal shows each as a human line that starts with the
 * full UTC instant, the level, the source and the kind, and the events directory gets the same
 * event as one JSON line in the UTC day's file, under the bridge's run id.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-observability-design.md (§3.2, the event log)
 * @see https://jsonlines.org/
 */
describe("vox start records its events", () => {
  it("prints bridge.started first and writes it, with its run id, to the day's events file", async () => {
    const eventsDir = mkdtempSync(join(tmpdir(), "agentvox-start-events-"));
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const address = probe.address();
    await new Promise<void>((resolve) =>
      probe.close(() => {
        resolve();
      }),
    );
    if (address === null || typeof address === "string") throw new Error("no port");
    const child = own(spawn(
      installFixture({ built: true }),
      [
        "start",
        "--port",
        String(address.port),
        "--no-open",
        "--socket",
        join(mkdtempSync(join(tmpdir(), "agentvox-sock-")), "absent.sock"),
        "--cwd",
        mkdtempSync(join(tmpdir(), "agentvox-cwd-")),
      ],
      {
        cwd: SCRATCH_CWD,
        env: { ...NODE_SUBCOMMAND_ENV, VOX_USER_NAME: "", VOX_EVENTS_DIR: eventsDir },
      },
    ));
    let stdout = "";
    const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
    await new Promise<void>((resolve, reject) => {
      child.stdout.on("data", (c: Buffer) => {
        stdout += c.toString("utf8");
        if (stdout.includes("companion page: ")) resolve();
      });
      void exited.then((code) => {
        reject(new Error(`vox start exited (${String(code)}) early:\n${stdout}`));
      });
    });
    child.kill("SIGTERM");
    expect(await exited).toBe(0);

    const [first] = stdout.split("\n");
    expect(first).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z info {2}cli bridge\.started /,
    );
    const day = /^(\d{4}-\d{2}-\d{2})T/.exec(first ?? "")?.[1] ?? "";
    const events = readFileSync(join(eventsDir, `bridge-${day}.jsonl`), "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const started = events.find((e) => e["kind"] === "bridge.started");
    expect(started).toMatchObject({
      v: 1,
      level: "info",
      src: "cli",
      data: { port: address.port, version: readPackageVersion() },
    });
    expect(started?.["run"]).toMatch(/^r_[0-9a-f]{6}$/);
    // Every event of the run carries the same run id, through to the shutdown.
    expect(new Set(events.map((e) => e["run"]))).toEqual(new Set([started?.["run"]]));
    expect(events.at(-1)?.["kind"]).toBe("bridge.stopped");
  });
});

/**
 * The bridge CLI's log lines are appended to one file across restarts and days, so each must
 * carry its full date, not only the time of day. `vox probe` writes the same log lines as a
 * running bridge, and finishes on its own, so it is the quickest way to read them.
 *
 * @see https://www.rfc-editor.org/rfc/rfc3339 (the ISO 8601 profile `Date.toISOString` emits)
 */
describe("vox log lines", () => {
  it("start with the full UTC instant, so a line in an appended log file dates itself", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentvox-probe-"));
    const socketPath = join(dir, "4242.sock");
    const inbox = createServer((socket) => {
      socket.on("error", () => undefined);
      socket.on("data", () => {
        socket.end();
      });
    });
    await new Promise<void>((resolve) => inbox.listen(socketPath, resolve));
    try {
      const res = await run(
        ["probe", "--socket", socketPath, "--session-id", "s-42", "--cwd", dir, "hello"],
        { command: installFixture({ built: true }), env: NODE_SUBCOMMAND_ENV },
      );

      expect(res.code).toBe(0);
      const lines = res.stdout.trimEnd().split("\n");
      expect(lines).toHaveLength(2);
      for (const line of lines)
        expect(line).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z info {2}/);
      expect(lines[0]).toContain(`posting to ${dir.split("/").at(-1) ?? ""} via ${socketPath}`);
      expect(lines[1]).toMatch(/ posted; no reply bytes$/);
    } finally {
      await new Promise<void>((resolve) =>
        inbox.close(() => {
          resolve();
        }),
      );
    }
  });
});

/**
 * `vox stop`: asks the bridge to exit through its stop route, then waits for process exit.
 * One case runs a real bridge child on a port the OS reported free; the others use a stand-in
 * route to produce the bridge's refusals and an older bridge's missing route. Every command sets
 * VOX_PORT to a test port; nothing here can reach a bridge on 7331.
 *
 * Messages and exit codes follow the stop contract: a confirmed stop exits 0; an unreachable
 * private bridge, a refusal and a lingering listener exit 1; a usage error exits 2.
 */
describe("vox stop", () => {
  const stop = (args: readonly string[], stopPort: number, extraEnv: Record<string, string> = {}): Promise<RunResult> =>
    run(["stop", ...args], {
      command: installFixture({ built: true }),
      env: { ...NODE_SUBCOMMAND_ENV, VOX_PORT: String(stopPort), ...extraEnv },
    });

  it("refuses to stop while the phone can rejoin and records revocation with --hang-up", async () => {
    const fake = fakeStore();
    let shutdown: Promise<void> | undefined;
    const h = await startBridge(0, {
      mailbox: { store: fake.store, timings: FAST_MAILBOX_TIMINGS },
      exit: () => { shutdown ??= h.server.close(); },
    });
    try {
      const socket = h.server.socketPath;
      if (socket === null) throw new Error("fixture bridge has no socket");
      const home = dirname(dirname(dirname(socket)));
      const res = await socketFetch(h.port, home)(`http://127.0.0.1:${String(h.port)}/api/surface/commands`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ surface: { host: "cli", role: "launcher", id: "invitation" },
          command: { type: "command", id: "mint", name: "remoteLink.mint", args: {} } }),
      });
      const { result: { link } } = await res.json() as { result: { link: string } };
      const phone = await openOnPhone(fake, link, false, true, true);
      await phone.exchange("v=0 phone", "stop-phone");
      await vi.waitFor(() => { expect(h.server.stateStore.state.call.phase).toBe("live"); });
      h.dropCall("connection_lost");

      expect(await stop([], h.port, { HOME: home })).toEqual({
        code: 1, stdout: "",
        stderr: "vox: a call is waiting for the phone to reconnect, so Agent Vox was not stopped. If the person on the call agrees to end it, run vox stop --hang-up.\n",
      });
      expect(h.server.stateStore.state.call.phase).toBe("awaiting-rejoin");
      // The fixture shares the test process. Exercise the stop request behind --hang-up without
      // asking the CLI to wait for this test process to exit.
      expect((await postSocketJson(socket, BRIDGE_STOP_PATH, { hangUp: true })).body).toMatchObject({ ok: true });
      await shutdown;
      const call = phone.call();
      const disposition = fake.objects.get(`calls/${phone.link.id}/rejoin-answer`);
      if (call === null || disposition === undefined) throw new Error("no ending for the retained call");
      expect(await openRejoinResponse(call.callKey, phone.link.id, disposition)).toEqual({
        attempt: 0, outcome: { refused: "revoked" },
      });
    } finally {
      await (shutdown ?? h.server.close());
    }
  }, 15_000);

  /** A stand-in bridge whose stop route answers `answer` and records the requests' bodies. */
  async function standIn(answer: StopBridgeResponse, delayMs = 0): Promise<{ server: RunningServer; hangUps: boolean[] }> {
    const router = new Router();
    const hangUps: boolean[] = [];
    registerBridgeRoutes(router, {
      stop: async (options) => {
        hangUps.push(options.hangUp);
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        return answer;
      },
      exit: () => undefined,
    });
    const tcp = await listen(router);
    const socket = await listenPrivately(router, TEST_HOME, Number(new URL(tcp.baseUrl).port));
    return { server: { baseUrl: tcp.baseUrl, close: async () => { await socket.close(); await tcp.close(); } }, hangUps };
  }

  it("stops a real bridge, reports it, and the port then refuses", async () => {
    const bridgePort = await freePort();
    const child = own(spawn(
      installFixture({ built: true }),
      [
        "start",
        "--port",
        String(bridgePort),
        "--no-open",
        "--socket",
        join(mkdtempSync(join(tmpdir(), "agentvox-sock-")), "absent.sock"),
        "--cwd",
        mkdtempSync(join(tmpdir(), "agentvox-cwd-")),
      ],
      { cwd: SCRATCH_CWD, env: { ...NODE_SUBCOMMAND_ENV, VOX_USER_NAME: "" } },
    ));
    const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
    const socketPath = bridgeSocketPath(TEST_HOME, bridgePort);
    try {
      for (let i = 0; i < 300; i++) {
        const up = await fetch(`http://127.0.0.1:${String(bridgePort)}/api/health`).then(
          (r) => r.ok,
          () => false,
        );
        // The socket binds just after TCP, so wait for both listeners.
        if (up && existsSync(socketPath)) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(existsSync(socketPath)).toBe(true);

      const res = await stop([], bridgePort);

      expect(res).toEqual({ code: 0, stdout: `Agent Vox stopped (port ${String(bridgePort)}).\n`, stderr: "" });
      await expect(fetch(`http://127.0.0.1:${String(bridgePort)}/api/health`)).rejects.toThrow();
      expect(await exited).toBe(0);
      // A bridge stopped through vox stop closes both listeners, so it leaves no socket file for the next start to clear.
      expect(existsSync(socketPath)).toBe(false);
    } finally {
      child.kill("SIGTERM");
    }
  }, 30_000);

  it("refuses a pending SDP answer and closes the late provider session before CLI exit", async () => {
    const bridgePort = await freePort();
    const preload = join(SCRATCH_CWD, "gated-provider.mjs");
    writeFileSync(preload, `
      import { registerHooks } from "node:module";
      const provider = ${JSON.stringify(`
        import { EventEmitter, once } from "node:events";
        import { writeSync } from "node:fs";
        export class SidebandWS extends EventEmitter {
          socket = { readyState: 1, once() {} };
          constructor(_client, { session_id }) {
            super();
            if (session_id !== "live_shutdown") throw new Error("unexpected provider session");
          }
          send(event) {
            if (event.type !== "session.close") throw new Error("unexpected sideband event");
            const acknowledge = once(process, "message");
            writeSync(1, "provider: session.close\\n");
            process.send("closing");
            void acknowledge.then(() => {
              writeSync(1, "provider: session.closed\\n");
              this.emit("event", { type: "session.closed", reason: "client_closed" });
            });
          }
          close() {}
        }
      `)};
      registerHooks({
        resolve(specifier, context, next) {
          if (specifier === "openai/resources/live/sideband/ws") {
            return { url: "data:text/javascript," + encodeURIComponent(provider), shortCircuit: true };
          }
          return next(specifier, context);
        },
      });
      globalThis.fetch = async (input) => {
        if (new URL(input).origin !== "https://api.openai.com") throw new Error("unexpected provider URL");
        const release = new Promise((resolve) => process.once("message", resolve));
        process.send("creating");
        await release;
        return Response.json({ session: { id: "live_shutdown" }, transport: { type: "webrtc", sdp: "v=0 answer" } });
      };
    `);
    const child = own(spawn(process.execPath, [
      "--import", preload, CLI_BUNDLE, "start", "--port", String(bridgePort), "--no-open",
      "--socket", join(SCRATCH_CWD, "absent.sock"), "--cwd", SCRATCH_CWD,
    ], {
      cwd: SCRATCH_CWD,
      env: { ...NODE_SUBCOMMAND_ENV, VOX_PORT: String(bridgePort), OPENAI_API_KEY: "test-key-not-real", OPENAI_PROJECT_ID: "test-project" },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    }));
    const nextProviderMessage = (): Promise<unknown> => new Promise((resolve) => { child.once("message", resolve); });
    const creating = nextProviderMessage();
    let stdout = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    let stderr = "";
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    const exited = new Promise<number | null>((resolve) => { child.once("close", resolve); });
    const baseUrl = `http://127.0.0.1:${String(bridgePort)}`;
    const awaitProvider = (event: Promise<unknown>, phase: string): Promise<unknown> => Promise.race([
      event,
      exited.then((code) => { throw new Error(`CLI exited (${String(code)}) before provider ${phase}\n${stdout}${stderr}`); }),
    ]);
    const exitsWhileGated = (): Promise<boolean> => Promise.race([
      exited.then(() => true),
      new Promise<boolean>((resolve) => { setTimeout(() => { resolve(false); }, 300).unref(); }),
    ]);
    try {
      await Promise.race([
        vi.waitFor(() => { expect(existsSync(bridgeSocketPath(TEST_HOME, bridgePort))).toBe(true); }, { timeout: 5_000 }),
        exited.then((code) => { throw new Error(`CLI exited (${String(code)}) before listening\n${stdout}${stderr}`); }),
      ]);
      const bindingGeneration = await pageBindingGeneration(baseUrl, "shutdown-page");
      const pending = postJson(`${baseUrl}/api/surface/commands`, {
        surface: { host: "page", role: "media", id: "shutdown-page" },
        command: { type: "command", id: "shutdown-start", name: "call.start", args: { bindingGeneration, sdpOffer: "v=0 offer" } },
      });
      // The rejection handler also covers a child that exits before the route can respond.
      void pending.catch(() => undefined);
      expect(await awaitProvider(creating, "creation")).toBe("creating");
      const stopping = stop(["--hang-up"], bridgePort);
      expect((await pending).body).toEqual({
        type: "rejected", commandId: "shutdown-start", reason: "not-allowed-now",
        message: "The connection to Agent Vox dropped while the call was being set up. Start the call again.",
      });
      expect(await exitsWhileGated()).toBe(false);
      const closing = nextProviderMessage();
      child.send("release creation");
      expect(await awaitProvider(closing, "close request")).toBe("closing");
      expect(await exitsWhileGated()).toBe(false);
      expect(await Promise.race([stopping.then(() => false), new Promise((resolve) => { setTimeout(() => { resolve(true); }, 300); })])).toBe(true);
      child.send("acknowledge close");
      expect(await exited).toBe(0);
      expect(stdout).toContain("provider: session.close\nprovider: session.closed\n");
      expect(await stopping).toEqual({
        code: 0, stdout: `Agent Vox stopped (port ${String(bridgePort)}).\n`,
        stderr: "",
      });
    } finally {
      if (child.connected) child.disconnect();
    }
  }, 20_000);

  it.each(["stalled error body", "allocated session with no response", "retryable error", "stalled start with a queued start"] as const)(
    "bounds real CLI provider creation: %s",
    async (scenario) => {
      const bridgePort = await freePort();
      let markCreate!: () => void;
      const creating = new Promise<void>((resolve) => { markCreate = resolve; });
      let markAborted!: () => void;
      const aborted = new Promise<void>((resolve) => { markAborted = resolve; });
      let creates = 0;
      let allocated = false;
      const provider = createHttpServer((req, res) => {
        creates++;
        req.resume();
        res.once("close", markAborted);
        if (scenario === "allocated session with no response") {
          allocated = true;
        } else if (scenario === "stalled error body" || (scenario === "stalled start with a queued start" && creates === 1)) {
          res.writeHead(400, { "content-type": "application/json" });
          res.write('{"error":');
        } else {
          res.writeHead(503, { "content-type": "application/json", "retry-after-ms": "10" });
          res.end('{"error":{"message":"unavailable"}}');
        }
        markCreate();
      });
      await new Promise<void>((resolve) => { provider.listen(0, "127.0.0.1", resolve); });
      try {
        const address = provider.address();
        if (address === null || typeof address === "string") throw new Error("missing fake provider port");
        const preload = join(SCRATCH_CWD, "loopback-provider.mjs");
        writeFileSync(preload, `
          const fetch = globalThis.fetch;
          globalThis.fetch = (input, init) => {
            const url = new URL(input);
            if (url.origin !== "https://api.openai.com") throw new Error("unexpected provider URL");
            return fetch("http://127.0.0.1:${String(address.port)}" + url.pathname, init);
          };
        `);
        const child = own(spawn(process.execPath, [
          "--import", preload, CLI_BUNDLE, "start", "--port", String(bridgePort), "--no-open",
          "--socket", join(SCRATCH_CWD, "absent.sock"), "--cwd", SCRATCH_CWD,
        ], {
          cwd: SCRATCH_CWD,
          env: { ...NODE_SUBCOMMAND_ENV, VOX_PORT: String(bridgePort), OPENAI_API_KEY: "test-key-not-real", OPENAI_PROJECT_ID: "test-project" },
        }));
        child.stdout.resume();
        child.stderr.resume();
        const exited = new Promise<number | null>((resolve) => { child.once("exit", resolve); });
        await vi.waitFor(() => { expect(existsSync(bridgeSocketPath(TEST_HOME, bridgePort))).toBe(true); }, { timeout: 5_000 });
        const baseUrl = `http://127.0.0.1:${String(bridgePort)}`;
        const bindingGeneration = await pageBindingGeneration(baseUrl, "shutdown-page");
        const offer = postJson(`${baseUrl}/api/surface/commands`, {
          surface: { host: "page", role: "media", id: "shutdown-page" },
          command: { type: "command", id: "shutdown-start", name: "call.start", args: { bindingGeneration, sdpOffer: "v=0 offer" } },
        });
        void offer.catch(() => undefined);
        await creating;
        if (scenario === "stalled start with a queued start") {
          const queued = postJson(`http://127.0.0.1:${String(bridgePort)}/api/surface/commands`, {
            surface: { host: "page", role: "media", id: "queued-page" },
            command: { type: "command", id: "queued-start", name: "call.start", args: { bindingGeneration, sdpOffer: "v=0 offer" } },
          });
          void queued.catch(() => undefined);
          await expect(Promise.race([
            queued.then(() => "answered"),
            new Promise((resolve) => { setTimeout(() => { resolve("queued"); }, 100).unref(); }),
          ])).resolves.toBe("queued");
          expect(creates).toBe(1);
          const timeoutAnswer = await Promise.race([
            offer,
            new Promise<never>((_resolve, reject) => {
              setTimeout(() => { reject(new Error("the first start did not reach its deadline")); }, 23_000).unref();
            }),
          ]);
          expect(timeoutAnswer.body).toEqual({
            type: "rejected", commandId: "shutdown-start", reason: "failed",
            message: "The voice service took too long to start the call. Try again.",
          });
          await aborted;
          await vi.waitFor(() => { expect(creates).toBe(2); });
          expect((await queued).body).toMatchObject({ type: "rejected", commandId: "queued-start" });
          expect(await stop([], bridgePort)).toMatchObject({ code: 0 });
          return;
        }
        if (scenario === "retryable error") {
          expect((await offer).body).toMatchObject({ type: "rejected" });
          expect(creates).toBe(1);
          expect(await stop([], bridgePort)).toMatchObject({ code: 0 });
          expect(await exited).toBe(0);
          return;
        }
        expect(allocated).toBe(scenario === "allocated session with no response");
        const started = performance.now();
        const stopping = own(spawn(installFixture({ built: true }), ["stop", "--hang-up"], {
          cwd: SCRATCH_CWD, env: { ...NODE_SUBCOMMAND_ENV, VOX_PORT: String(bridgePort) },
        }));
        let stdout = "";
        let stderr = "";
        const stopped = new Promise<number | null>((resolve) => { stopping.once("close", resolve); });
        stopping.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
        stopping.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
        expect((await offer).body).toEqual({
          type: "rejected", commandId: "shutdown-start", reason: "not-allowed-now",
          message: "The connection to Agent Vox dropped while the call was being set up. Start the call again.",
        });
        expect(stdout).toBe("");
        expect(child.exitCode).toBeNull();
        if (scenario === "stalled error body") {
          await vi.waitFor(async () => {
            await expect(socketFetch(bridgePort, TEST_HOME)(`http://127.0.0.1:${String(bridgePort)}/api/health`)).rejects.toThrow();
          });
          expect(await stop([], bridgePort)).toMatchObject({ code: 1, stdout: "" });
          expect(child.exitCode).toBeNull();
        }
        const stopResult = stopped.then((code) => ({
          code, bridgeRunning: child.pid !== undefined && isRunning(child.pid),
        }));
        await vi.waitFor(() => { expect(child.exitCode).toBe(0); }, { timeout: Math.max(1, 23_000 - (performance.now() - started)) });
        // The CLI may see the zombie before this worker receives its child's exit event.
        expect(await stopResult).toEqual({ code: 0, bridgeRunning: false });
        expect(await exited).toBe(0);
        await aborted;
        expect(performance.now() - started).toBeLessThan(23_000);
        expect(stdout).toBe(`Agent Vox stopped (port ${String(bridgePort)}).\n`);
        expect(stderr).toBe("");
        expect(creates).toBe(1);
      } finally {
        provider.closeAllConnections();
        await new Promise<void>((resolve) => { provider.close(() => { resolve(); }); });
      }
    },
    30_000,
  );

  it("reports no reachable private bridge, and fails, when the socket is absent", async () => {
    const closed = await freePort();

    const res = await stop([], closed);

    expect(res).toEqual({
      code: 1,
      stdout: "",
      stderr: `vox: no reachable Agent Vox private bridge on port ${String(closed)}; an older TCP-only bridge may still be running.\n`,
    });
  });

  // Regression (B1): inside Claude Code's sandbox (SANDBOX_RUNTIME=1) a refused loopback connection
  // says nothing about the bridge, so "not running; nothing to stop" with exit 0 was false comfort
  // while a call could be up.
  it("does not claim the bridge is not running inside the sandbox, and exits 1", async () => {
    const closed = await freePort();

    const res = await stop([], closed, { SANDBOX_RUNTIME: "1" });

    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe(
      `vox: Agent Vox could not be reached on port ${String(closed)}. Claude Code's sandbox is on and is the likely cause: Agent Vox may well be running. Run vox stop from your own terminal.\n`,
    );
  });

  it.each(["0", "", "true"])("reports no reachable private bridge when SANDBOX_RUNTIME is %j", async (value) => {
    const closed = await freePort();
    const res = await stop([], closed, { SANDBOX_RUNTIME: value });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe(
      `vox: no reachable Agent Vox private bridge on port ${String(closed)}; an older TCP-only bridge may still be running.\n`,
    );
  });

  it("prints only the refusal when a live call delays the stop response", async () => {
    const { server: bridge, hangUps } = await standIn({
      ok: false,
      outcome: "call-not-idle",
      phase: "live",
      session: "my-session",
    }, 400);
    try {
      const res = await stop([], Number(new URL(bridge.baseUrl).port));

      expect(res.code).toBe(1);
      expect(res.stdout).toBe("");
      expect(res.stderr).toBe(
        "vox: a call is up in my-session, so Agent Vox was not stopped. If the person on the call agrees to end it, run vox stop --hang-up.\n",
      );
      expect(hangUps).toEqual([false]);
    } finally {
      await bridge.close();
    }
  });

  it("sends hangUp with --hang-up", async () => {
    const { server: bridge, hangUps } = await standIn({ ok: false, outcome: "call-not-idle", phase: "live", session: null });
    try {
      await stop(["--hang-up"], Number(new URL(bridge.baseUrl).port));

      expect(hangUps).toEqual([true]);
    } finally {
      await bridge.close();
    }
  });

  it("tells an older bridge without the route how to stop it, never with an unscoped kill", async () => {
    // The suite's stand-in bridge has no stop route, so it answers 404 as an older bridge does.
    const res = await stop([], port);

    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe(
      `vox: the Agent Vox on port ${String(port)} is older than this vox and cannot be stopped this way. Stop it where it was started (Ctrl-C). Or, only once vox doctor shows no call (an older bridge cannot refuse one, and this ends any call that is up), run: kill $(lsof -ti tcp:${String(port)} -sTCP:LISTEN)\n`,
    );
  });

  it("is a usage error for an unknown option, and prints help for --help", async () => {
    const bad = await stop(["--force"], port);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("vox: stop: unknown option --force");

    const help = await stop(["--help"], port);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("vox stop [--hang-up]");
  });
});

describe("vox ring", () => {
  it("explains sandbox restrictions when the private bridge is unreachable", async () => {
    const result = await run(["ring"], {
      command: installFixture({ built: true }),
      env: { ...NODE_SUBCOMMAND_ENV, HOME: privateHome(), VOX_PORT: String(await freePort()), CLAUDE_CODE_SESSION_ID: "ring-session", SANDBOX_RUNTIME: "1" },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("sandbox");
    expect(result.stderr).toContain("vox ring");
  });
  it("requests a pickup window through the private socket for the invoking session", async () => {
    const result = await run(["ring"], {
      command: installFixture({ built: true }),
      env: { ...NODE_SUBCOMMAND_ENV, HOME: TEST_HOME, VOX_PORT: String(port), CLAUDE_CODE_SESSION_ID: "ring-session" },
    });
    expect(result).toMatchObject({ code: 0, stdout: "Ringing. Press Start call.\n", stderr: "" });
  });

  it("refuses a session override", async () => {
    const result = await run(["ring", "--session", "elsewhere"], { command: installFixture({ built: true }), env: NODE_SUBCOMMAND_ENV });
    expect(result).toMatchObject({ code: 2, stdout: "", stderr: "vox: ring takes no arguments. See vox ring --help.\n" });
  });
});

describe("direct inbox credentials", () => {
  it.each([["--token", "fake-private-token"], ["--token=fake-private-token"]])("refuses %j without echoing its value", async (...args: string[]) => {
    const result = await run(["start", ...args, "--port", String(await freePort())], {
      command: installFixture({ built: true }), env: NODE_SUBCOMMAND_ENV,
    });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/unknown option.*--token/i);
    expect(result.stderr).not.toContain("fake-private-token");
    expect(result.stdout).not.toContain("fake-private-token");
  });
  it("starts and binds a direct socket while its token stays in the environment", async () => {
    const bridgePort = await freePort();
    const home = privateHome();
    const dir = mkdtempSync(join(tmpdir(), "vox-direct-start-"));
    const inbox = join(dir, "inbox.sock");
    const child = own(spawn(installFixture({ built: true }), ["start", "--port", String(bridgePort), "--no-open", "--socket", inbox, "--session-id", "session-1", "--cwd", dir], {
      cwd: SCRATCH_CWD, env: { ...NODE_SUBCOMMAND_ENV, HOME: home, CLAUDE_CODE_MESSAGING_TOKEN: "fake-private-token" },
    }));
    let stdout = ""; let stderr = "";
    const exited = new Promise<number | null>((resolve) => { child.on("close", resolve); });
    try {
      await new Promise<void>((resolve, reject) => {
        child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); if (stdout.includes("companion page: ")) resolve(); });
        child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
        void exited.then((code) => { reject(new Error(`start exited early (${String(code)})`)); });
      });
      expect(stdout).toContain("session.bound");
      expect(stdout).not.toContain("fake-private-token");
      expect(stderr).not.toContain("fake-private-token");
    } finally {
      child.kill("SIGTERM"); await exited;
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it.skipIf(process.platform !== "darwin")("refuses an invalid inherited inbox without calling the session listing", async () => {
    const bin = mkdtempSync(join(tmpdir(), "vox-no-list-"));
    const calls = join(bin, "calls");
    writeFileSync(join(bin, "claude"), `#!/bin/sh\nprintf called > '${calls}'\nexit 1\n`, { mode: 0o755 });
    const result = await run(["start", "--session-id", "session-1", "--cwd", SCRATCH_CWD, "--port", String(await freePort()), "--no-open"], {
      command: installFixture({ built: true }),
      env: { ...NODE_SUBCOMMAND_ENV, PATH: `${bin}:${NODE_PATH}`, VOX_SESSION_HANDOFF: "1", CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/cc-socks/99999999.sock", CLAUDE_CODE_MESSAGING_TOKEN: "fake-private-token" },
    });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/verify.*inbox/i);
    expect(result.stderr).not.toContain("fake-private-token");
    expect(existsSync(calls)).toBe(false);
    rmSync(bin, { recursive: true, force: true });
  });
  it("uses the environment token when addressing an inbox by socket", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vox-token-env-"));
    const path = join(dir, "inbox.sock");
    let received = "";
    const inbox = createServer((socket) => {
      socket.on("data", (chunk: Buffer) => { received += chunk.toString("utf8"); socket.end(); });
    });
    await new Promise<void>((resolve) => { inbox.listen(path, resolve); });
    try {
      const result = await run(["probe", "--socket", path, "--session-id", "session-1", "--cwd", dir, "hello"], {
        command: installFixture({ built: true }), env: { ...NODE_SUBCOMMAND_ENV, CLAUDE_CODE_MESSAGING_TOKEN: "fake-private-token" },
      });
      expect(result.code).toBe(0);
      expect(received).toContain(JSON.stringify({ type: "auth", token: "fake-private-token" }));
      expect(result.stdout).not.toContain("fake-private-token");
      expect(result.stderr).not.toContain("fake-private-token");
    } finally {
      await new Promise<void>((resolve) => { inbox.close(() => { resolve(); }); });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
