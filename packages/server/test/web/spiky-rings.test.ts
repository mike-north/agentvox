/**
 * Tests for the spiky ring geometry: silence draws a circle, spikes push even vertices out and
 * odd ones in, and the spectrum folds onto the ring symmetrically so it closes without a seam.
 */
import { describe, expect, it } from "vitest";
import { RING_VERTICES, spikesFromSpectrum, spikyRingPath } from "../../src/web/spiky-rings.js";

/** The distance of each vertex of `path` from the origin. */
function radii(path: string): number[] {
  return path
    .replace(/^M|Z$/g, "")
    .split("L")
    .map((pair) => {
      const [x, y] = pair.split(" ").map(Number);
      return Math.hypot(x ?? 0, y ?? 0);
    });
}

describe("spikyRingPath", () => {
  it("draws a circle of the given radius when there are no spikes", () => {
    const path = spikyRingPath(20, new Array<number>(8).fill(0), 0.5);
    expect(radii(path)).toHaveLength(8);
    for (const r of radii(path)) expect(r).toBeCloseTo(20, 1);
    expect(path.startsWith("M0.00 -20.00")).toBe(true);
    expect(path.endsWith("Z")).toBe(true);
  });

  it("pushes even vertices outward and odd vertices inward", () => {
    const r = radii(spikyRingPath(20, [1, 1, 1, 1], 0.5));
    expect(r[0]).toBeCloseTo(30, 1); // 20 * (1 + 0.5)
    expect(r[1]).toBeCloseTo(14, 1); // 20 * (1 - 0.5 * 0.6)
  });

  it("scales spikes with the amplitude and adds jitter from the noise source", () => {
    const calm = radii(spikyRingPath(20, [1, 1], 0.1));
    const wild = radii(spikyRingPath(20, [1, 1], 0.4));
    expect((wild[0] ?? 0) - 20).toBeGreaterThan((calm[0] ?? 0) - 20);
    const jittered = radii(spikyRingPath(20, [1, 1], 0.4, () => 1));
    expect(jittered[0]).toBeGreaterThan(wild[0] ?? 0);
  });

  it("never draws a vertex through the centre", () => {
    for (const r of radii(spikyRingPath(10, [1, 1, 1, 1], 5, () => -1))) expect(r).toBeGreaterThanOrEqual(0);
  });
});

describe("spikesFromSpectrum", () => {
  it("gives one value per vertex, 0..1", () => {
    const spikes = spikesFromSpectrum(new Array<number>(256).fill(255));
    expect(spikes).toHaveLength(RING_VERTICES);
    expect(spikes.every((s) => s === 1)).toBe(true);
  });

  it("folds symmetrically so the ring has no seam", () => {
    const spectrum = Array.from({ length: 256 }, (_, i) => i % 256);
    const spikes = spikesFromSpectrum(spectrum, 16);
    for (let i = 1; i < 16; i++) expect(spikes[i]).toBe(spikes[16 - i]);
  });

  it("reads silence as no spikes, including an empty spectrum", () => {
    expect(spikesFromSpectrum(new Array<number>(256).fill(0), 8)).toEqual(new Array<number>(8).fill(0));
    expect(spikesFromSpectrum([], 4)).toEqual([0, 0, 0, 0]);
  });
});
