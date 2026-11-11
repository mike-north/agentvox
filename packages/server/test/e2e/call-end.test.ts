/**
 * How a scenario's call ends: a scenario's hang-up after Tier B's call cap, or after the call is
 * otherwise over, returns at once; a call that dropped is a failure naming its reason; and the
 * cap's end is reported as the cap only once it has landed.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-10-call-test-loop.md
 */
import { describe, expect, it } from "vitest";
import {
  CallCap,
  callHasEnded,
  currentCall,
  dropCheck,
  findDrop,
  hangUp,
  type HangUpSteps,
} from "../../e2e/harness/call-end.js";
import { renderReport, type ScenarioResult } from "../../e2e/harness/report.js";
import type { LoggedEvent } from "../../src/observability/events.js";

type Kind = Pick<LoggedEvent, "kind" | "data">;

/** A bridge event of `kind` carrying `reason`, as the voice session's end events do. */
const ended = (kind: LoggedEvent["kind"], reason: string): Kind => ({ kind, data: { reason } });
/** The bridge's record of a hang-up the run made (`by` is who asked). */
const hungUp = (by: "terminal" | "page" | "agent" = "terminal"): Kind => ({
  kind: "call.ended",
  data: { by },
});
const other = (kind: LoggedEvent["kind"]): Kind => ({ kind, data: {} });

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
    const { steps: s, did } = steps([other("voice.ready")], true);
    await expect(hangUp(s)).resolves.toBe("already over");
    expect(did).toEqual([]);
  });

  it.each(END_KINDS)(
    "returns at once, pressing nothing, once the bridge has logged %s",
    async (kind) => {
      const { steps: s, did } = steps([
        other("voice.ready"),
        kind === "call.ended" ? hungUp() : ended(kind, "close_requested"),
      ]);
      await expect(hangUp(s)).resolves.toBe("already over");
      expect(did).toEqual([]);
    },
  );

  it("presses End and waits for the end while the call is up", async () => {
    const did: string[] = [];
    const s: HangUpSteps = {
      events: [other("voice.ready"), other("voice.said")],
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

  // Bug: a call that dropped after the scenario's last check (reason "disconnected") was taken for
  // a hang-up, so the scenario passed with only the note "the call was already over".
  it.each(["voice.ended", "voice.closed"] as const)(
    "fails, naming the reason, when the call dropped (%s disconnected)",
    async (kind) => {
      const { steps: s, did } = steps([other("voice.ready"), ended(kind, "disconnected")]);
      await expect(hangUp(s)).rejects.toThrow(/dropped.*disconnected/);
      expect(did).toEqual([]);
    },
  );

  it.each(["connection_lost", "expired", "some_new_reason"])(
    "fails when the call dropped with reason %s",
    async (reason) => {
      const { steps: s } = steps([other("voice.ready"), ended("voice.closed", reason)]);
      await expect(hangUp(s)).rejects.toThrow(reason);
    },
  );

  it("still passes when the call's own hang-up is followed by a late disconnect", async () => {
    const { steps: s } = steps([
      other("voice.ready"),
      hungUp("page"),
      ended("voice.ended", "disconnected"),
    ]);
    await expect(hangUp(s)).resolves.toBe("already over");
  });

  it("does not take a call whose voice is merely quiet for an ended one", () => {
    expect(callHasEnded([other("voice.ready"), other("voice.said"), other("call.replaced")])).toBe(
      false,
    );
  });
});

describe("a dropped call", () => {
  it("is found in the first voice end that no hang-up preceded, with its reason", () => {
    expect(findDrop([other("voice.ready"), ended("voice.ended", "disconnected")])).toBe(
      "disconnected",
    );
  });

  it("is not a close the user asked for (close_requested) or a hang-up the run made", () => {
    expect(findDrop([ended("voice.closed", "close_requested")])).toBeNull();
    expect(findDrop([hungUp("agent"), ended("voice.closed", "connection_lost")])).toBeNull();
  });

  it("is not the cap's end: the cap's hang-up logs call.ended, then the voice session closes", () => {
    expect(findDrop([other("voice.ready"), hungUp(), ended("voice.closed", "close_requested"), ended("voice.ended", "close_requested")])).toBeNull();
  });

  // Bug: once the cap fired, a drop logged before it was hidden.
  it("is still found when the cap fires after it", () => {
    const events = [other("voice.ready"), ended("voice.ended", "disconnected"), hungUp()];
    expect(findDrop(events)).toBe("disconnected");
    expect(dropCheck(events)?.evidence).toContain("disconnected");
  });

  // Bug: the log is read back from JSONL, and a voice end without a string reason passed.
  it.each([{}, null, undefined, { reason: 7 }, { reason: null }])("fails closed when a voice end carries %j", (data) => {
    for (const kind of ["voice.ended", "voice.closed"] as const) {
      expect(findDrop([{ kind, data }])).toBe("(missing)");
    }
  });

  it("adds one failed check to the run, naming the reason", () => {
    const check = dropCheck([other("voice.said"), ended("voice.closed", "connection_lost")]);
    expect(check).toMatchObject({ ok: false });
    expect(check?.evidence).toContain("connection_lost");
    expect(dropCheck([hungUp(), ended("voice.closed", "close_requested")])).toBeNull();
  });
});

// A scenario may place a second call after ending the first (as a lost page ends it, which the
// bridge logs as call.ended). Bug, before calls were judged one at a time: the first call's end
// made the second call's hang-up return at once, pressing nothing, and hid a drop in the second.
describe("a scenario that places a second call", () => {
  const firstCall: Kind[] = [other("voice.started"), other("voice.ready"), hungUp(), ended("voice.closed", "close_requested")];

  it("hangs the second call up, though the first one's end is logged", async () => {
    const did: string[] = [];
    const s: HangUpSteps = {
      events: [...firstCall, other("voice.started"), other("voice.ready")],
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

  it("finds a drop in the second call after the first call's hang-up", () => {
    expect(findDrop([...firstCall, other("voice.started"), ended("voice.ended", "disconnected")])).toBe("disconnected");
  });

  it("still takes a close after a call's own hang-up for the run's doing", () => {
    expect(findDrop([...firstCall, ended("voice.ended", "disconnected"), other("voice.started"), hungUp(), ended("voice.closed", "close_requested")])).toBeNull();
  });

  it("reads the latest call's events, or all of them before any call", () => {
    const second = [other("voice.started"), other("voice.ready")];
    expect(currentCall([...firstCall, ...second])).toEqual(second);
    expect(callHasEnded(currentCall([...firstCall, ...second]))).toBe(false);
    expect(currentCall([other("session.bound")])).toEqual([other("session.bound")]);
  });

  it("reports the cap's end only once the second call's end has landed", () => {
    const cap = new CallCap(90_000);
    cap.reach();
    expect(cap.reportLine([...firstCall, other("voice.started")])).toBeNull();
    expect(cap.reportLine([...firstCall, other("voice.started"), hungUp()])).toContain("ended the call");
  });
});

describe("the call cap in the report", () => {
  const result = (capEnd: string | null): ScenarioResult => ({
    name: "s",
    summary: "",
    tier: "B",
    outcome: "PASS",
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
    const landed = [other("voice.ready"), hungUp()];
    expect(cap.reportLine(landed)).toBeNull();
    cap.reach();
    const { markdown } = renderReport({
      tier: "B",
      checkout: "/co",
      results: [result(cap.reportLine(landed))],
    });
    expect(markdown).toContain("- [cap] the Tier B call cap (90 s) ended the call");
    expect(markdown).toContain("## s  PASS");
    expect(markdown).not.toContain("stopped early");
  });

  // Bug: the [cap] line was printed as soon as the cap fired, even when its hang-up had not landed.
  it("says nothing of the cap until its end has landed", () => {
    const cap = new CallCap(90_000);
    cap.reach();
    expect(cap.reportLine([other("voice.ready")])).toBeNull();
    expect(cap.reportLine([other("voice.ready"), hungUp()])).toContain("ended the call");
  });

  it("says nothing of the cap when it did not fire", () => {
    const { markdown } = renderReport({ tier: "B", checkout: "/co", results: [result(null)] });
    expect(markdown).not.toContain("[cap]");
  });
});
