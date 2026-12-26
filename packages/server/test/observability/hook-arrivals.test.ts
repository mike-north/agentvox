/**
 * Tests for the hook-arrival reporter: every hook from the bound session is one event, and each
 * retained unbound window reports at most once a minute with a count of the hooks skipped since.
 * Only the most recently active unbound windows are retained.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-observability-design.md (§3.4, hooks at hop 6)
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Task 6)
 */
import { describe, expect, it } from "vitest";
import type { EmitInput, EventKind } from "../../src/observability/events.js";
import { HookArrivals, UNBOUND_HOOK_REPORT_INTERVAL_MS } from "../../src/observability/hook-arrivals.js";

const T0 = Date.parse("2026-11-02T19:00:00.000Z");

function harness(): { arrivals: HookArrivals; events: EmitInput<EventKind>[]; at: (ms: number) => void } {
  let clock = T0;
  const events: EmitInput<EventKind>[] = [];
  const arrivals = new HookArrivals({ emit: (e) => { events.push(e); }, now: () => clock });
  return { arrivals, events, at: (ms) => { clock = T0 + ms; } };
}

function data(events: readonly EmitInput<EventKind>[]): unknown[] {
  return events.map((e) => e.data);
}

describe("HookArrivals", () => {
  it("reports every hook from the bound session, however close together", () => {
    const h = harness();
    h.arrivals.record("post-tool-use", "s-bound", true);
    h.arrivals.record("post-tool-use", "s-bound", true);
    h.arrivals.record("stop", "s-bound", true);
    expect(h.events.map((e) => [e.kind, e.level, e.ids])).toEqual([
      ["hooks.received", "debug", { session: "s-bound" }],
      ["hooks.received", "debug", { session: "s-bound" }],
      ["hooks.received", "debug", { session: "s-bound" }],
    ]);
    expect(data(h.events)).toEqual([
      { hook: "post-tool-use", bound: true, suppressed: 0 },
      { hook: "post-tool-use", bound: true, suppressed: 0 },
      { hook: "stop", bound: true, suppressed: 0 },
    ]);
  });

  it("limits each unbound session separately", () => {
    const h = harness();
    h.arrivals.record("stop", "s-a", false);
    h.arrivals.record("stop", "s-b", false);
    h.at(1_000);
    h.arrivals.record("stop", "s-a", false);
    h.arrivals.record("stop", "s-b", false);
    expect(h.events.map((e) => e.ids)).toEqual([{ session: "s-a" }, { session: "s-b" }]);
  });

  it("starts a fresh minute after each report, so the count covers only hooks since the last one", () => {
    const h = harness();
    h.arrivals.record("stop", "s-a", false);
    h.at(UNBOUND_HOOK_REPORT_INTERVAL_MS - 1);
    h.arrivals.record("stop", "s-a", false);
    h.at(UNBOUND_HOOK_REPORT_INTERVAL_MS);
    h.arrivals.record("stop", "s-a", false);
    h.at(UNBOUND_HOOK_REPORT_INTERVAL_MS + 1_000);
    h.arrivals.record("stop", "s-a", false);
    h.at(2 * UNBOUND_HOOK_REPORT_INTERVAL_MS + 1_000);
    h.arrivals.record("stop", "s-a", false);
    expect(data(h.events)).toEqual([
      { hook: "stop", bound: false, suppressed: 0 },
      { hook: "stop", bound: false, suppressed: 1 },
      { hook: "stop", bound: false, suppressed: 1 },
    ]);
  });

  it("evicts the least recently active unbound session at capacity and keeps recent suppression counts", () => {
    const h = harness();
    for (let index = 0; index < 256; index += 1) {
      h.arrivals.record("stop", `s-${String(index)}`, false);
    }

    h.at(1_000);
    h.arrivals.record("stop", "s-0", false);
    h.arrivals.record("stop", "s-0", false);
    h.arrivals.record("stop", "s-overflow", false);

    h.at(2_000);
    h.arrivals.record("stop", "s-1", false);
    h.at(UNBOUND_HOOK_REPORT_INTERVAL_MS);
    h.arrivals.record("stop", "s-0", false);

    expect(h.events.slice(256).map((event) => [event.ids, event.data])).toEqual([
      [{ session: "s-overflow" }, { hook: "stop", bound: false, suppressed: 0 }],
      [{ session: "s-1" }, { hook: "stop", bound: false, suppressed: 0 }],
      [{ session: "s-0" }, { hook: "stop", bound: false, suppressed: 2 }],
    ]);
  });

  it("limits payloads that name no session as one sender, and names no session on them", () => {
    const h = harness();
    h.arrivals.record("stop", null, false);
    h.arrivals.record("notification", null, false);
    expect(h.events).toHaveLength(1);
    expect(h.events[0]?.ids).toBeUndefined();
    expect(h.events[0]?.data).toEqual({ hook: "stop", bound: false, suppressed: 0 });
  });
});
