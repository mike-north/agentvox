/**
 * MCP and CLI parity for `ready`: `vox ready` and the MCP `ready` tool, run as real processes
 * against the same real bridge, give the same answer, bind only the caller's own session, open
 * the page only when it was readied, and never start a call.
 *
 * The browser opener is a stand-in first on `PATH` (`open` and `xdg-open`) that records the URL
 * it was given, so no browser starts. Expected text is written by hand from `ready-command.ts`'s
 * wording and the outcomes in `readyResultSchema`.
 *
 * @see ../../../../docs/superpowers/specs/2026-12-09-ready-call.md
 * @see https://modelcontextprotocol.io/docs/concepts/tools
 */
import { execFile, execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import type { Readable } from "node:stream";
import { promisify } from "node:util";
import { bridgeSocketPath } from "@agtvox/contracts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BoundSession } from "../../src/claude/bound-session.js";
import { socketValidationSupported, validateSessionSocket } from "../../src/claude/session-report.js";
import { SessionResolutionError } from "../../src/claude/sessions.js";
import { CLAUDE_SOCKET_DIR, DEFAULT_CONFIG } from "../../src/config.js";
import { SURFACE_COMMANDS_PATH } from "../../src/http/commands-api.js";
import { readPackageVersion } from "../../src/package-version.js";
import { AgentVoxServer, READY_SERVER_DEADLINE_MS } from "../../src/server.js";
import { socketFetch } from "../../src/socket-http.js";
import { postSocketJson } from "../http/helpers.js";
import { own, ownPidFile } from "../support/owned-children.js";
import { CLI_BUNDLE, MCP_BUNDLE } from "../support/server-build.js";

const run = promisify(execFile);

let home: string;
let workdir: string;
let openerBin: string;
let openedLog: string;
let server: AgentVoxServer;
let port: number;
let client: Client | null;
let resolveBound: (id: string) => Promise<BoundSession>;
let browserTabTitle: string | null;
let checkInbox: (path: string) => Promise<number>;
let inboxExists: (path: string) => Promise<boolean>;
let runCommand: ((file: string, args: readonly string[], signal?: AbortSignal) => Promise<string>) | undefined;

function sessionFor(sessionId: string): BoundSession {
  return { sessionId, socketPath: `/tmp/cc-socks/${sessionId}.sock`, token: "tok-test-not-real", label: `proj-${sessionId}`, cwd: `/x/proj-${sessionId}`, interrupt: { kind: "none" } };
}

/** A direct Call arrives over the same private listener used by the band. */
function placeFromBand(sessionId: string): Promise<{ status: number; body: unknown }> {
  return postSocketJson(bridgeSocketPath(home, port), SURFACE_COMMANDS_PATH, {
    surface: { host: "claude-code", role: "control", id: "band-1" },
    command: { type: "command", id: "c1", name: "call.place", args: { sessionId } },
  });
}

/** Records opener requests without launching a browser. The optional gate survives environment scrubbing. */
function installOpener(gate?: { readonly release: string; readonly waiting: string }): void {
  const waitForRelease = gate === undefined ? "" : `
gate='${gate.release}'
: > '${gate.waiting}'
attempt=0
while [ ! -e "$gate" ] && [ "$attempt" -lt 300 ]; do
  sleep 0.1
  attempt=$((attempt + 1))
done
[ -e "$gate" ] || exit 1
`;
  for (const name of ["open", "xdg-open"]) {
    const script = join(openerBin, name);
    writeFileSync(script, `#!/bin/sh
${waitForRelease}
printf '%s\\n' "$*" >> '${openedLog}'
`);
    chmodSync(script, 0o755);
  }
}

beforeEach(async () => {
  client = null;
  resolveBound = (id) => Promise.resolve(sessionFor(id));
  browserTabTitle = null;
  checkInbox = () => Promise.resolve(123);
  inboxExists = () => Promise.resolve(true);
  runCommand = undefined;
  home = mkdtempSync(join(tmpdir(), "vh-"));
  workdir = mkdtempSync(join(tmpdir(), "agentvox-work-"));
  mkdirSync(join(home, ".agentvox"));
  openerBin = mkdtempSync(join(tmpdir(), "agentvox-opener-"));
  openedLog = join(openerBin, "opened.log");
  installOpener();
  server = new AgentVoxServer({
    config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "test-key-not-real", openaiProjectId: "test-project" },
    publicDir: mkdtempSync(join(tmpdir(), "agentvox-public-")),
    home,
    commands: {
      run: (file: string, args: readonly string[], signal?: AbortSignal) => {
        if (runCommand !== undefined) return runCommand(file, args, signal);
        if (file === "pgrep" && args[1] === "Google Chrome" && browserTabTitle !== null) {
          return Promise.resolve("123\n");
        }
        if (file === "osascript" && browserTabTitle !== null &&
          !args.slice(4, 6).some((excludedTitle) => browserTabTitle?.includes(excludedTitle)) &&
          (args[6] === undefined || args[6] === "" || args[6] === browserTabTitle)) {
          return Promise.resolve("focused\n");
        }
        return Promise.reject(new Error("No matching tab."));
      },
      close: () => Promise.resolve(),
    },
    socketValidationSupported: () => Promise.resolve(true),
    validateSessionSocket: (path) => checkInbox(path),
    resolveBoundSession: (id) => resolveBound(id),
    presence: { probe: { processAlive: () => true, socketExists: (path) => inboxExists(path) }, intervalMs: 60_000 },
  });
  port = await server.listen();
});

