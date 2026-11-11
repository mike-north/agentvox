/**
 * The bound on how long one stretch of a call-loop run (one scenario, or the clean-up after a
 * dead run) may hold the machine-wide run lock, and what happens when it passes.
 *
 * A step that awaits something outside the process (Chrome, `hc`, a child) can stall without
 * failing. Single calls carry their own timeouts, but a missed one must not hold every other
 * worktree's runs behind the lock, so each stretch is bounded too. When a bound passes, the run is
 * abandoned for good:
 *
 *  1. nothing new starts: {@link RunDeadline.enter} (every stage) and {@link RunDeadline.create}
 *     (everything that starts a process or terminal) refuse from then on;
 *  2. whatever was already being started is given a bounded time to finish starting, so it is
 *     recorded and teardown sees it;
 *  3. the commands still running (a hung `hc read`) are killed by pid;
 *  4. teardown runs, bounded as a whole; then every command still running is killed (one the
 *     abandoned work started meanwhile, such as a retried read) and no command starts again;
 *  5. only then is the lock released, and the caller exits at once.
 *
 * Responsible for that order and for naming the stage the run was in. Not responsible for what
 * teardown stops (the caller's `teardown`) or for exiting the process.
 */

/** Thrown by {@link RunDeadline.within} once the run has been abandoned, torn down and unlocked. */
export class RunDeadlineExceeded extends Error {
  override readonly name = "RunDeadlineExceeded";
}

/** Thrown by {@link RunDeadline.enter} and {@link RunDeadline.create} once the run is abandoned. */
export class RunAbandoned extends Error {
  override readonly name = "RunAbandoned";
}

/** What an expired deadline needs from the run. */
export interface RunDeadlineDeps {
  /** Stops everything the run started, by the pids and terminal names it recorded. */
  teardown(): Promise<unknown>;
  /**
   * Kills (by pid) the commands still running and returns them, named. `final` is true once
   * teardown is over: from then on no command may start.
   */
  killCommands(final: boolean): readonly string[];
  /** Releases the run lock. */
  release(): void;
  /** Longest the abandoned run's in-flight starts may take to finish starting. */
  readonly settleMs: number;
  /** Longest teardown may take on this path; the lock is released when it is over either way. */
  readonly teardownMs: number;
}

/** Resolves after `ms`, or with `work` if it settles first; never rejects. True if `work` settled. */
async function settledWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.then(
        () => true,
        () => true,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => {
          resolve(false);
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The run's stage, its abandonment, and the bound on each stretch of it. */
export class RunDeadline {
  readonly #deps: RunDeadlineDeps;
  #stage = "starting";
  #abandoned: string | null = null;
  readonly #starting = new Set<Promise<unknown>>();
  readonly #onAbandon: (() => void)[] = [];

  constructor(deps: RunDeadlineDeps) {
    this.#deps = deps;
  }

  /** The stage the run is in, as last entered. */
  get stage(): string {
    return this.#stage;
  }

  /** Why the run was abandoned, or null while it runs. */
  get abandoned(): string | null {
    return this.#abandoned;
  }

  /** Enters `stage`; refuses once the run is abandoned, so no stage starts after the deadline. */
  enter(stage: string): void {
    if (this.#abandoned !== null) throw new RunAbandoned(`not entering "${stage}": ${this.#abandoned}`);
    this.#stage = stage;
  }

  /**
   * Starts something outside the process (a terminal, Chrome, a bucket). Refuses once the run is
   * abandoned; otherwise records the start as in flight until it settles, so an expired deadline
   * waits for it before teardown.
   */
  create<T>(what: string, start: () => Promise<T>): Promise<T> {
    if (this.#abandoned !== null) return Promise.reject(new RunAbandoned(`not starting ${what}: ${this.#abandoned}`));
    const started = start();
    this.#starting.add(started);
    const forget = (): void => {
      this.#starting.delete(started);
    };
    started.then(forget, forget);
    return started;
  }

  /** Runs `react` when the run is abandoned (for example, to abort the scenario's own waits). */
  onAbandon(react: () => void): () => void {
    this.#onAbandon.push(react);
    return () => {
      const i = this.#onAbandon.indexOf(react);
      if (i >= 0) this.#onAbandon.splice(i, 1);
    };
  }

  /**
   * Resolves with `work()`, or, once `ms` have passed, abandons the run, tears it down in the
   * order the module comment gives, releases the lock and rejects with
   * {@link RunDeadlineExceeded}, whose message names `what` and the stage the run was in.
   */
  async within<T>(ms: number, what: string, work: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = Symbol("expired");
    const outcome = await Promise.race([
      work(),
      new Promise<typeof expired>((resolve) => {
        timer = setTimeout(() => {
          resolve(expired);
        }, ms);
      }),
    ]).finally(() => {
      clearTimeout(timer);
    });
    if (outcome !== expired) return outcome;
    const message = `${what} passed its deadline of ${String(ms)} ms in stage "${this.#stage}"`;
    const lines = await this.#abandon(message);
    throw new RunDeadlineExceeded([message, ...lines].join("; "));
  }

  async #abandon(reason: string): Promise<string[]> {
    const lines: string[] = [];
    this.#abandoned = reason;
    for (const react of this.#onAbandon.splice(0)) {
      try {
        react();
      } catch {
        // A reaction that fails must not stop the teardown.
      }
    }
    try {
      if (this.#starting.size > 0 && !(await settledWithin(Promise.allSettled([...this.#starting]), this.#deps.settleMs))) {
        lines.push(`what was being started had not finished starting after ${String(this.#deps.settleMs)} ms`);
      }
      const hung = this.#deps.killCommands(false);
      if (hung.length > 0) lines.push(`killed the commands still running: ${hung.join(", ")}`);
      if (!(await settledWithin(this.#deps.teardown(), this.#deps.teardownMs))) lines.push(`teardown had not finished after ${String(this.#deps.teardownMs)} ms`);
      const left = this.#deps.killCommands(true);
      if (left.length > 0) lines.push(`killed the commands started or left running during teardown: ${left.join(", ")}`);
    } finally {
      this.#deps.release();
    }
    return lines;
  }
}

/**
 * The environment variable that shortens the per-scenario deadline, for forcing an expiry in a
 * test or a scripted run. Not for ordinary runs, which use the default.
 */
export const SCENARIO_DEADLINE_ENV = "VOX_E2E_SCENARIO_DEADLINE_MS";

/** The per-scenario deadline: `fallbackMs`, or a positive whole number of ms from {@link SCENARIO_DEADLINE_ENV}. */
export function scenarioDeadlineMs(env: NodeJS.ProcessEnv, fallbackMs: number): number {
  const raw = env[SCENARIO_DEADLINE_ENV];
  if (raw === undefined || raw === "") return fallbackMs;
  const ms = Number(raw);
  if (!Number.isSafeInteger(ms) || ms <= 0) throw new Error(`${SCENARIO_DEADLINE_ENV} must be a positive whole number of milliseconds, not ${raw}`);
  return ms;
}
