/** A stale quote cannot judge product behavior until the scratch session produces a stale reply. */
import { describe, expect, it, vi } from "vitest";
import scenarios from "../../e2e/scenarios/quoted-phrase.js";
import { scenarioOutcome } from "../../e2e/harness/report.js";
import type { Check, ScenarioContext } from "../../e2e/harness/scenario.js";
import type { LoggedEvent } from "../../src/observability/events.js";

/** Records the scenario's real checks against a synthetic premise miss, without starting a call. */
async function missedPremise(reached = false): Promise<Check[]> {
  let seq = 0;
  const event = (kind: string, request: string) => ({ seq: ++seq, kind, request }) as LoggedEvent;
  const events = [event("request.handed-over", "A"), event("request.taken-up", "A"), event("request.handed-over", "B"), event("request.turn-ended", "A"), event("request.taken-up", "B"), event("tool.say.received", "B")];
  if (reached) {
    events.splice(3, 0, { seq: 3.5, kind: "tool.say.received", request: "A" } as LoggedEvent);
  }
  const checks: Check[] = [];
  const ctx = {
    startCall: () => Promise.resolve(), hangUp: () => Promise.resolve(), capReached: () => false,
    standIn: { waitForSpeech: () => Promise.resolve(), userSays: () => undefined, delegate: vi.fn().mockReturnValueOnce("A").mockReturnValueOnce("B"), record: { commands: [] } },
    session: { releaseSay: () => undefined }, bridge: { events },
    waitForEvent: (_what: string, match: (e: LoggedEvent) => boolean) => {
      const found = events.find(match);
      return found === undefined ? Promise.reject(new Error("missing event")) : Promise.resolve(found);
    },
    check: (name: string, ok: boolean, evidence: string) => checks.push({ name, ok, evidence }),
    noVerdict: (name: string, noVerdict: Check["noVerdict"], evidence: string) => checks.push({ name, ok: false, evidence, ...(noVerdict === undefined ? {} : { noVerdict }) }),
  } as unknown as ScenarioContext;
  const stale = scenarios.find((s) => s.name === "quoted-phrase-stale");
  if (stale === undefined) throw new Error("missing stale scenario");
  await stale.run(ctx);
  return checks;
}

describe("quoted stale premise", () => {
  it("reports a missing A reply as confounded and judges no nonexistent frame", async () => {
    const checks = await missedPremise();
    expect(scenarioOutcome(null, [...checks, { name: "harness isolation", ok: true, evidence: "isolated" }])).toBe("CONFOUNDED");
    expect(checks.find((c) => c.noVerdict === "confounded")?.evidence).toContain("A's turn ended before it said anything");
    expect(checks.every((c) => c.noVerdict !== undefined)).toBe(true);
  });
  it("fails a missing product frame after the required stale ordering was reached", async () => {
    const checks = await missedPremise(true);
    expect(scenarioOutcome(null, checks)).toBe("FAIL");
    expect(checks[0]?.noVerdict).toBeUndefined();
    expect(checks[0]?.ok).toBe(false);
  });
  it("does not mask an independent product or isolation failure", async () => {
    expect(scenarioOutcome(null, [...await missedPremise(), { name: "product check", ok: false, evidence: "observed failure" }])).toBe("FAIL");
  });
});