afterEach(async () => {
  await client?.close();
  await server.close();
});

/** The environment both surfaces run with: this bridge's home and port, and the stand-in opener. */
function env(extra: Record<string, string>): Record<string, string> {
  return {
    PATH: `${openerBin}${delimiter}${process.env["PATH"] ?? "/usr/bin:/bin"}`,
    HOME: home,
    VOX_PORT: String(port),
    VOX_EVENTS_DIR: mkdtempSync(join(tmpdir(), "agentvox-events-")),
    ...extra,
  };
}

async function cliReady(extra: Record<string, string> = {}, args: string[] = []): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await run(process.execPath, [CLI_BUNDLE, "ready", ...args], { cwd: workdir, env: env(extra) });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const failed = err as { code: number; stdout: string; stderr: string };
    return { code: failed.code, stdout: failed.stdout, stderr: failed.stderr };
  }
}

/**
 * Runs `vox ready` inside a process group of its own whose leader, a shell, stays alive after
 * ready returns, as an agent's background shell task does. Stopping the agent's task signals the
 * whole group, so a bridge left in it would stop with the task. The leader waits on its stdin,
 * so the group cannot empty and have its id reused before `stop` signals it; `stop` resolves once
 * the leader has gone and does nothing if it already has.
 */
function cliReadyInLiveGroup(extra: Record<string, string>): {
  result: Promise<{ code: number; stdout: string; stderr: string }>;
  /** The process group the leader heads; null if the shell never started. */
  group: number | null;
  stop: () => Promise<void>;
} {
  // Ready's output goes to files read only after its exit status arrives on fd 3, so no output
  // chunk can arrive after the status on a separate pipe.
  const outDir = mkdtempSync(join(tmpdir(), "vh-ready-out-"));
  const outFile = join(outDir, "stdout");
  const errFile = join(outDir, "stderr");
  const leader = own(spawn("/bin/sh", ["-c", '"$0" "$1" ready >"$2" 2>"$3"; echo "$?" >&3; exec cat', process.execPath, CLI_BUNDLE, outFile, errFile], {
    cwd: workdir, env: env(extra), detached: true, stdio: ["pipe", "ignore", "ignore", "pipe"],
  }));
  const alive = (): boolean => leader.exitCode === null && leader.signalCode === null;
  const gone = new Promise<void>((resolve) => { leader.once("close", () => { resolve(); }); });
  const status = leader.stdio[3] as Readable;
  const result = new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    leader.once("error", reject);
    status.setEncoding("utf8").once("data", (code: string) => {
      resolve({ code: Number(code.trim()), stdout: readFileSync(outFile, "utf8"), stderr: readFileSync(errFile, "utf8") });
    });
    void gone.then(() => { reject(new Error("vox ready's shell ended before ready returned")); });
  });
  // Awaited later; a failure before then must not surface as an unhandled rejection.
  result.catch(() => undefined);
  const stop = async (): Promise<void> => {
    if (leader.pid === undefined || !alive()) return;
    process.kill(-leader.pid, "SIGTERM");
    await gone;
  };
  return { result, group: leader.pid ?? null, stop };
}

async function mcpReady(extra: Record<string, string> = {}, signal?: AbortSignal): Promise<{ isError: boolean; text: string }> {
  const host = new Client({ name: "uat-host", version: "0.0.0" }, { capabilities: {} });
  client = host;
  await host.connect(new StdioClientTransport({ command: process.execPath, args: [MCP_BUNDLE], cwd: workdir, env: env(extra), stderr: "pipe" }));
  const result = await host.callTool({ name: "ready", arguments: {} }, undefined, signal === undefined ? undefined : { signal });
  return { isError: result.isError === true, text: (result.content as { text: string }[]).map((c) => c.text).join("\n") };
}

