/**
 * Tests for the reel's seek rhythm: short hops and long jumps in either direction, quick moves,
 * and holds that are either a stutter or a pause.
 */
import { describe, expect, it } from "vitest";
import { nextSeek } from "../../src/web/seek.js";

/** A random source that returns `values` in turn. */
function scripted(...values: number[]): () => number {
  let i = 0;
  return () => values[i++ % values.length] ?? 0;
}

describe("nextSeek", () => {
  it("makes a short hop with a long pause", () => {
    // not long (0.9), distance 6 + 0.5 * 30 = 21, forwards (0.9), not a stutter (0.9), hold 220 + 0.5 * 900
    const seek = nextSeek(100, scripted(0.9, 0.5, 0.9, 0.9, 0.5));
    expect(seek.angle).toBe(121);
    expect(seek.moveMs).toBe(Math.round(70 + 21 * 1.4));
    expect(seek.holdMs).toBe(670);
  });

  it("makes a long jump backwards, capped at a quick move, with a stutter", () => {
    // long (0.1), distance 60 + 1 * 90 = 150, backwards (0.1), stutter (0.1), hold 40 + 0 * 90
    const seek = nextSeek(0, scripted(0.1, 1, 0.1, 0.1, 0));
    expect(seek.angle).toBe(-150);
    expect(seek.moveMs).toBe(280);
    expect(seek.holdMs).toBe(40);
  });

  it("always moves quickly and always holds a moment", () => {
    for (let i = 0; i < 200; i++) {
      const seek = nextSeek(0);
      expect(Math.abs(seek.angle)).toBeGreaterThanOrEqual(6);
      expect(Math.abs(seek.angle)).toBeLessThanOrEqual(150);
      expect(seek.moveMs).toBeLessThanOrEqual(280);
      expect(seek.holdMs).toBeGreaterThanOrEqual(40);
      expect(seek.holdMs).toBeLessThanOrEqual(1120);
    }
  });
});
