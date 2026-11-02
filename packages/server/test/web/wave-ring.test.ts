/**
 * Tests for the waveform ring: silence draws a circle, samples push the ring out and in, and the
 * wave eases to rest at both ends so the ring closes without a step.
 */
import { describe, expect, it } from "vitest";
import { WAVE_VERTICES, waveFromSamples, waveRingPath } from "../../src/web/wave-ring.js";

/** The distance of each point of `path` from the origin. */
function radii(path: string): number[] {
  return path
    .replace(/^M|Z$/g, "")
    .split("L")
    .map((pair) => {
      const [x, y] = pair.split(" ").map(Number);
      return Math.hypot(x ?? 0, y ?? 0);
    });
}

describe("waveRingPath", () => {
  it("draws a circle starting at the top when the wave is flat", () => {
    const path = waveRingPath(40, new Array<number>(12).fill(0), 0.2);
    expect(path.startsWith("M0.00 -40.00")).toBe(true);
    for (const r of radii(path)) expect(r).toBeCloseTo(40, 1);
  });

  it("moves points out for positive samples and in for negative ones", () => {
    const r = radii(waveRingPath(40, [1, -1, 0.5, 0], 0.2));
    expect(r[0]).toBeCloseTo(48, 1); // 40 * (1 + 0.2)
    expect(r[1]).toBeCloseTo(32, 1); // 40 * (1 - 0.2)
    expect(r[2]).toBeCloseTo(44, 1);
    expect(r[3]).toBeCloseTo(40, 1);
  });

  it("never draws a point through the centre", () => {
    for (const r of radii(waveRingPath(10, [-1], 5))) expect(r).toBe(0);
  });
});

describe("waveFromSamples", () => {
  it("gives one value per ring point", () => {
    expect(waveFromSamples(new Float32Array(512))).toHaveLength(WAVE_VERTICES);
  });

  it("rests at both ends so the ring closes, and carries the wave in between", () => {
    const wave = waveFromSamples(new Array<number>(512).fill(0.3), 100);
    expect(wave[0]).toBe(0);
    expect(wave[99]).toBe(0);
    expect(wave[50]).toBeCloseTo(0.75, 5); // 0.3 amplified by 2.5
  });

  it("clamps loud samples to the ring's full swing", () => {
    const wave = waveFromSamples(new Array<number>(512).fill(-0.9), 100);
    expect(wave[50]).toBe(-1);
  });

  it("reads no samples as silence", () => {
    expect(waveFromSamples([], 10)).toEqual(new Array<number>(10).fill(0));
  });
});
