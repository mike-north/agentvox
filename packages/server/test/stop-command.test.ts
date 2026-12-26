/**
 * Unit tests for `vox stop`'s client: how it reads the bridge's answers and how it waits for the
 * process to exit. Expected texts are written from the stop contract.
 *
 * @see ../../contracts/src/bridge-stop.ts
 */
import { describe, expect, it } from "vitest";
import { isRunning } from "../src/util/process-liveness.js";
import { parseStopArgs, stopBridge, StopUsageError, STOP_REQUEST_TIMEOUT_MS } from "../src/stop-command.js";
import { NOTICE_WAIT_CAP_MS } from "../src/shell/disposition.js";
import { CLOSE_TIMEOUT_MS } from "../src/openai/live-session.js";

const json = (status: number, body: unknown): typeof fetch => () =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));

describe("parseStopArgs", () => {
  it("reads --hang-up and --help", () => {
    expect(parseStopArgs([])).toEqual({ help: false, hangUp: false });
    expect(parseStopArgs(["--hang-up"])).toEqual({ help: false, hangUp: true });
    expect(parseStopArgs(["-h"])).toEqual({ help: true });
  });
  it("refuses unknown options and arguments", () => {
    expect(() => parseStopArgs(["--force"])).toThrow(StopUsageError);
    expect(() => parseStopArgs(["now"])).toThrow("stop: unexpected argument: now");
  });
});

