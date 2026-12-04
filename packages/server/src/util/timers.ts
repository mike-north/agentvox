/** Owns one-shot timers so a stopped caller can cancel all pending callbacks together. */
export type CancelTimer = () => void;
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
