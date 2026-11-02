/**
 * Tests for the ripple rhythm: silence sends none, the first audible frame sends one at once,
 * and louder speech sends them closer together and stronger.
 */
import { describe, expect, it } from "vitest";
import { RIPPLE_FAST_MS, RIPPLE_MIN_LEVEL, RIPPLE_SLOW_MS, RippleEmitter } from "../../src/web/ripples.js";

describe("RippleEmitter", () => {
  it("sends nothing while the model is silent", () => {
    const r = new RippleEmitter();
    expect(r.next(0, 0)).toBeNull();
    expect(r.next(RIPPLE_MIN_LEVEL - 0.01, 1000)).toBeNull();
  });

  it("starts a ripple on the first audible frame", () => {
    expect(new RippleEmitter().next(0.2, 5)).not.toBeNull();
  });

  it("waits the slow gap between ripples for quiet speech", () => {
    const r = new RippleEmitter();
    const level = RIPPLE_MIN_LEVEL;
    expect(r.next(level, 0)).not.toBeNull();
    expect(r.next(level, RIPPLE_SLOW_MS - 30)).toBeNull();
    expect(r.next(level, RIPPLE_SLOW_MS)).not.toBeNull();
  });

  it("sends ripples at the fast gap at full level", () => {
    const r = new RippleEmitter();
    expect(r.next(1, 0)).not.toBeNull();
    expect(r.next(1, RIPPLE_FAST_MS - 1)).toBeNull();
    expect(r.next(1, RIPPLE_FAST_MS)).not.toBeNull();
  });

  it("makes louder ripples stronger, never above 1", () => {
    const quiet = new RippleEmitter().next(0.1, 0) ?? 0;
    const loud = new RippleEmitter().next(0.9, 0) ?? 0;
    expect(loud).toBeGreaterThan(quiet);
    expect(new RippleEmitter().next(5, 0)).toBe(1);
  });

  it("restarts at once after a pause", () => {
    const r = new RippleEmitter();
    expect(r.next(0.5, 0)).not.toBeNull();
    expect(r.next(0, 50)).toBeNull();
    expect(r.next(0.5, 60)).not.toBeNull();
  });
});
