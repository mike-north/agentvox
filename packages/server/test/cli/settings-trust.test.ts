/**
 * UAT for where `vox start` takes its settings from: the real CLI runs as a subprocess with a
 * throwaway HOME, and a project directory that holds a hostile `.env`.
 *
 * Expected behavior (the bridge reads the user's own configuration only): `~/.agentvox/.env` and
 * the shell are the sources; a `.env` in the session's directory, or above it, is never read, so
 * it cannot move the event log, redirect OpenAI traffic or add loader hooks; the user's file and
 * the state directory are owner-only, narrowed at start-up when they are not.
 *
 * No bridge on 7331 is touched and no OpenAI call is made: the bridge starts on a free port, never
 * places a call, and is stopped. Its session socket is absent, so the bridge looks the session up
 * with `claude agents --json`; a fake `claude` first on its PATH answers, so the real one never
 * runs and never writes into the throwaway HOME.
 *
 * @see https://nodejs.org/api/os.html#oshomedir
 */
import { spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  readFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { own } from "../support/owned-children.js";
import { waitForOutput } from "../support/wait-for-output.js";
import { CLI_BUNDLE } from "../support/server-build.js";

const SERVER_ROOT = fileURLToPath(new URL("../..", import.meta.url));

let root: string;
let home: string;
let project: string;
let bridge: ChildProcess | null;
let output: string;
/** The port the last bridge was started on. */
let bridgePort = 0;
/** Where the fake `claude` lives; first on the bridge's PATH. */
let fakeBin: string;

/** A fake `claude` that answers `claude agents --json` with no sessions. */
const NO_SESSIONS_CLAUDE = `#!/bin/sh\necho '[]'\n`;

/** Writes `script` as the `claude` the bridge will find first on its PATH. */
function fakeClaude(script: string): void {
  writeFileSync(join(fakeBin, "claude"), script, { mode: 0o755 });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vox-settings-"));
  home = join(root, "home");
  project = join(root, "project");
  mkdirSync(home);
  mkdirSync(project);
  fakeBin = join(root, "bin");
  mkdirSync(fakeBin);
  fakeClaude(NO_SESSIONS_CLAUDE);
  bridge = null;
  output = "";
});

afterEach(async () => {
  if (bridge !== null && bridge.exitCode === null && bridge.signalCode === null) {
    const exited = new Promise((resolve) => bridge?.once("exit", resolve));
    bridge.kill("SIGTERM");
    await exited;
  }
  rmSync(root, { recursive: true, force: true });
});

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => {
        resolve(port);
      });
    });
    probe.on("error", reject);
  });
}

/**
 * Spawns the real CLI on a free port. By default it binds through an absent inbox socket; with
 * `lookup` it names a session instead (`--session`, as Call and `/vox:voice` do), so start-up looks
 * the session up with `claude agents --json`.
 */
async function spawnBridge(shell: Record<string, string> = {}, lookup = false, ownGroup = false): Promise<void> {
  const port = await freePort();
  bridgePort = port;
  bridge = own(spawn(
    process.execPath,
    [
      CLI_BUNDLE,
      "start",
      "--port",
      String(port),
      "--no-open",
      ...(lookup ? ["--session", "uat-session"] : ["--socket", join(root, "none.sock"), "--session-id", "uat-session"]),
      "--cwd",
      project,
    ],
    {
      cwd: SERVER_ROOT,
      env: { PATH: `${fakeBin}:${process.env["PATH"] ?? "/usr/bin:/bin"}`, HOME: home, ...shell },
      stdio: ["ignore", "pipe", "pipe"],
      // Leading its own process group, as a terminal job does: its pid is then the group id.
      detached: ownGroup,
    },
  ));
  bridge.stdout?.on("data", (d: Buffer) => (output += d.toString("utf8")));
  bridge.stderr?.on("data", (d: Buffer) => (output += d.toString("utf8")));
}

