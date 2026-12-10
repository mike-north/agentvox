/**
 * The call loop's shell-agent pieces, checked without a call: the scripted agent drives a real
 * run bridge through the checkout's `vox`, the checkout's stop command exits that bridge (which the
 * runner's own close then finds closed), `vox say`'s printed lines read back into outcomes, a
 * command's failing exit is evidence rather than an exception, and the stand-in's refusing
 * sideband looks not open to the bridge without having closed.
 *
 * @see ../../../../docs/superpowers/specs/2026-12-02-shell-agent-sessions.md
 * @see ../../../../docs/superpowers/specs/2026-11-10-call-test-loop.md
 */
import { resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { SAY_OUTCOMES, SAY_RESULT_TEXT } from "@agtvox/contracts";
import { startBridge } from "../../e2e/harness/bridge.js";
import { stopRunBridge } from "../../e2e/harness/bridge-stop.js";
import { makeBridgeHome, removeBridgeHome } from "../../e2e/harness/bridge-home.js";
import { runVoxFor, sayOutcomeOf, ShellAgent } from "../../e2e/harness/shell-agent.js";
import { execOutcome, freePort } from "../../e2e/harness/system.js";
import { StandInSideband, VoiceStandIn } from "../../e2e/harness/voice-stand-in.js";
import { removeScratchDirs, scratchDir } from "./scratch-dirs.js";

const CHECKOUT = resolve(import.meta.dirname, "../../../..");
const homes: string[] = [];

afterAll(() => {
  for (const home of homes) removeBridgeHome(home);
  removeScratchDirs();
});

async function runBridge() {
  const home = makeBridgeHome();
  homes.push(home);
  const port = await freePort();
  const bridge = await startBridge({ checkout: CHECKOUT, port, eventsDir: scratchDir("agentvox-e2e-events-"), home, liveSessionDeps: new VoiceStandIn().deps });
  return { bridge, home, vox: runVoxFor(CHECKOUT, home, port, { ...process.env, CLAUDECODE: "1" }) };
}

describe("the scripted shell agent", () => {
  it("binds a shell session on the run's bridge, finds no request, and ends it, with Claude Code markers stripped", async () => {
    const { bridge, vox } = await runBridge();
    try {
      const agent = await ShellAgent.start(vox);
      expect(agent.sessionId).toMatch(/^[0-9a-f-]{36}$/);
      expect(await agent.listen(0)).toBeNull();
      const ended = await agent.end();
      expect(ended).toMatchObject({ code: 0, stdout: "Shell session ended.\n" });
    } finally {
      await bridge.close();
    }
  }, 60_000);

  it("stops the run's bridge with the checkout's stop command, as a person does, and the runner's close then finds it closed", async () => {
    const { bridge, home } = await runBridge();
    expect(bridge.exitedOnStop).toBe(false);
    const stopped = await stopRunBridge(CHECKOUT, bridge, home, false);
    expect(stopped.code).toBe(0);
    expect(stopped.stdout).toContain("Agent Vox stopped");
    expect(stopped.stderr).toBe("");
    expect(bridge.exitedOnStop).toBe(true);
    expect(bridge.closed).toBe(true);
    await expect(bridge.close()).resolves.toBeUndefined();
  }, 60_000);
});

describe("reading vox say's result", () => {
  it("maps every result line the bridge's outcomes print back to its outcome", () => {
    for (const outcome of SAY_OUTCOMES) expect(sayOutcomeOf(`${SAY_RESULT_TEXT[outcome]}\n`)).toBe(outcome);
  });

  it("is null for a line no outcome prints", () => {
    expect(sayOutcomeOf("vox: something else went wrong\n")).toBeNull();
  });
});

describe("a command's outcome", () => {
  it("is its exit status and both outputs, even when it fails", async () => {
    const out = await execOutcome(process.execPath, ["-e", "process.stdout.write('out'); process.stderr.write('err'); process.exit(3)"]);
    expect(out).toEqual({ code: 3, stdout: "out", stderr: "err" });
  });
});

describe("the stand-in's refusing sideband", () => {
  it("looks not open to the bridge while refusing, records what it was handed as lost, and has not closed", () => {
    const delivered: string[] = [];
    const lost: string[] = [];
    let closes = 0;
    const sideband = new StandInSideband((e) => delivered.push(e.type), (e) => lost.push(e.type));
    sideband.on("close", () => {
      closes += 1;
    });
    sideband.refusing = true;
    expect(sideband.isOpen).toBe(false);
    sideband.send({ type: "session.commentary.append", content: "x", event_id: "e1" } as never);
    expect(delivered).toEqual([]);
    expect(lost).toEqual(["session.commentary.append"]);
    sideband.refusing = false;
    expect(sideband.isOpen).toBe(true);
    sideband.send({ type: "session.commentary.append", content: "y", event_id: "e2" } as never);
    expect(delivered).toEqual(["session.commentary.append"]);
    expect(closes).toBe(0);
    sideband.close();
    expect(closes).toBe(1);
    expect(sideband.isOpen).toBe(false);
  });
});
