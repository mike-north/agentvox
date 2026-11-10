/**
 * Unit tests for `vox stop`'s client: how it reads the bridge's answers and how it waits for the
 * port to close. Expected texts are written from the stop contract.
 *
 * @see ../../contracts/src/bridge-stop.ts
 */
import { describe, expect, it } from "vitest";
import { parseStopArgs, stopBridge, StopUsageError } from "../src/stop-command.js";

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
  it("fails, naming the wait, when the port still accepts connections after the bridge agreed", async () => {
    const out = await stopBridge(7, false, {
      fetchImpl: json(200, { ok: true, outcome: "stopping" }),
      isListening: () => Promise.resolve(true),
      waitMs: 120,
    });
    expect(out.code).toBe(1);
    expect(out.stderr).toBe("vox: Agent Vox agreed to stop but is still listening on port 7 after 0.12 s\n");
  });

  it("waits until the port refuses, then reports stopped", async () => {
    let checks = 0;
    const out = await stopBridge(7, true, {
      fetchImpl: json(200, { ok: true, outcome: "stopping" }),
      isListening: () => Promise.resolve(++checks < 3),
      waitMs: 2_000,
    });
    expect(out).toEqual({ code: 0, stdout: "Agent Vox stopped (port 7).\n", stderr: "" });
    expect(checks).toBe(3);
  });

  it.each([
    ["connecting", "starting"],
    ["ending", "ending"],
    ["placed", "placed and waiting for its page"],
  ] as const)("words a %s call as %s", async (phase, words) => {
    const out = await stopBridge(7, false, {
      fetchImpl: json(409, { ok: false, outcome: "call-not-idle", phase, session: null }),
    });
    expect(out.stderr).toBe(`vox: a call is ${words}, so Agent Vox was not stopped. Run vox stop --hang-up to end the call and stop.\n`);
  });

  it("does not trust an answer that is not the stop contract", async () => {
    const out = await stopBridge(7, false, { fetchImpl: json(500, { error: "boom" }) });
    expect(out).toEqual({ code: 1, stdout: "", stderr: "vox: Agent Vox refused the request (HTTP 500)\n" });
  });
});
