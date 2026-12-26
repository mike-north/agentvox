/**
 * Regression for the orphaned UAT bridge: a `vox start --port <free> --no-open --socket
 * …/absent.sock --session-id uat-session` left listening for hours, re-parented to launchd, after
 * a test run. A test that starts a bridge and stops it only in its own `finally` loses it when the
 * test times out (the body is abandoned, then the pool stops the worker with SIGTERM, which skips
 * all cleanup) and when the runner is interrupted or killed.
 *
 * Each case runs a fixture test that holds a real bridge in a separate vitest process
 * (`test/fixtures/owned-children`), ends that run the way the orphan's run ended, and checks that
 * neither the bridge, found by pid and by the marker on its command line, nor the worker that
 * started it is still running afterwards.
 *
 * @see https://github.com/tinylibs/tinypool (a process worker's `terminate`: SIGTERM, then SIGKILL after 1 s)
 * @see https://nodejs.org/api/process.html#signal-events (no `exit` event on a default-handled signal)
 * @see https://nodejs.org/api/process.html#event-disconnect
 */
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { isRunning, readProcess } from "../../src/util/process-liveness.js";
import { own, ownPidFile, reapOwnedChildren, stopUnownedBridges } from "./owned-children.js";

const VITEST = join(dirname(createRequire(import.meta.url).resolve("vitest/package.json")), "vitest.mjs");
const FIXTURE_CONFIG = fileURLToPath(new URL("../fixtures/owned-children/vitest.config.ts", import.meta.url));

/** How long a stopped process is given to go before it counts as having outlived the run. */
const GONE_WITHIN_MS = 5_000;

const deniedStatPath = vi.hoisted(() => ({ value: "" }));
vi.mock(import("node:fs"), async (importOriginal) => {
  const fs = await importOriginal();
  return {
    ...fs,
    readFileSync: ((...args: Parameters<typeof fs.readFileSync>) => {
      if (deniedStatPath.value !== "" && args[0] === deniedStatPath.value) throw Object.assign(new Error("uninspectable process"), { code: "EACCES" });
      return fs.readFileSync(...args);
    }) as typeof fs.readFileSync,
  };
});

/** A port the OS reports free right now. */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  await new Promise<void>((resolve) => probe.close(() => { resolve(); }));
  if (address === null || typeof address === "string") throw new Error("no port");
  return address.port;
}

/**
 * The pids of running processes whose command line holds `marker`. `pgrep` lists only (and the
 * test sandbox refuses the setuid `ps`); it exits 1, with no output, when nothing matches.
 */
function processesMarked(marker: string): number[] {
  const found = spawnSync("pgrep", ["-f", marker], { encoding: "utf8" });
  if (found.error !== undefined) throw found.error;
  return found.stdout
    .split("\n")
    .filter((line) => line !== "")
    .map(Number);
}

