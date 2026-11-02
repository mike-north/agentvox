/**
 * Geometry for the model's rings. Each ring is a closed polygon around the centre whose radius
 * juts in and out at every vertex, so loud speech reads as a spiky, distorted ring rather than a
 * circle that grows. The spikes come from the voice's spectrum (one value per vertex, folded so
 * the ring closes without a seam), alternate outward and inward, and carry a little random
 * jitter, which is what makes them look like distortion. Silence draws plain circles.
 *
 * Paths are in a viewBox centred on the origin, so a ring of radius `r` spans `-r..r`.
 */

/** Vertices per ring: enough for a fine spike pattern at the largest ring size. */
export const RING_VERTICES = 96;
/** How far an inward vertex moves relative to an outward one. */
const INWARD = 0.6;
/** Share of the spike amplitude given to random jitter. */
const JITTER = 0.35;

/**
 * Folds a frequency spectrum (0..255 per bin) onto `count` vertices, 0..1 each. The lower half
 * of the spectrum holds speech, so it is used; vertex `i` and vertex `count - i` read the same
 * bin, which keeps the ring symmetric and seamless at the top.
 */
export function spikesFromSpectrum(spectrum: ArrayLike<number>, count: number = RING_VERTICES): number[] {
  const usable = Math.max(1, Math.floor(spectrum.length / 2));
  const half = count / 2;
  const spikes: number[] = [];
  for (let i = 0; i < count; i++) {
    const distance = Math.min(i, count - i) / half;
    const bin = Math.floor(distance * (usable - 1));
    spikes.push(Math.min(1, (spectrum[bin] ?? 0) / 255));
  }
  return spikes;
}

/**
 * The SVG path of one ring: `radius` at rest, each vertex pushed out (even vertices) or in (odd
 * ones) by `amplitude * spike`, plus jitter from `noise` (which returns -1..1). `rotation`
 * (radians) turns the pattern so neighbouring rings do not spike in step.
 */
export function spikyRingPath(
  radius: number,
  spikes: readonly number[],
  amplitude: number,
  noise: () => number = () => 0,
  rotation = 0,
): string {
  const count = spikes.length;
  const points: string[] = [];
  for (let i = 0; i < count; i++) {
    const spike = spikes[i] ?? 0;
    const direction = i % 2 === 0 ? 1 : -INWARD;
    const offset = amplitude * spike * (direction + JITTER * noise());
    const r = Math.max(0, radius * (1 + offset));
    const angle = rotation + (i / count) * Math.PI * 2;
    points.push(`${(r * Math.sin(angle)).toFixed(2)} ${(-r * Math.cos(angle)).toFixed(2)}`);
  }
  return `M${points.join("L")}Z`;
}
