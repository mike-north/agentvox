/**
 * Geometry for the model's outer ring, which turns into its live waveform while it speaks: the
 * voice's most recent samples are wrapped once around the circle, each pushing the ring out or
 * in by its value, like an oscilloscope bent into a ring. Silence leaves a plain circle.
 *
 * Paths are in a viewBox centred on the origin, so a ring of radius `r` spans `-r..r`.
 */

/** Points around the ring: fine enough that the wave reads as a curve at the largest size. */
export const WAVE_VERTICES = 180;
/** Share of the ring, at each end of the wave, eased to zero so the ring closes without a step. */
const SEAM = 0.06;
/** Speech samples rarely pass ±0.3; this brings ordinary speech to most of the ring's swing. */
const SAMPLE_GAIN = 2.5;

/**
 * Picks `count` evenly spaced samples (-1..1 audio) and shapes them for the ring: amplified,
 * clamped to -1..1, and eased to zero over the first and last {@link SEAM} so the two ends meet.
 */
export function waveFromSamples(samples: ArrayLike<number>, count: number = WAVE_VERTICES): number[] {
  const wave: number[] = [];
  const seam = Math.max(1, Math.round(count * SEAM));
  for (let i = 0; i < count; i++) {
    const at = samples.length === 0 ? -1 : Math.floor((i / count) * samples.length);
    const value = at < 0 ? 0 : (samples[at] ?? 0);
    const ease = Math.min(1, i / seam, (count - 1 - i) / seam);
    wave.push(Math.max(-1, Math.min(1, value * SAMPLE_GAIN)) * ease);
  }
  return wave;
}

/**
 * The SVG path of the ring: `radius` at rest, each point moved out (positive) or in (negative)
 * by `amplitude * wave[i]` as a share of the radius. The wave starts and ends at the top.
 */
export function waveRingPath(radius: number, wave: readonly number[], amplitude: number): string {
  const count = wave.length;
  const points: string[] = [];
  for (let i = 0; i < count; i++) {
    const r = Math.max(0, radius * (1 + amplitude * (wave[i] ?? 0)));
    const angle = (i / count) * Math.PI * 2;
    points.push(`${(r * Math.sin(angle)).toFixed(2)} ${(-r * Math.cos(angle)).toFixed(2)}`);
  }
  return `M${points.join("L")}Z`;
}
