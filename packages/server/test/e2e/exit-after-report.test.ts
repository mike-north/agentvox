/**
 * The runner's exit after its report: a process that something still holds open names it and
 * exits with the run's code; a process with nothing left exits by itself, at once and silently.
 *
 * The regression: `pnpm e2e:call` once stayed up for over ten minutes after "3 of 3 scenarios
 * passed". A request still waiting for confirmation behind a busy turn when the call ended kept
 * renewing its confirmation window in the in-process bridge's delegation router, which the
 * bridge's `close()` does not cancel, until the session had been silent for ten minutes.
 *
 * @see https://nodejs.org/api/process.html#processgetactiveresourcesinfo
 * @see ../../../../docs/superpowers/specs/2026-11-10-call-test-loop.md
 */
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { describeHeld, exitAfterReport, type ExitDeps } from "../../e2e/harness/exit-after-report.js";
import { removeScratchDirs, scratchDir } from "./scratch-dirs.js";

afterAll(removeScratchDirs);

const SERVER = resolve(import.meta.dirname, "../..");
let moduleUrl: string;
let routerUrl: string;
let deliveryUrl: string;

// The child exercises real event-loop resources; sharing compiled inputs avoids a loader per child.
beforeAll(async () => {
  const dir = scratchDir("agentvox-e2e-exit-build-");
  await build({
    entryPoints: { exit: join(SERVER, "e2e/harness/exit-after-report.ts"), router: join(SERVER, "src/core/delegation-router.ts"), delivery: join(SERVER, "test/support/adapter-delivery.ts") },
    outdir: dir, outExtension: { ".js": ".mjs" }, bundle: true, platform: "node", format: "esm", target: "node24", logLevel: "silent",
  });
  moduleUrl = pathToFileURL(join(dir, "exit.mjs")).href;
  routerUrl = pathToFileURL(join(dir, "router.mjs")).href;
  deliveryUrl = pathToFileURL(join(dir, "delivery.mjs")).href;
});

/** How a child ended: its exit code (null when the test had to kill it), its stderr and how long it took. */
interface Ended {
  readonly code: number | null;
  readonly stderr: string;
  readonly ms: number;
  readonly killed: boolean;
}

/**
 * Runs `body` as an ES module in a fresh node against the compiled bridge source,
 * after importing the exit; kills it if it is still up after `limitMs`.
 */
function runChild(body: string, limitMs = 20_000): Promise<Ended> {
  const dir = scratchDir("agentvox-e2e-exit-");
  const file = join(dir, "child.mjs");
  writeFileSync(file, `import { exitAfterReport } from ${JSON.stringify(moduleUrl)};\n${body}\n`);
  const started = performance.now();
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [file], { cwd: SERVER, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    let killed = false;
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const kill = setTimeout(() => {
      killed = true;
      child.kill("SIGKILL");
    }, limitMs);
    child.on("exit", (code) => {
      clearTimeout(kill);
      resolveRun({ code, stderr, ms: performance.now() - started, killed });
    });
  });
}

/**
 * A child that leaves the bridge's delegation router as a call ending mid-turn does: the session
 * busy in a turn, a request handed over behind it and never confirmed, the call over. Real
 * timers, a 200 ms confirmation window and the default ten-minute busy-silence bound. `then` runs
 * once the router is in that state.
 */
function routerLeftMidTurn(then: string): string {
  return `
    import { DelegationRouter } from ${JSON.stringify(routerUrl)};
    import { adapterDelivery, unboundAgent } from ${JSON.stringify(deliveryUrl)};
    const agent = {
      ...adapterDelivery(),
      post: () => Promise.resolve(), postMessage: () => Promise.resolve(), withdraw: () => true,
      interrupt: () => Promise.resolve(false), events: { subscribe: () => () => undefined },
      answerPermission: () => false, close: () => undefined,
      describe: () => ({ platform: "claude-code", session: { id: "s1", label: "test", cwd: null, reachable: true, activitySeen: true }, capabilities: { interrupt: false, permissionsByVoice: true } }),
    };
    const router = new DelegationRouter({ ...unboundAgent,
      agent: () => agent, sendVoice: () => true, hangUp: () => Promise.resolve(), ui: () => undefined,
      deliveryConfirmMs: 200, pickCodeword: () => "maple",
    });
    router.onVoiceStarted(Date.now(), null);
    router.onAgentEvent({ kind: "turn.started", requestId: null });
    router.onInputTranscript({ type: "session.input_transcript.delta", event_id: "in_1", delta: "list the files", start_ms: 100, end_ms: 600 });
    await router.onDelegation({ type: "session.delegation.created", event_id: "ev_1", offset_ms: 700, delegation: { id: "d_1", target: "client", type: "delegation" } });
    router.onVoiceEnded();
    ${then}
  `;
}

describe("the runner's exit after its report", () => {
  it("names what still holds the process and exits with the run's code", async () => {
    const ended = await runChild(`
      import { createServer } from "node:net";
      createServer().listen(0, "127.0.0.1", () => { process.exitCode = 1; exitAfterReport(1, 300); });
    `);
    expect(ended.code).toBe(1);
    expect(ended.stderr).toContain("1 TCPServerWrap");
    expect(ended.stderr).toContain("exiting with 1");
  });

  it("ends a run whose bridge left a request waiting behind a busy turn (regression: a run that never exited)", async () => {
    // Outlast the 200 ms confirmation window so the renewed timer is the resource being reported.
    const ended = await runChild(routerLeftMidTurn("process.exitCode = 0; exitAfterReport(0, 300);"));
    expect(ended.killed).toBe(false);
    expect(ended.code).toBe(0);
    // The router's renewed window is the timer; other process resources may be listed too.
    expect(ended.stderr).toMatch(/the run is over, but (?:.*, )?\d+ Timeout(?:, .*)? still held the process 0\.3 s after its report; exiting with 0/);
  });

  it("is what ends that run: without it, the router's renewed window keeps the process up", async () => {
    const ended = await runChild(routerLeftMidTurn(""), 4000);
    expect(ended.killed).toBe(true);
  });

  it("lets a process with nothing left exit by itself, at once and without a message", async () => {
    const ended = await runChild(`process.exitCode = 0; exitAfterReport(0, 15000);`);
    expect(ended.code).toBe(0);
    expect(ended.stderr).toBe("");
    // Far below the 15 s grace: the armed exit does not keep the process up.
    expect(ended.ms).toBeLessThan(10_000);
  });

  it("exits with the code it was given, not a default", () => {
    const exits: number[] = [];
    const lines: string[] = [];
    let armed: (() => void) | null = null;
    const deps: ExitDeps = {
      resources: () => ["UDPWrap", "UDPWrap", "Timeout", "ProcessWrap"],
      write: (line) => lines.push(line),
      exit: (code) => exits.push(code),
      later: (run) => {
        armed = run;
      },
    };
    exitAfterReport(2, 10_000, deps);
    expect(exits).toEqual([]);
    (armed as (() => void) | null)?.();
    expect(exits).toEqual([2]);
    expect(lines[0]).toContain("2 UDPWrap, 1 Timeout, 1 ProcessWrap still held the process 10 s after its report");
  });

  it("counts each kind of resource, in the order first seen", () => {
    expect(describeHeld(["UDPWrap", "Timeout", "UDPWrap", "PipeWrap"])).toBe("2 UDPWrap, 1 Timeout, 1 PipeWrap");
    expect(describeHeld([])).toBe("");
  });
});
