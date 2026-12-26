/**
 * Bug: `reply-overtaken` failed when a permission raised by a stray tool call held the re-offer
 * back for longer than the check waits. The bridge offers no reply while a permission is held, so
 * an unmet wait during a hold is confounded, not failed.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-10-call-test-loop.md
 */
import { describe, expect, it } from "vitest";
import { checkUnlessHeld, permissionHeldAt } from "../../e2e/harness/held-permission.js";
import { scenarioOutcome, type ScenarioOutcome } from "../../e2e/harness/report.js";
import type { Check } from "../../e2e/harness/scenario.js";
import type { LoggedEvent } from "../../src/observability/events.js";

/** The wait under test ends here; the bridge's events carry times relative to it. */
const DEADLINE = Date.parse("2026-12-05T14:24:12.000Z");

function event(seq: number, kind: LoggedEvent["kind"], permission?: string, msBeforeDeadline = 45_000): LoggedEvent {
  return { v: 1, ts: new Date(DEADLINE - msBeforeDeadline).toISOString(), seq, run: "test", level: "info", src: "bridge", kind, msg: kind, data: {}, ...(permission === undefined ? {} : { permission }) };
}

/** The outcome of a scenario that reached its situation and whose wait then ended at the deadline. */
function outcome(events: readonly LoggedEvent[], ok: boolean): ScenarioOutcome {
  const checks: Check[] = [{ name: "the situation under test", ok: true, evidence: "" }];
  checkUnlessHeld(
    {
      bridge: { events },
      check: (name, passed, evidence) => { checks.push({ name, ok: passed, evidence }); },
      noVerdict: (name, why, evidence) => { checks.push({ name, ok: false, evidence, noVerdict: why }); },
    },
    "offered again",
    ok,
    "no re-offer within 45 s",
    DEADLINE,
  );
  return scenarioOutcome(null, checks);
}

describe("a wait that a held permission can keep from being met", () => {
  const held = event(1, "permission.held", "p1");

  it("is confounded when a permission was still held at its end", () => {
    expect(outcome([held], false)).toBe("CONFOUNDED");
  });

  it("is confounded when the hold ended too late for the bridge to act", () => {
    expect(outcome([held, event(2, "permission.expired", "p1", 1_000)], false)).toBe("CONFOUNDED");
  });

  it("fails when no permission was held", () => {
    expect(outcome([event(1, "voice.said")], false)).toBe("FAIL");
  });

  it.each(["permission.expired", "permission.resolved", "permission.withdrawn", "permission.released"] as const)("fails when the only hold had ended with time to spare, by %s", (end) => {
    expect(outcome([held, event(2, end, "p1", 40_000)], false)).toBe("FAIL");
  });

  it("does not take another permission's end for the end of an open hold", () => {
    expect(permissionHeldAt([held, event(2, "permission.resolved", "p2", 40_000)], DEADLINE)?.permission).toBe("p1");
  });

  it("passes when it was met, whatever was held", () => {
    expect(outcome([held], true)).toBe("PASS");
  });
});
