/**
 * The band's spinner: a braille dot that walks around a cell, drawn wherever the band shows that
 * something is under way (a call starting, a press waiting for the bridge, a phone link waiting).
 *
 * Braille is text, one cell wide on every surface, so the spinner takes the tone of the mark it
 * sits in and needs none of the terminal's wide-emoji compensation. This module owns the frames and
 * their timing only; the band decides when something is under way and runs the clock.
 */

/** One full turn of the dot, in order. */
export const SPINNER_FRAMES = ["⣾", "⣽", "⣻", "⢿", "⡿", "⣟", "⣯", "⣷"] as const;

/** How long each frame shows: fast enough to read as motion, slow enough to redraw cheaply. */
export const SPINNER_MS = 100;

/** The frame to draw after `step` advances, wrapping round. */
export function spinnerFrame(step: number): string {
  const n = SPINNER_FRAMES.length;
  return SPINNER_FRAMES[((step % n) + n) % n] ?? SPINNER_FRAMES[0];
}
