/**
 * Holding shell replies a call refused: each is spoken to its own call at most once, and a refusal
 * that lasts a whole delivery lease settles its request while the reply stays owed.
 *
 * @see ../../../../docs/superpowers/specs/2026-12-02-shell-agent-sessions.md
 * @see https://github.com/mike-north/agentvox/issues/268
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OwedSpeech, type OwedAttempt } from "../../src/shell/owed-speech.js";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function harness() {
  const call = Symbol("call");
  let next: OwedAttempt = "refused";
  const spoken: string[] = [];
  const settled: [string, string][] = [];
  const told: string[] = [];
  const owed = new OwedSpeech({
    speak: (_call, requestId, text) => {
      if (next === "spoken") spoken.push(`${requestId}: ${text}`);
      return next;
    },
    settle: (requestId, outcome) => { settled.push([requestId, outcome]); },
    spoken: (requestId) => { told.push(requestId); },
    retryNotices: () => false,
  });
  return { owed, call, spoken, settled, told, answer: (attempt: OwedAttempt) => { next = attempt; } };
}

it("speaks a reply the call takes before the lease ends once, settling its request as sent", () => {
  const h = harness();
  h.owed.hold(h.call, "r1", "Ready.");
  vi.advanceTimersByTime(1000);
  expect(h.settled).toEqual([]);
  h.answer("spoken");
  vi.advanceTimersByTime(250);
  expect(h.spoken).toEqual(["r1: Ready."]);
  expect(h.settled).toEqual([["r1", "sent"]]);
  vi.advanceTimersByTime(20_000);
  expect(h.spoken).toHaveLength(1);
  expect(h.settled).toHaveLength(1);
});

it("settles a reply refused for a whole lease as held, then speaks it once when the call takes it", () => {
  const h = harness();
  h.owed.hold(h.call, "r1", "Ready.");
  vi.advanceTimersByTime(10_000);
  expect(h.settled).toEqual([["r1", "held-for-call"]]);
  expect(h.owed.owes(h.call)).toBe(true);
  h.answer("spoken");
  vi.advanceTimersByTime(250);
  expect(h.told).toEqual(["r1"]);
  expect(h.spoken).toEqual(["r1: Ready."]);
  expect(h.owed.owes(h.call)).toBe(false);
});

it("drops a reply whose call can never take it, unspoken", () => {
  const h = harness();
  h.owed.hold(h.call, "r1", "Ready.");
  h.answer("gone");
  vi.advanceTimersByTime(250);
  expect(h.owed.holds("r1")).toBe(false);
  vi.advanceTimersByTime(20_000);
  expect(h.settled).toEqual([]);
  expect(h.spoken).toEqual([]);
});

it("keeps the newest saved text when the agent retries a refused reply", () => {
  const h = harness();
  h.owed.hold(h.call, "r1", "Ready.");
  h.owed.hold(h.call, "r1", "Ready now.");
  h.answer("spoken");
  vi.advanceTimersByTime(250);
  expect(h.spoken).toEqual(["r1: Ready now."]);
});
