/**
 * When the visualiser sends a ripple out from the rings while the model speaks. A ripple is a
 * ring that starts at the core and spreads outward as it fades; louder speech sends them more
 * often and more strongly, and silence sends none. This module only decides the rhythm, so it is
 * testable without a DOM; `main.ts` draws each ripple it asks for.
 */

/** Output level below which the model counts as silent and sends no ripples. */
export const RIPPLE_MIN_LEVEL = 0.06;
/** Gap between ripples at the quietest audible level. */
export const RIPPLE_SLOW_MS = 650;
/** Gap between ripples at full level. */
export const RIPPLE_FAST_MS = 200;

/** Paces ripples from a stream of output levels sampled once per animation frame. */
export class RippleEmitter {
  #last: number | null = null;

  /**
   * Returns a ripple's strength (0..1) when one should start at `now`, or null. The first audible
   * frame after silence starts one at once, so each phrase visibly begins with a ripple.
   */
  next(level: number, now: number): number | null {
    if (level < RIPPLE_MIN_LEVEL) {
      this.#last = null;
      return null;
    }
    const loud = Math.min(1, level);
    const gap = RIPPLE_SLOW_MS - (RIPPLE_SLOW_MS - RIPPLE_FAST_MS) * loud;
    if (this.#last !== null && now - this.#last < gap) return null;
    this.#last = now;
    return Math.min(1, 0.35 + loud);
  }
}