function opened(): string[] {
  return existsSync(openedLog) ? readFileSync(openedLog, "utf8").trim().split("\n") : [];
}

/** Holds a lookup or browser command until the test chooses how it settles. */
function gate<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const READY_TEXT = (url: string, label = "proj-s-thread"): string =>
  `Ready: Agent Vox is set to talk to this session (${label}). Asked the browser to open the Agent Vox page; if it did not appear, the user can open ${url}. No call has started; tell the user to press Call there when they want to talk.`;

describe("ready on both agent surfaces", () => {
  it("vox ready binds the caller's own session, opens the page and starts no call", async () => {
    const res = await cliReady({ CLAUDE_CODE_SESSION_ID: "s-thread" });
    const url = `http://127.0.0.1:${String(port)}/`;
    expect(res).toEqual({ code: 0, stdout: `${READY_TEXT(url)}\n`, stderr: "" });
    expect(server.stateStore.state.session?.id).toBe("s-thread");
    expect(server.stateStore.state.call).toMatchObject({ phase: "idle", placement: null });
    await vi.waitFor(() => { expect(opened()).toEqual([url]); });
  });

  // A symlink to itself is refused with ELOOP, which spawn throws at once, as it does EPERM. The
  // search of PATH ends there, so the machine's real opener is never reached.
  it.each(["MCP", "CLI"] as const)("bug: %s says the page could not be opened when the opener is refused, and still readies the call", async (surface) => {
    for (const name of ["open", "xdg-open"]) {
      rmSync(join(openerBin, name));
      symlinkSync(name, join(openerBin, name));
    }
    const extra = { CLAUDE_CODE_SESSION_ID: "s-thread" };
    const text = `Ready: Agent Vox is set to talk to this session (proj-s-thread). The Agent Vox page could not be opened from here; the user needs to open http://127.0.0.1:${String(port)}/ in a browser on this machine. No call has started; tell the user to press Call there when they want to talk.`;
    if (surface === "MCP") expect(await mcpReady(extra)).toEqual({ isError: false, text });
    else expect(await cliReady(extra)).toEqual({ code: 0, stdout: `${text}\n`, stderr: "" });
    expect(server.stateStore.state.session?.id).toBe("s-thread");
  });

  it.each(["MCP", "CLI"] as const)("%s returns while its browser opener is still blocked", async (surface) => {
    const gate = { release: join(openerBin, "release"), waiting: join(openerBin, "waiting") };
    installOpener(gate);
    const url = `http://127.0.0.1:${String(port)}/`;
    const extra = { CLAUDE_CODE_SESSION_ID: "s-thread" };
    const finished = vi.fn();
    const pending = (surface === "MCP" ? mcpReady(extra) : cliReady(extra)).then((result) => { finished(result); });
    try {
      await vi.waitFor(() => { expect(existsSync(gate.waiting)).toBe(true); }, 8_000);
      await vi.waitFor(() => {
        expect(finished).toHaveBeenCalledWith(surface === "MCP"
          ? { isError: false, text: READY_TEXT(url) }
          : { code: 0, stdout: `${READY_TEXT(url)}\n`, stderr: "" });
      }, 8_000);
      expect(server.stateStore.state.session?.id).toBe("s-thread");
      expect(opened()).toEqual([]);
    } finally {
      writeFileSync(gate.release, "");
      await pending;
    }
    await vi.waitFor(() => { expect(opened()).toEqual([url]); }, 8_000);
  }, 26_000);

  it.each(["MCP", "CLI"] as const)("%s receives the Ready deadline refusal while an earlier choice still holds the queue", async (surface) => {
    const entered = gate<undefined>();
    const lookup = gate<BoundSession>();
    const resolveSession = vi.fn((id: string) => {
      if (id !== "s-earlier") return Promise.resolve(sessionFor(id));
      entered.resolve(undefined);
      return lookup.promise;
    });
    resolveBound = resolveSession;
    const choosing = placeFromBand("s-earlier");
    await entered.promise;
    const deadline = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      ms === READY_SERVER_DEADLINE_MS ? deadline.signal : timeout(ms));
    const readyCall = vi.spyOn(server, "readyCall");
    const finished = vi.fn();
    const extra = { CLAUDE_CODE_SESSION_ID: "s-thread" };
    const pending = (surface === "MCP" ? mcpReady(extra) : cliReady(extra)).then((result) => { finished(result); });
    try {
      await vi.waitFor(() => { expect(readyCall).toHaveBeenCalledOnce(); }, 8_000);
      deadline.abort();
      const text = "Not readied: The request ended before Agent Vox could ready this session; nothing changed.";
      await vi.waitFor(() => {
        expect(finished).toHaveBeenCalledWith(surface === "MCP"
          ? { isError: true, text }
          : { code: 1, stdout: "", stderr: `vox: ${text}\n` });
      }, 8_000);
    } finally {
      timeoutSpy.mockRestore();
      lookup.reject(new SessionResolutionError("Earlier session is gone."));
      await choosing;
      await pending;
      await server.readyCall("s-barrier");
    }
    expect(resolveSession).not.toHaveBeenCalledWith("s-thread");
    expect(server.stateStore.state.session?.id).toBe("s-barrier");
    expect(opened()).toEqual([]);
  }, 26_000);

  it.skipIf(process.platform !== "darwin").each(["MCP", "CLI"] as const)("%s cancels the stalled tab search before opening a fresh page", async (surface) => {
    const scriptEntered = gate<undefined>();
    const script = gate<string>();
    let scriptSignal: AbortSignal | undefined;
    const browserCommand = vi.fn((file: string, _args: readonly string[], signal?: AbortSignal) => {
      if (file === "pgrep") return Promise.resolve("123\n");
      scriptSignal = signal;
      signal?.addEventListener("abort", () => { script.reject(new Error("Tab search cancelled.")); }, { once: true });
      scriptEntered.resolve(undefined);
      return script.promise;
    });
    runCommand = browserCommand;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const extra = { CLAUDE_CODE_SESSION_ID: "s-thread" };
    const pending = surface === "MCP" ? mcpReady(extra) : cliReady(extra);
    const url = `http://127.0.0.1:${String(port)}/`;
    try {
      await scriptEntered.promise;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await pending).toEqual(surface === "MCP"
        ? { isError: false, text: READY_TEXT(url) }
        : { code: 0, stdout: `${READY_TEXT(url)}\n`, stderr: "" });
      expect(scriptSignal?.aborted).toBe(true);
      expect(browserCommand.mock.calls.map(([file]) => file)).toEqual(["pgrep", "osascript"]);
    } finally {
      script.resolve("focused\n");
      vi.useRealTimers();
    }
    await vi.waitFor(() => { expect(opened()).toEqual([url]); });
  }, 15_000);

  it.each([
    ["MCP", "socketPath"],
    ["CLI", "socketPath"],
    ["MCP", "token"],
    ["CLI", "token"],
  ] as const)("%s refreshes a stale same-session binding when its inbox %s changes", async (surface, changed) => {
    const original = sessionFor("s-thread");
    server.bindSession(original);
    const current = {
      socketPath: changed === "socketPath" ? join(tmpdir(), "123.sock") : original.socketPath,
      token: changed === "token" ? "fake-replacement-token" : original.token,
    };
    const entered = gate<undefined>();
    const relocation = gate<string>();
    // Ready must install the current inbox even if the adapter's own discovery is still pending.
    runCommand = vi.fn((): Promise<string> => Promise.reject(new Error("No matching process or tab.")))
      .mockImplementationOnce(() => {
        entered.resolve(undefined);
        return relocation.promise;
      });
    try {
      const socket = bridgeSocketPath(home, port);
      expect((await postSocketJson(socket, "/api/session-report", {
        sessionId: original.sessionId, cwd: original.cwd, ...current, sequence: 1,
      })).status).toBe(200);
      await entered.promise;
      const extra = { CLAUDE_CODE_SESSION_ID: "s-thread" };
      const url = `http://127.0.0.1:${String(port)}/`;
      const result = await (surface === "MCP" ? mcpReady(extra) : cliReady(extra));
      expect(result).toEqual(surface === "MCP"
        ? { isError: false, text: READY_TEXT(url) }
        : { code: 0, stdout: `${READY_TEXT(url)}\n`, stderr: "" });
      expect(server.boundSession).toMatchObject({ sessionId: "s-thread", ...current });
      expect(server.stateStore.state.call).toMatchObject({ phase: "idle", placement: null });
      await vi.waitFor(() => { expect(opened()).toEqual([url]); });
    } finally {
      relocation.resolve("");
    }
  });

  it.each(["MCP", "CLI"] as const)("%s refuses Ready when the verified inbox vanishes during interrupt discovery", async (surface) => {
    server.bindSession(sessionFor("s-other"));
    const targetInbox = join(tmpdir(), "123.sock");
    const socket = bridgeSocketPath(home, port);
    expect((await postSocketJson(socket, "/api/session-report", {
      sessionId: "s-thread", cwd: workdir, socketPath: targetInbox, token: "fake-token", sequence: 1,
    })).status).toBe(200);
    const entered = gate<undefined>();
    const discovery = gate<string>();
    runCommand = (file) => {
      if (file === "tmux") {
        entered.resolve(undefined);
        return discovery.promise;
      }
      return Promise.reject(new Error("No matching process or tab."));
    };
    const focus = vi.spyOn(server, "focusPage");
    const extra = { CLAUDE_CODE_SESSION_ID: "s-thread" };
    const pending = surface === "MCP" ? mcpReady(extra) : cliReady(extra);
    try {
      await entered.promise;
      inboxExists = (path) => Promise.resolve(path !== targetInbox);
    } finally {
      discovery.resolve("");
    }
    const text = "Not readied: Agent Vox can't find this session. Can't verify this session's inbox. Check that the session is still running.";
    expect(await pending).toEqual(surface === "MCP"
      ? { isError: true, text }
      : { code: 1, stdout: "", stderr: `vox: ${text}\n` });
    expect(server.boundSession?.sessionId).toBe("s-other");
    expect(focus).not.toHaveBeenCalled();
    expect(opened()).toEqual([]);
  });

  it.each(["vanished", "unexpected"] as const)("returns the correct refusal on both surfaces when inbox verification fails (%s)", async (failure) => {
    server.bindSession(sessionFor("s-other"));
    const socketDir = mkdtempSync(join(tmpdir(), "agentvox-inbox-"));
    const socket = bridgeSocketPath(home, port);
    const report = { sessionId: "s-thread", cwd: workdir, socketPath: join(socketDir, "123.sock"), token: "fake-token", sequence: 1 };
    expect((await postSocketJson(socket, "/api/session-report", report)).status).toBe(200);
    checkInbox = failure === "vanished"
      ? (path) => validateSessionSocket(path, { socketDir, platform: "darwin", lsofPath: process.execPath })
      : () => Promise.reject(new Error("Unexpected verifier error."));
    const extra = { CLAUDE_CODE_SESSION_ID: "s-thread" };
    const cli = await cliReady(extra);
    // A failed verification drops the report, so register it again before the other surface asks.
    const failedCheck = checkInbox;
    checkInbox = () => Promise.resolve(123);
    expect((await postSocketJson(socket, "/api/session-report", { ...report, sequence: 2 })).status).toBe(200);
    checkInbox = failedCheck;
    const mcp = await mcpReady(extra);
    const text = failure === "vanished"
      ? "Not readied: Agent Vox can't find this session. Can't verify this session's inbox. Check that the session is still running."
      : "Not readied: the bridge answered 500.";
    expect(cli).toEqual({ code: 1, stdout: "", stderr: `vox: ${text}\n` });
    expect(mcp).toEqual({ isError: true, text });
    expect(server.stateStore.state.session?.id).toBe("s-other");
    expect(opened()).toEqual([]);
  });

  it.skipIf(process.platform !== "darwin").each(["MCP", "CLI"] as const)("%s ready opens a fresh page when the only tab has ended", async (surface) => {
    browserTabTitle = "Agent Vox · call ended";
    const extra = { CLAUDE_CODE_SESSION_ID: "s-thread" };
    const url = `http://127.0.0.1:${String(port)}/`;
    if (surface === "MCP") {
      expect(await mcpReady(extra)).toEqual({ isError: false, text: READY_TEXT(url) });
    } else {
      expect(await cliReady(extra)).toEqual({ code: 0, stdout: `${READY_TEXT(url)}\n`, stderr: "" });
    }
    expect(server.stateStore.state.call).toMatchObject({ phase: "idle", placement: null });
    await vi.waitFor(() => { expect(opened()).toEqual([url]); });
  });

  it.skipIf(process.platform !== "darwin").each(["MCP", "CLI"] as const)("%s ready bypasses a pre-upgrade tab with no callable title", async (surface) => {
    browserTabTitle = "Agent Vox";
    const extra = { CLAUDE_CODE_SESSION_ID: "s-thread" };
    const url = `http://127.0.0.1:${String(port)}/`;
    if (surface === "MCP") {
      expect(await mcpReady(extra)).toEqual({ isError: false, text: READY_TEXT(url) });
    } else {
      expect(await cliReady(extra)).toEqual({ code: 0, stdout: `${READY_TEXT(url)}\n`, stderr: "" });
    }
    await vi.waitFor(() => { expect(opened()).toEqual([url]); });
  });

  it("both refuse, binding nothing, outside a Claude Code session", async () => {
    const [cli, mcp] = await Promise.all([cliReady(), mcpReady()]);
    const text = "Not readied: this must run inside a Claude Code session (CLAUDE_CODE_SESSION_ID is not set).";
    expect(cli).toEqual({ code: 1, stdout: "", stderr: `vox: ${text}\n` });
    expect(mcp).toEqual({ isError: true, text });
    expect(server.stateStore.state.session).toBeNull();
    expect(opened()).toEqual([]);
  });

  it("both leave a call placed from another session alone, and open nothing", async () => {
    const placed = await placeFromBand("s-other");
    expect(placed.body).toMatchObject({ type: "ack" });
    const [cli, mcp] = await Promise.all([cliReady({ CLAUDE_CODE_SESSION_ID: "s-thread" }), mcpReady({ CLAUDE_CODE_SESSION_ID: "s-thread" })]);
    const text = "Not readied: a call is starting in proj-s-other. Nothing changed. The user can hang that call up first and then ask again.";
    expect(cli).toEqual({ code: 1, stdout: "", stderr: `vox: ${text}\n` });
    expect(mcp).toEqual({ isError: true, text });
    expect(server.stateStore.state.session?.id).toBe("s-other");
    expect(opened()).toEqual([]);
  });

  it("vox ready takes no arguments", async () => {
    const res = await cliReady({ CLAUDE_CODE_SESSION_ID: "s-thread" }, ["s-other"]);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("vox: ready takes no arguments (got s-other)");
    expect(server.stateStore.state.session).toBeNull();
  });

  it.each(["MCP", "CLI"])("%s abandonment disconnects ready during session lookup and opens nothing", async (surface) => {
    let release = (): void => undefined;
    const lookup = new Promise<BoundSession>((resolve) => {
      release = () => { resolve(sessionFor("s-thread")); };
    });
    let enter = (): void => undefined;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    resolveBound = () => {
      enter();
      return lookup;
    };
    const ready = vi.spyOn(server, "readyCall");
    const caller = new AbortController();
    const extra = { CLAUDE_CODE_SESSION_ID: "s-thread" };
    const request = surface === "MCP"
      ? mcpReady(extra, caller.signal)
      : run(process.execPath, [CLI_BUNDLE, "ready"], { cwd: workdir, env: env(extra), signal: caller.signal });
    const settled = request.catch((err: unknown) => err);
    try {
      await entered;
      caller.abort();
      expect(await settled).toBeInstanceOf(Error);
      await vi.waitFor(() => { expect(ready.mock.calls[0]?.[1]?.aborted).toBe(true); });
    } finally {
      release();
    }
    expect(await ready.mock.results[0]?.value).toMatchObject({ outcome: "unavailable" });
    expect(server.stateStore.state.session).toBeNull();
    expect(opened()).toEqual([]);
  });
});