describe("stopBridge", () => {
  it("outwaits every wait a graceful stop may make before it answers", () => {
    // A graceful stop may wait for speech (the call taking it and the closing notice share one cap),
    // then for Live to close; the client must outwait both or it reports a failed stop that succeeded.
    expect(STOP_REQUEST_TIMEOUT_MS).toBeGreaterThan(NOTICE_WAIT_CAP_MS + CLOSE_TIMEOUT_MS);
  });
  it("fails, naming the wait, when the process is still running after the bridge agreed", async () => {
    const out = await stopBridge(7, false, {
      fetchImpl: json(200, { ok: true, outcome: "stopping", pid: process.pid }),
      isListening: () => Promise.resolve(false),
      isRunning: () => true,
      waitMs: 120,
    });
    expect(out.code).toBe(1);
    expect(out.stderr).toBe("vox: Agent Vox agreed to stop but has not exited after 0.12 s\n");
  });

  it("waits until the process exits, then reports stopped", async () => {
    let checks = 0;
    const out = await stopBridge(7, true, {
      fetchImpl: json(200, { ok: true, outcome: "stopping", pid: process.pid }),
      isListening: () => Promise.resolve(false),
      isRunning: (pid) => {
        expect(pid).toBe(process.pid);
        return ++checks < 3;
      },
      waitMs: 2_000,
    });
    expect(out).toEqual({ code: 0, stdout: "Agent Vox stopped (port 7).\n", stderr: "" });
    expect(checks).toBe(3);
  });

  it("treats a reused accepting PID as exited", async () => {
    const out = await stopBridge(7, false, {
      fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ ok: true, outcome: "stopping", pid: process.pid }), {
        headers: { "x-agentvox-process-start": "original" },
      })),
      isListening: () => Promise.resolve(false),
      isRunning: (pid, identity) => isRunning(pid, identity, () => ({ state: "S", identity: "replacement" })),
      waitMs: 0,
    });
    expect(out.code).toBe(0);
  });

  it("treats a Darwin zombie as exited and a live process with unreadable state as running", () => {
    expect(isRunning(process.pid, "original", () => ({ state: "Z+", identity: "original" }))).toBe(false);
    expect(isRunning(process.pid, "original", () => undefined)).toBe(true);
  });

  it("bug #269: still reports stopped, with a note, when the caller may have missed the closing speech", async () => {
    const stopped = (unconfirmed: object) => stopBridge(7, true, {
      fetchImpl: json(200, { ok: true, outcome: "stopping", pid: process.pid, unconfirmed }),
      isListening: () => Promise.resolve(false),
      isRunning: () => false,
    });
    expect(await stopped({ notice: true, refusals: 0 })).toEqual({ code: 0, stdout: "Agent Vox stopped (port 7).\n",
      stderr: "vox: the caller may not have heard the notice saying what happened to the call's requests before the call was hung up.\n" });
    expect((await stopped({ notice: false, refusals: 1 })).stderr)
      .toBe("vox: the caller may not have heard 1 spoken request's refusal before the call was hung up.\n");
    expect((await stopped({ notice: true, refusals: 2 })).stderr)
      .toBe("vox: the caller may not have heard the notice saying what happened to the call's requests or 2 spoken requests' refusals before the call was hung up.\n");
    // Issue #321: held replies the stop could not confirm.
    expect((await stopped({ notice: false, refusals: 0, replies: 1 })).stderr)
      .toBe("vox: the caller may not have heard 1 reply before the call was hung up.\n");
    expect((await stopped({ notice: true, refusals: 1, replies: 2 })).stderr)
      .toBe("vox: the caller may not have heard 2 replies, the notice saying what happened to the call's requests or 1 spoken request's refusal before the call was hung up.\n");
  });

  it.each([
    ["connecting", "starting"],
    ["ending", "ending"],
    ["placed", "placed and waiting for its page"],
  ] as const)("words a %s call as %s", async (phase, words) => {
    const out = await stopBridge(7, false, {
      fetchImpl: json(409, { ok: false, outcome: "call-not-idle", phase, session: null }),
    });
    expect(out.stderr).toBe(`vox: a call is ${words}, so Agent Vox was not stopped. If the person on the call agrees to end it, run vox stop --hang-up.\n`);
  });

  it("makes --hang-up conditional on the person on the call agreeing, never an instruction", async () => {
    const out = await stopBridge(7, false, {
      fetchImpl: json(409, { ok: false, outcome: "call-not-idle", phase: "live", session: null }),
    });
    expect(out.stderr).toContain("If the person on the call agrees to end it, run vox stop --hang-up.");
    expect(out.stderr).not.toContain("Run vox stop --hang-up");
  });

  it("does not say not-running, and fails, when the connection is refused inside the sandbox", async () => {
    const refused = (): Promise<Response> => Promise.reject(new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }));
    const sandboxed = await stopBridge(7, false, { fetchImpl: refused, env: { SANDBOX_RUNTIME: "1" } });
    expect(sandboxed.code).toBe(1);
    expect(sandboxed.stdout).toBe("");
  });

  it("does not report success when the private socket is absent or stale", async () => {
    const refused = (): Promise<Response> => Promise.reject(new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }));
    const out = await stopBridge(7, false, { fetchImpl: refused, env: {} });

    expect(out).toEqual({
      code: 1,
      stdout: "",
      stderr: "vox: no reachable Agent Vox private bridge on port 7; an older TCP-only bridge may still be running.\n",
    });
  });

  it("does not report success when permission denies the stop request", async () => {
    const denied = (): Promise<Response> => Promise.reject(new TypeError("fetch failed", { cause: { code: "EACCES" } }));
    const out = await stopBridge(7, false, { fetchImpl: denied, env: {} });

    expect(out).toEqual({
      code: 1,
      stdout: "",
      stderr: "vox: Agent Vox's private socket on port 7 could not be reached (EACCES); it may still be running.\n",
    });
  });

  it("does not confirm a stop when permission denies the post-acknowledgment probe", async () => {
    const denied = Object.assign(new Error("permission denied"), { code: "EACCES" });
    const out = await stopBridge(7, false, {
      fetchImpl: json(200, { ok: true, outcome: "stopping" }),
      isListening: () => Promise.reject(denied),
    });

    expect(out).toEqual({
      code: 1,
      stdout: "",
      stderr: "vox: Agent Vox agreed to stop, but its private socket could not be checked (EACCES); it may still be running.\n",
    });
  });

  it("tells an older bridge's reader to check vox doctor for a call before the guarded kill", async () => {
    const out = await stopBridge(7, false, { fetchImpl: json(404, {}) });
    expect(out.stderr).toContain("only once vox doctor shows no call");
  });

  it("accepts an older bridge that names no process, once its socket is gone", async () => {
    const out = await stopBridge(7, false, {
      fetchImpl: json(200, { ok: true, outcome: "stopping" }),
      isListening: () => Promise.resolve(false),
    });
    expect(out).toEqual({ code: 0, stdout: "Agent Vox stopped (port 7).\n", stderr: "" });
  });

  it("does not trust an answer that is not the stop contract", async () => {
    const out = await stopBridge(7, false, { fetchImpl: json(500, { error: "boom" }) });
    expect(out).toEqual({ code: 1, stdout: "", stderr: "vox: Agent Vox refused the request (HTTP 500)\n" });
  });
});