/** Resolves once none of `pids` is running, or after `ms`; resolves to the ones still running. */
async function stillRunningAfter(pids: readonly number[], ms: number): Promise<number[]> {
  const deadline = Date.now() + ms;
  while (pids.some((pid) => isRunning(pid)) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  return pids.filter((pid) => isRunning(pid));
}

it.skipIf(process.platform !== "linux")("bug: procfs denial hides a live owned-process survivor", async () => {
  deniedStatPath.value = `/proc/${String(process.pid)}/stat`;
  try {
    expect(await stillRunningAfter([process.pid], 0)).toEqual([process.pid]);
  } finally {
    deniedStatPath.value = "";
  }
});

it.skipIf(process.platform !== "linux")("recognizes an exited child while its parent delays reaping", async () => {
  const release = join(mkdtempSync(join(tmpdir(), "vox-reap-")), "release");
  const parent = own(spawn(process.execPath, ["-e", `
    const { existsSync } = require("node:fs");
    const { spawn } = require("node:child_process");
    const child = spawn(process.execPath, ["-e", ""]);
    process.stdout.write(String(child.pid));
    const gate = new Int32Array(new SharedArrayBuffer(4));
    const deadline = performance.now() + 10_000;
    while (!existsSync(process.argv[1]) && performance.now() < deadline) Atomics.wait(gate, 0, 0, 20);
  `, release], { stdio: ["ignore", "pipe", "inherit"] }));
  const exited = once(parent, "close");
  try {
    const [stdout] = await once(parent.stdout, "data") as [Buffer];
    const pid = Number(stdout.toString());
    await expect.poll(() => readProcess(pid)?.state, { timeout: 3000 }).toBe("Z");
    expect(process.kill(pid, 0)).toBe(true);
    expect(isRunning(pid)).toBe(false);
  } finally {
    writeFileSync(release, "");
    await exited;
  }
});

/** How the fixture's run is ended once its bridge serves. */
type Ending = { kind: "timeout" } | { kind: "signal"; signal: NodeJS.Signals };

/**
 * Runs the fixture until its bridge serves, ends the run as `ending` says, and resolves to what
 * outlived it: the bridge (by pid and by marker) and the worker that started it.
 */
async function survivorsOf(ending: Ending): Promise<{ bridge: number[]; marked: number[]; worker: number[] }> {
  const work = mkdtempSync(join(tmpdir(), "vox-owned-"));
  const ready = join(work, "ready.json");
  const marker = mkdtempSync(join(tmpdir(), "vox-owned-marker-"));
  const run = spawn(process.execPath, [VITEST, "run", "--config", FIXTURE_CONFIG], {
    env: {
      ...process.env,
      FIXTURE_BRIDGE_PORT: String(await freePort()),
      FIXTURE_MARKER: marker,
      FIXTURE_READY: ready,
      // A timeout case ends a few seconds after the bridge serves; a signal case never times out.
      FIXTURE_TIMEOUT_MS: ending.kind === "timeout" ? "8000" : "120000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  run.stdout.on("data", (c: Buffer) => (output += c.toString("utf8")));
  run.stderr.on("data", (c: Buffer) => (output += c.toString("utf8")));
  const ended = new Promise<void>((resolve) => run.once("close", () => { resolve(); }));
  let pids: { bridge: number; worker: number } | undefined;
  try {
    for (let i = 0; i < 400 && !existsSync(ready) && run.exitCode === null; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!existsSync(ready)) throw new Error(`the fixture's bridge never served:\n${output}`);
    pids = JSON.parse(readFileSync(ready, "utf8")) as { bridge: number; worker: number };
    if (ending.kind === "signal") run.kill(ending.signal);
    await ended;
    return {
      bridge: await stillRunningAfter([pids.bridge], GONE_WITHIN_MS),
      marked: processesMarked(marker),
      worker: await stillRunningAfter([pids.worker], GONE_WITHIN_MS),
    };
  } finally {
    // Leave nothing behind even when the reaper failed: only the processes this case started,
    // the bridge re-checked by its marker so a reused pid is never signalled.
    if (run.exitCode === null && run.signalCode === null) run.kill("SIGKILL");
    for (const pid of processesMarked(marker)) process.kill(pid, "SIGKILL");
    if (pids !== undefined && isRunning(pids.worker)) process.kill(pids.worker, "SIGKILL");
  }
}

// Each case starts a vitest run and a bridge, then waits for both to go.
describe("a bridge a test started (the orphaned UAT bridge)", { timeout: 60_000 }, () => {
  it("does not outlive a test that times out before its finally runs", async () => {
    expect(await survivorsOf({ kind: "timeout" })).toEqual({ bridge: [], marked: [], worker: [] });
  });

  it.each(["SIGINT", "SIGTERM", "SIGKILL"] as const)("does not outlive a runner stopped by %s mid-test", async (signal) => {
    expect(await survivorsOf({ kind: "signal", signal })).toEqual({ bridge: [], marked: [], worker: [] });
  });
});

/** A node child that stays up until signalled; `argv` ends up on its command line. */
function idleChild(argv: readonly string[], ignoreTerm = false) {
  const body = `${ignoreTerm ? 'process.on("SIGTERM", () => undefined);' : ""} setInterval(() => undefined, 1000); process.stdout.write("up");`;
  return spawn(process.execPath, ["-e", body, ...argv], { stdio: ["ignore", "pipe", "ignore"] });
}

/** Resolves once `child` has printed that it is up. */
function up(child: ReturnType<typeof idleChild>): Promise<void> {
  return new Promise((resolve) => child.stdout.once("data", () => { resolve(); }));
}

describe("the worker's reaper", () => {
  it("stops an owned child that ignores SIGTERM, with SIGKILL after the grace", async () => {
    const child = own(idleChild([], true));
    await up(child);
    const exited = new Promise((resolve) => child.once("exit", (_code, signal) => { resolve(signal); }));

    await reapOwnedChildren(200);

    expect(await exited).toBe("SIGKILL");
  });

  it("stops a process known only by its pid file", async () => {
    const child = idleChild([]);
    await up(child);
    const pidFile = join(mkdtempSync(join(tmpdir(), "vox-owned-pid-")), "bridge.pid");
    writeFileSync(pidFile, `${String(child.pid)}\n`);
    ownPidFile(pidFile);
    const exited = new Promise((resolve) => child.once("exit", (_code, signal) => { resolve(signal); }));

    await reapOwnedChildren();

    expect(await exited).toBe("SIGTERM");
  });

  it("stops a bridge it was never told about, and leaves the worker's other children alone", async () => {
    const bridge = idleChild(["/x/dist/cli.js", "start", "--port", "1"]);
    // Not a vox command line: a start of some other program.
    const other = idleChild(["/x/dist/worker.js", "start"]);
    try {
      await Promise.all([up(bridge), up(other)]);
      const exited = new Promise((resolve) => bridge.once("exit", (_code, signal) => { resolve(signal); }));

      expect(stopUnownedBridges()).toEqual([bridge.pid]);
      expect(await exited).toBe("SIGKILL");
      expect(other.exitCode).toBeNull();
    } finally {
      other.kill("SIGKILL");
    }
  });
});