describe("ready without a reachable private socket", () => {
  it("both refuse to start without the required voice settings", async () => {
    const coldHome = mkdtempSync(join(tmpdir(), "vh-empty-"));
    const extra = { CLAUDE_CODE_SESSION_ID: "s-thread", HOME: coldHome };
    const [cli, mcp] = await Promise.all([cliReady(extra), mcpReady(extra)]);
    const text = "Not readied: Set OPENAI_API_KEY and OPENAI_PROJECT_ID in ~/.agentvox/.env or your shell, then try again.";
    expect(cli).toEqual({ code: 1, stdout: "", stderr: `vox: ${text}\n` });
    expect(mcp).toEqual({ isError: true, text });
    expect(existsSync(bridgeSocketPath(coldHome, port))).toBe(false);
    expect(opened()).toEqual([]);
  });

  it.skipIf(process.platform === "win32").each([
    ["CLI", "plugin report"], ["MCP", "plugin report"], ["CLI", "inherited inbox"], ["MCP", "inherited inbox"],
    // Regression: with a bridge too old to have ready, the agent told the user to restart it.
    ["CLI", "inherited inbox, in place of an idle older bridge"], ["MCP", "inherited inbox, in place of an idle older bridge"],
  ] as const)("%s starts an idle bridge that outlives the caller and opens one page using the %s", async (surface, handoff) => {
    await server.close();
    const coldHome = mkdtempSync(join(tmpdir(), "vh-cold-"));
    mkdirSync(join(coldHome, ".agentvox"), { mode: 0o700 });
    writeFileSync(join(coldHome, ".agentvox", ".env"), [
      "OPENAI_API_KEY=fake-ready-key",
      "OPENAI_PROJECT_ID=fake-ready-project",
      "VOX_MAILBOX_BUCKET=fake-ready-bucket",
      "AWS_REGION=us-east-1",
    ].join("\n"), { mode: 0o600 });
    const pidFile = join(coldHome, "bridge.pid");
    const outboundLog = join(coldHome, "outbound.log");
    ownPidFile(pidFile);
    const preload = join(coldHome, "observe.mjs");
    // Observe the real child and reject outbound service connections even with a mailbox configured.
    writeFileSync(preload, `
      import { appendFileSync, writeFileSync } from "node:fs";
      import { Socket } from "node:net";
      if (process.argv[2] === "start") {
        writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
        const connect = Socket.prototype.connect;
        Socket.prototype.connect = function (options, ...rest) {
          const address = Array.isArray(options) ? options[0] : options;
          if (address?.host && !["127.0.0.1", "localhost", "::1"].includes(address.host)) {
            appendFileSync(${JSON.stringify(outboundLog)}, address.host + "\\n");
            throw new Error("Unexpected outbound service connection");
          }
          return connect.call(this, options, ...rest);
        };
      }
    `);
    writeFileSync(join(openerBin, "pgrep"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const sessionId = "s-thread";
    const inbox = createServer();
    mkdirSync(CLAUDE_SOCKET_DIR, { recursive: true, mode: 0o700 });
    const socketPath = join(CLAUDE_SOCKET_DIR, `${String(process.pid)}.sock`);
    await new Promise<void>((resolve, reject) => { inbox.once("error", reject); inbox.listen(socketPath, resolve); });
    const url = `http://127.0.0.1:${String(port)}/`;
    const socket = bridgeSocketPath(coldHome, port);
    const post = { sessionId, cwd: workdir, socketPath, token: "fake-inbox-token", sequence: 1 };
    const older = handoff.endsWith("older bridge");
    let olderStopped: Promise<void> = Promise.resolve();
    if (older) {
      // An idle bridge from before ready: no ready route and no version, but the stop route.
      mkdirSync(join(coldHome, ".agentvox", "run"), { recursive: true, mode: 0o700 });
      const stub = createHttpServer((req, res) => {
        if (req.method === "POST" && req.url === "/api/bridge/stop") {
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, outcome: "stopping" }), () => {
            // As the old process exits, every connection it held goes with it.
            stub.close();
            stub.closeAllConnections();
          });
          return;
        }
        res.writeHead(404).end();
      });
      olderStopped = new Promise<void>((resolve) => { stub.once("close", resolve); });
      await new Promise<void>((resolve, reject) => { stub.once("error", reject); stub.listen(socket, resolve); });
    }
    const extra = {
      CLAUDE_CODE_SESSION_ID: sessionId, HOME: coldHome, VOX_PORT: `00${String(port)}`,
      NODE_OPTIONS: `--import=${preload}`,
      ...(handoff.startsWith("inherited inbox") ? {
        CLAUDE_CODE_MESSAGING_SOCKET: socketPath, CLAUDE_CODE_MESSAGING_TOKEN: post.token,
      } : {}),
    };
    // On hosts without the inbox verifier, the bridge uses its existing Claude listing path.
    writeFileSync(join(openerBin, "claude"), `#!/bin/sh\necho '${JSON.stringify([{ kind: "interactive", sessionId, cwd: post.cwd, pid: process.pid }])}'\n`, { mode: 0o755 });
    const caller = surface === "CLI" ? cliReadyInLiveGroup(extra) : null;
    const pending = caller?.result ?? mcpReady(extra);
    try {
      await olderStopped;
      // The report that was lost while the bridge was down is sent again when its socket appears.
      await vi.waitFor(() => { expect(existsSync(socket)).toBe(true); }, 8_000);
      if (handoff === "plugin report" && await socketValidationSupported()) {
        expect((await postSocketJson(socket, "/api/session-report", post)).status).toBe(200);
      }
      const readyText = (older ? `Restarted Agent Vox (it was an older version; this vox is ${readPackageVersion()}). ` : "") + READY_TEXT(url, basename(workdir));
      expect(await pending).toEqual(surface === "MCP"
        ? { isError: false, text: readyText }
        : { code: 0, stdout: `${readyText}\n`, stderr: "" });
      await client?.close();
      const snapshot = await socketFetch(port, coldHome)(`${url}api/surface/snapshot?host=cli&role=launcher&surfaceId=ready-uat`);
      expect(await snapshot.json()).toMatchObject({ state: { session: { id: sessionId }, call: { phase: "idle", placement: null } } });
      expect(existsSync(pidFile)).toBe(true);
      expect(existsSync(outboundLog)).toBe(false);
      await vi.waitFor(() => { expect(opened()).toEqual([url]); });
      if (caller !== null) {
        // Regression: a bridge an agent started from a background task stopped when that task was
        // stopped, and a phone link minted from it was refused with "Agent Vox on the laptop is
        // stopping". Stopping the caller's process group must leave the bridge serving.
        const bridgePid = Number(readFileSync(pidFile, "utf8"));
        const bridgeGroup = Number(execFileSync("ps", ["-o", "pgid=", "-p", String(bridgePid)], { encoding: "utf8" }).trim());
        expect(caller.group).not.toBeNull();
        expect(bridgeGroup).not.toBe(caller.group);
        await caller.stop();
        await new Promise((resolve) => { setTimeout(resolve, 1000); });
        expect(() => process.kill(bridgePid, 0)).not.toThrow();
        const after = await socketFetch(port, coldHome)(`${url}api/surface/snapshot?host=cli&role=launcher&surfaceId=ready-uat`);
        expect(after.status).toBe(200);
      }
    } finally {
      await caller?.stop();
      await new Promise<void>((resolve) => { inbox.close(() => { resolve(); }); });
      await pending;
    }
  }, 30_000);

  it.skipIf(process.platform === "win32")("both leave an older bridge with a call up running and say why", async () => {
    await server.close();
    const busyHome = mkdtempSync(join(tmpdir(), "vh-busy-"));
    mkdirSync(join(busyHome, ".agentvox", "run"), { recursive: true, mode: 0o700 });
    // With settings a replacement could start, so the old bridge's own refusal is what stops it.
    writeFileSync(join(busyHome, ".agentvox", ".env"), "OPENAI_API_KEY=fake-ready-key\nOPENAI_PROJECT_ID=fake-ready-project\n", { mode: 0o600 });
    const stops: string[] = [];
    const stub = createHttpServer((req, res) => {
      if (req.method === "POST" && req.url === "/api/bridge/stop") {
        stops.push(req.url);
        res.writeHead(409, { "content-type": "application/json" })
          .end(JSON.stringify({ ok: false, outcome: "call-not-idle", phase: "live", session: "proj" }));
        return;
      }
      res.writeHead(404).end();
    });
    const busySocket = bridgeSocketPath(busyHome, port);
    await new Promise<void>((resolve, reject) => { stub.once("error", reject); stub.listen(busySocket, resolve); });
    try {
      const extra = { CLAUDE_CODE_SESSION_ID: "s-thread", HOME: busyHome };
      const [cli, mcp] = await Promise.all([cliReady(extra), mcpReady(extra)]);
      expect(mcp.isError).toBe(true);
      expect(mcp.text).toMatch(/^Not readied: the running Agent Vox is older than this vox and has no ready, and it could not be restarted: .*proj/);
      expect(cli).toEqual({ code: 1, stdout: "", stderr: `vox: ${mcp.text}\n` });
      expect(stops).toHaveLength(2);
      expect(existsSync(busySocket)).toBe(true);
      expect(opened()).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => { stub.close(() => { resolve(); }); });
    }
  });

  it("both point a private socket permission refusal to the exact-command sandbox setup", async () => {
    const runDir = join(home, ".agentvox", "run");
    chmodSync(runDir, 0o000);
    try {
      const env = { CLAUDE_CODE_SESSION_ID: "s-thread" };
      const [cli, mcp] = await Promise.all([cliReady(env), mcpReady(env)]);
      expect(mcp.isError).toBe(true);
      expect(mcp.text).toContain("docs/configuration.md#ready-with-the-sandbox-on");
      expect(cli).toEqual({ code: 1, stdout: "", stderr: `vox: ${mcp.text}\n` });
      expect(opened()).toEqual([]);
    } finally {
      chmodSync(runDir, 0o700);
    }
  });
});