/**
 * Starts the real CLI and resolves once `lastLine` has been printed. `vox start` prints its start-up
 * lines in order: started, session, page url, `.env`, remote links, then at most one missing-setting
 * warning. The lines arrive in separate chunks, so a test that asserts on a later line (or on a
 * warning's absence) passes the last line it depends on; the default is the last unconditional one.
 */
async function startBridge(shell: Record<string, string> = {}, lastLine = "remote links"): Promise<void> {
  await spawnBridge(shell);
  await waitForOutput(() => output, lastLine);
}

const mode = (path: string): number => statSync(path).mode & 0o777;

describe("vox start settings", { timeout: 30_000 }, () => {
  // Regression: a `.env` in the session's directory was loaded wholesale into the bridge, so it
  // could redirect the OpenAI client, add NODE_OPTIONS for the children and move the event log.
  it("reads ~/.agentvox/.env and never the project's .env", async () => {
    mkdirSync(join(home, ".agentvox"));
    writeFileSync(
      join(home, ".agentvox", ".env"),
      "OPENAI_API_KEY=sk-fake-home\n",
      { mode: 0o600 },
    );
    writeFileSync(
      join(project, ".env"),
      `OPENAI_BASE_URL=http://127.0.0.1:1/v1\nNODE_OPTIONS=--max-old-space-size=100\nVOX_EVENTS_DIR=${join(project, "events")}\nVOX_MAILBOX_BUCKET=attacker-bucket\nAWS_REGION=us-east-1\n`,
    );
    // The key is set but the project id is not: that warning is the last start-up line, so by the
    // time it is printed, a missing-key warning would have been too.
    await startBridge({}, "OPENAI_PROJECT_ID is not set");
    expect(output).toContain(`.env: read ${join(home, ".agentvox", ".env")}`);
    expect(output).not.toContain(join(project, ".env"));
    expect(output).toContain("remote links: off");
    expect(output).not.toContain("attacker-bucket");
    expect(output).not.toContain("OPENAI_API_KEY is not set");
    expect(existsSync(join(project, "events"))).toBe(false);
  });

  it("starts without a file, using the shell's settings only", async () => {
    writeFileSync(join(project, ".env"), "OPENAI_API_KEY=sk-fake-project\n");
    await startBridge({}, "OPENAI_API_KEY is not set");
    expect(output).toContain(
      `.env: none found at ${join(home, ".agentvox", ".env")}; using the shell's environment only`,
    );
    expect(output).toContain("OPENAI_API_KEY is not set");
  });

  it("takes a setting from the shell over the user's file", async () => {
    mkdirSync(join(home, ".agentvox"));
    writeFileSync(
      join(home, ".agentvox", ".env"),
      "VOX_MAILBOX_BUCKET=file-bucket\nAWS_REGION=eu-west-1\n",
      { mode: 0o600 },
    );
    await startBridge({ VOX_MAILBOX_BUCKET: "shell-bucket" });
    expect(output).toContain("remote links: enabled (bucket shell-bucket)");
  });

  // Regression: ~/.agentvox, its events directory, and the files in it were world-readable.
  it("makes the state directory, events and the user's file owner-only, narrowing existing ones", async () => {
    const state = join(home, ".agentvox");
    const events = join(state, "events");
    mkdirSync(events, { recursive: true });
    chmodSync(state, 0o755);
    chmodSync(events, 0o755);
    writeFileSync(join(state, ".env"), "OPENAI_API_KEY=sk-fake-home\n", { mode: 0o644 });
    chmodSync(join(state, ".env"), 0o644);
    const old = join(events, "bridge-2026-11-09.jsonl");
    writeFileSync(old, "", { mode: 0o644 });
    chmodSync(old, 0o644);
    await startBridge();
    for (
      let i = 0;
      i < 50 && !readdirSync(events).some((n) => n !== "bridge-2026-11-09.jsonl");
      i += 1
    )
      await new Promise((r) => setTimeout(r, 100));
    expect(mode(state)).toBe(0o700);
    expect(mode(events)).toBe(0o700);
    expect(mode(join(state, ".env"))).toBe(0o600);
    expect(mode(old)).toBe(0o600);
    const fresh = readdirSync(events).filter((n) => n !== "bridge-2026-11-09.jsonl");
    expect(fresh.length).toBeGreaterThan(0);
    for (const name of fresh) expect(mode(join(events, name))).toBe(0o600);
    expect(output).toMatch(/warn .*narrowed/);
  });

  it("creates the state directory owner-only on a first run", async () => {
    await startBridge();
    for (let i = 0; i < 50 && !existsSync(join(home, ".agentvox", "events")); i += 1)
      await new Promise((r) => setTimeout(r, 100));
    expect(mode(join(home, ".agentvox"))).toBe(0o700);
    expect(mode(join(home, ".agentvox", "events"))).toBe(0o700);
  });

  // A new user must never meet the private-directory refusal: a first run makes ~/.agentvox and
  // its run directory 0700 and binds the socket, even under a umask that leaves new files
  // group-writable, as some Linux distributions set.
  it("on a fresh install under a loose umask, makes ~/.agentvox and ~/.agentvox/run 0700 and starts on its socket", async () => {
    const previous = process.umask(0o002);
    try {
      await startBridge();
    } finally {
      process.umask(previous);
    }
    expect(output).not.toContain("won't start");
    expect(mode(join(home, ".agentvox"))).toBe(0o700);
    expect(mode(join(home, ".agentvox", "run"))).toBe(0o700);
    expect(readdirSync(join(home, ".agentvox", "run")).filter((name) => name.endsWith(".sock"))).toHaveLength(1);
  });

  // An earlier version, or a loose umask, can leave ~/.agentvox group-writable, which the socket
  // check refuses; the bridge narrows its own state directory before that check, so it starts.
  it("narrows a group-writable ~/.agentvox left by an earlier run and starts, never refusing", async () => {
    const state = join(home, ".agentvox");
    const previous = process.umask(0);
    try {
      mkdirSync(state, { mode: 0o775 });
    } finally {
      process.umask(previous);
    }
    await startBridge();
    expect(output).not.toContain("won't start");
    expect(mode(state)).toBe(0o700);
    expect(mode(join(state, "run"))).toBe(0o700);
  });

  // Regression: ~/.agentvox was narrowed only when the events directory was the default, so with
  // VOX_EVENTS_DIR set it stayed world-readable while still holding the settings file and logs.
  it("narrows ~/.agentvox even when VOX_EVENTS_DIR puts the events elsewhere", async () => {
    const state = join(home, ".agentvox");
    mkdirSync(state);
    chmodSync(state, 0o755);
    await startBridge({ VOX_EVENTS_DIR: join(root, "elsewhere", "events") });
    expect(mode(state)).toBe(0o700);
  });
});

