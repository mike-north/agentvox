/**
 * The bound on how long a call-loop run may hold the machine-wide run lock.
 *
 * A step that awaits something outside the process (Chrome, `hc`, a child) can stall without
 * failing. Individual calls carry their own timeouts, but a missed one must not hold every other
 * worktree's runs behind the lock indefinitely, so the whole run, from the moment the lock is
 * held, is also bounded: past its deadline the run fails naming the stage it was in.
 *
 * Responsible for: a timeout that names what was running ({@link bounded}) and the record of
 * which stage a run is in ({@link RunStage}). Not responsible for tearing anything down; the
 * caller does that when {@link bounded} rejects.
 */

/** The stage a run is currently in, so a deadline can say where the run was stuck. */
export class RunStage {
  #name = "starting";

  set(name: string): void {
    this.#name = name;
  }

  get(): string {
    return this.#name;
  }
}

/**
 * Resolves with `work()`, or rejects once `ms` have passed. The rejection reads
 * `<what> passed its deadline of <ms> ms in stage "<stage>"`, with the stage as it is at that
 * moment. The work itself is not cancelled; whatever it holds is the caller's to stop.
 */
export async function bounded<T>(ms: number, what: string, stage: RunStage, work: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${what} passed its deadline of ${String(ms)} ms in stage "${stage.get()}"`));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
