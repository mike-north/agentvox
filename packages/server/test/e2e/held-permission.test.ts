/**
 * Bug: `reply-overtaken` failed when a permission raised by a stray tool call held the re-offer
 * back for longer than the check waits. The bridge offers no reply while a permission is held, so
 * an unmet wait during a hold is confounded, not failed.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-10-call-test-loop.md
 */
import { describe, expect, it } from "vitest";
import { checkUnlessHeld, permissionHeldSince } from "../../e2e/harness/held-permission.js";
import { scenarioOutcome, type ScenarioOutcome } from "../../e2e/harness/report.js";
import type { Check } from "../../e2e/harness/scenario.js";
import type { LoggedEvent } from "../../src/observability/events.js";

function event(seq: number, kind: LoggedEvent["kind"], permission?: string): LoggedEvent {
  return { v: 1, ts: "2026-12-05T14:23:27.000Z", seq, run: "test", level: "info", src: "bridge", kind, msg: kind, data: {}, ...(permission === undefined ? {} : { permission }) };
}

/** The outcome of a scenario that reached its situation and then waited from after event `sinceSeq`. */
function outcome(events: readonly LoggedEvent[], sinceSeq: number, ok: boolean): ScenarioOutcome {
  const checks: Check[] = [{ name: "the situation under test", ok: true, evidence: "" }];
  checkUnlessHeld(
    {
      bridge: { events },
      check: (name, passed, evidence) => { checks.push({ name, ok: passed, evidence }); },
      noVerdict: (name, why, evidence) => { checks.push({ name, ok: false, evidence, noVerdict: why }); },
    },
    sinceSeq,
    "offered again",
    ok,
    "no re-offer within 45 s",
  );
  return scenarioOutcome(null, checks);
}

describe("a wait that a held permission can keep from being met", () => {
  it("is confounded when a permission was held after it began", () => {
    expect(outcome([event(1, "voice.said"), event(2, "permission.held", "p1")], 1, false)).toBe("CONFOUNDED");
  });

  it("is confounded when a hold that began before it was still open, or ended during it", () => {
    const held = event(1, "permission.held", "p1");
    expect(outcome([held, event(2, "voice.said")], 2, false)).toBe("CONFOUNDED");
    expect(outcome([held, event(2, "voice.said"), event(3, "permission.expired", "p1")], 2, false)).toBe("CONFOUNDED");
  });

  it("fails when no permission was held", () => {
    expect(outcome([event(1, "voice.said")], 1, false)).toBe("FAIL");
  });

  it.each(["permission.expired", "permission.resolved", "permission.withdrawn", "permission.released"] as const)("fails when the only hold had ended before it, by %s", (end) => {
    expect(outcome([event(1, "permission.held", "p1"), event(2, end, "p1")], 2, false)).toBe("FAIL");
  });

  it("does not take another permission's end for the end of an open hold", () => {
    const events = [event(1, "permission.held", "p1"), event(2, "permission.resolved", "p2")];
    expect(permissionHeldSince(events, 2)?.permission).toBe("p1");
  });

  it("passes when it was met, whatever was held", () => {
    expect(outcome([event(1, "permission.held", "p1")], 0, true)).toBe("PASS");
  });
});