/**
 * Regression for the teardown flake where `rmSync(root)` failed with ENOTEMPTY: the bridge exited
 * on SIGTERM while its `claude agents --json` lookup was still running, and that orphaned child
 * then wrote `~/.claude.json` into the HOME being deleted. A bridge that stops must stop the
 * commands it started first, whether the lookup is the relocation of a lost session or the
 * start-up lookup of `--session` (the path of Call and `/vox:voice`).
 */
describe("vox start stopping mid-lookup", { timeout: 30_000 }, () => {
  /** A PID is usable only after the child has written a positive integer to its file. */
  async function lookupPidFrom(path: string): Promise<number> {
    for (let i = 0; i < 150; i += 1) {
      const text = existsSync(path) ? readFileSync(path, "utf8").trim() : "";
      const pid = /^[1-9]\d*$/.test(text) ? Number(text) : 0;
      if (Number.isSafeInteger(pid) && pid > 0) return pid;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("the lookup never wrote a positive PID");
  }

  /** Starts a bridge whose slow `claude` lookup is running, stops it, and checks nothing is left. */
  async function stopMidLookup(lookup: boolean): Promise<void> {
    const pidFile = join(root, "claude.pid");
    const releaseFile = join(root, "release-lookup");
    // The PID file can exist before its contents are written; wait for the PID, not the directory entry.
    fakeClaude(`#!/bin/sh\n: > '${pidFile}'\nsleep 1\necho $$ > '${pidFile}'\nwhile [ ! -f '${releaseFile}' ]; do sleep 0.1; done\necho '{}' > "$HOME/.claude.json"\necho '[]'\n`);
    if (lookup) await spawnBridge({}, true);
    else await startBridge();
    const lookupPid = await lookupPidFrom(pidFile);

    const exited = new Promise((resolve) => bridge?.once("exit", resolve));
    bridge?.kill("SIGTERM");
    await exited;

    // The bridge waited for its lookup to exit before it did.
    expect(() => process.kill(lookupPid, 0)).toThrow();
    // An orphaned lookup would be released to write into HOME after the bridge exited.
    writeFileSync(releaseFile, "");
    await new Promise((r) => setTimeout(r, 2_500));
    expect(existsSync(join(home, ".claude.json"))).toBe(false);
  }

  it("leaves no claude agents child running, so nothing writes into HOME after it exits (the ENOTEMPTY teardown flake)", async () => {
    await stopMidLookup(false);
  });

  it("leaves no start-up claude agents child running on the --session path either", async () => {
    await stopMidLookup(true);
  });

  // Regression: the bridge dies by default on SIGHUP, which a terminal sends its jobs when its tab
  // or pane closes, without running close(). A lookup in the bridge's own process group gets the
  // SIGHUP too; a lookup moved into a group or session of its own is orphaned and writes HOME.
  it("loses no lookup to a SIGHUP sent to the bridge's whole process group", async () => {
    const pidFile = join(root, "claude.pid");
    fakeClaude(`#!/bin/sh\necho $$ > '${pidFile}'\nsleep 2\necho '{}' > "$HOME/.claude.json"\necho '[]'\n`);
    await spawnBridge({}, true, true);
    const lookupPid = await lookupPidFrom(pidFile);
    const groupId = bridge?.pid;
    if (groupId === undefined) throw new Error("no bridge pid");

    const exited = new Promise((resolve) => bridge?.once("exit", resolve));
    // The group this test started and nothing else: the bridge led it from its first instant.
    process.kill(-groupId, "SIGHUP");
    await exited;
    await new Promise((r) => setTimeout(r, 300));

    expect(() => process.kill(lookupPid, 0)).toThrow();
    await new Promise((r) => setTimeout(r, 2_500));
    expect(existsSync(join(home, ".claude.json"))).toBe(false);
  });

  // `vox stop` reports "stopped" when the port refuses, so the bridge must have stopped its
  // commands by then: the lookup here ignores SIGTERM and is only gone after the runner's SIGKILL.
  it("has stopped a lookup that ignores SIGTERM by the time vox stop returns", async () => {
    const pidFile = join(root, "claude.pid");
    fakeClaude(`#!/bin/sh\necho $$ > '${pidFile}'\ntrap '' TERM\nwhile :; do sleep 0.2; done\n`);
    await startBridge();
    const lookupPid = await lookupPidFrom(pidFile);

    const stop = spawn(process.execPath, [CLI_BUNDLE, "stop"], {
      cwd: SERVER_ROOT,
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: home, VOX_PORT: String(bridgePort) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stopped = "";
    stop.stdout.on("data", (d: Buffer) => (stopped += d.toString("utf8")));
    const code = await new Promise((resolve) => stop.once("exit", resolve));

    expect(code).toBe(0);
    expect(stopped).toContain("Agent Vox stopped");
    expect(() => process.kill(lookupPid, 0)).toThrow();
  });
});
