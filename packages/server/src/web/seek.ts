/**
 * The reel's motion while Claude works: not a spin but a drive head seeking. It snaps to a new
 * angle, holds there, and snaps again: mostly short hops, now and then a long jump, sometimes a
 * quick stutter and sometimes a longer pause. This module only picks the next move from a random
 * source, so the rhythm is testable; `main.ts` animates each move.
 */

/** One seek: turn to `angle` (degrees, unbounded) over `moveMs`, then hold for `holdMs`. */
export interface Seek {
  readonly angle: number;
  readonly moveMs: number;
  readonly holdMs: number;
}

/** Chance that a seek is a long jump rather than a short hop. */
const LONG_JUMP = 0.22;
/** Chance that the hold after a seek is a stutter rather than a pause. */
const STUTTER = 0.35;

/** Picks the seek after one that ended at `from` degrees; `random` returns 0..1. */
export function nextSeek(from: number, random: () => number = Math.random): Seek {
  const long = random() < LONG_JUMP;
  const distance = long ? 60 + random() * 90 : 6 + random() * 30;
  const direction = random() < 0.5 ? -1 : 1;
  const moveMs = Math.round(Math.min(280, 70 + distance * 1.4));
  const holdMs = Math.round(random() < STUTTER ? 40 + random() * 90 : 220 + random() * 900);
  return { angle: from + direction * distance, moveMs, holdMs };
}
