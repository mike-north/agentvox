/**
 * One-shot timers that hand back a cancel function instead of a Node timer handle.
 *
 * `nativeTimer` keeps the process alive until it fires; `unrefTimer` does not, for background
 * waits that must never hold the bridge open on their own. `Timers` is for a caller that must
 * cancel every pending callback together when it stops. This module does not decide which flavor
 * a caller needs.
 */

/** Cancels a pending timer; calling it after the timer fired, or twice, does nothing. */
export type CancelTimer = () => void;
/** Schedules `fn` after `ms` milliseconds and returns its cancellation. */
export type ScheduleTimer = (fn: () => void, ms: number) => CancelTimer;

/** A timer that keeps the process alive until it fires or is cancelled. */
export function nativeTimer(fn: () => void, ms: number): CancelTimer {
  const handle = setTimeout(fn, ms);
  return () => { clearTimeout(handle); };
}

/** Background timers must not keep the bridge process alive. */
export function unrefTimer(fn: () => void, ms: number): CancelTimer {
  const handle = setTimeout(fn, ms);
  handle.unref();
  return () => { clearTimeout(handle); };
}

/** Owns one-shot timers so a stopped caller can cancel all pending callbacks together. */
export class Timers {
  readonly #pending = new Set<CancelTimer>();
  readonly #schedule: ScheduleTimer;

  constructor(schedule: ScheduleTimer = nativeTimer) {
    this.#schedule = schedule;
  }

  after(ms: number, fn: () => void): CancelTimer {
    let cancelUnderlying: CancelTimer | undefined;
    const cancel = (): void => {
      if (!this.#pending.delete(cancel)) return;
      cancelUnderlying?.();
    };
    this.#pending.add(cancel);
    try {
      const schedule = this.#schedule;
      cancelUnderlying = schedule(() => {
        if (!this.#pending.has(cancel)) return;
        cancel();
        fn();
      }, ms);
    } catch (error) {
      cancel();
      throw error;
    }
    if (!this.#pending.has(cancel)) cancelUnderlying();
    return cancel;
  }

  cancelAll(): void {
    for (const cancel of this.#pending) cancel();
  }
}
