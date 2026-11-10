/**
 * How a scenario's call ends: a scenario's hang-up after Tier B's call cap, or after the call is
 * otherwise over, returns at once, and the cap's end is reported as the cap.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-10-call-test-loop.md
 */
import { describe, expect, it } from "vitest";
import { CallCap, callHasEnded, hangUp, type HangUpSteps } from "../../e2e/harness/call-end.js";
import { renderReport, type ScenarioResult } from "../../e2e/harness/report.js";
import type { LoggedEvent } from "../../src/observability/events.js";

type Kind = Pick<LoggedEvent, "kind">;

/** The kinds the bridge logs when the call is over. */
const END_KINDS: readonly LoggedEvent["kind"][] = ["call.ended", "voice.ended", "voice.closed"];

/** Steps that record what the hang-up did; End stays disabled, as the page keeps it once a call is over. */
function steps(events: readonly Kind[], capReached = false): { steps: HangUpSteps; did: string[] } {
  const did: string[] = [];
  return {
    did,
    steps: {
      events,
      capReached: () => capReached,
      pressEnd: () => {
        did.push("press End");
        return Promise.reject(new Error("page: timed out waiting for the End button"));
      },
      waitForEnd: () => {
        did.push("wait for the end");
        return Promise.resolve();
      },
    },
  };
}

describe("a scenario's hang-up", () => {
  // Bug: when Tier B's call cap had already ended the call, the scenario's own hang-up waited 30 s
  // for an End button the page kept disabled, and the run was recorded as stopped early.
  it("returns at once, pressing nothing, once the cap has hung the call up", async () => {
    const { steps: s, did } = steps([{ kind: "voice.ready" }], true);
    await expect(hangUp(s)).resolves.toBe("already over");
    expect(did).toEqual([]);
  });

  it.each(END_KINDS)("returns at once, pressing nothing, once the bridge has logged %s", async (kind) => {
    const { steps: s, did } = steps([{ kind: "voice.ready" }, { kind }]);
    await expect(hangUp(s)).resolves.toBe("already over");
    expect(did).toEqual([]);
  });

  it("presses End and waits for the end while the call is up", async () => {
    const did: string[] = [];
    const s: HangUpSteps = {
      events: [{ kind: "voice.ready" }, { kind: "voice.said" }],
      capReached: () => false,
      pressEnd: () => {
        did.push("press End");
        return Promise.resolve();
      },
      waitForEnd: () => {
        did.push("wait for the end");
        return Promise.resolve();
      },
    };
    await expect(hangUp(s)).resolves.toBe("hung up");
    expect(did).toEqual(["press End", "wait for the end"]);
  });

  it("does not take a call whose voice is merely quiet for an ended one", () => {
    expect(callHasEnded([{ kind: "voice.ready" }, { kind: "voice.said" }, { kind: "call.replaced" }])).toBe(false);
  });
});

describe("the call cap in the report", () => {
  const result = (capEnd: string | null): ScenarioResult => ({
    name: "s",
    summary: "",
    tier: "B",
    ok: true,
    durationMs: 1,
    checks: [{ name: "the reply was spoken", ok: true, evidence: "said" }],
    error: null,
    capEnd,
    notes: [],
    events: [],
    screenTail: "",
    audio: null,
  });

  it("says the cap ended the call, and not that the scenario stopped early", () => {
    const cap = new CallCap(90_000);
    expect(cap.reportLine()).toBeNull();
    cap.reach();
    const { markdown } = renderReport({ tier: "B", checkout: "/co", results: [result(cap.reportLine())] });
    expect(markdown).toContain("- [cap] the Tier B call cap (90 s) ended the call");
    expect(markdown).toContain("## s  PASS");
    expect(markdown).not.toContain("stopped early");
  });

  it("says nothing of the cap when it did not fire", () => {
    const { markdown } = renderReport({ tier: "B", checkout: "/co", results: [result(null)] });
    expect(markdown).not.toContain("[cap]");
  });
});
