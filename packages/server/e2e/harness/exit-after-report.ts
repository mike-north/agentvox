/**
 * How the runner ends once its report is written: it exits on its own when nothing is left
 * running, and otherwise, after a short grace, names what still holds the process open and exits
 * with the run's code.
 *
 * A run is over when its report is out: teardown has stopped everything the run owns. Something
 * the bridge, run in this process, leaves armed past that point would keep Node's event loop, and
 * so the whole `pnpm e2e:call`, alive, and a caller waiting for the exit code waits with it. One
 * did: a request still waiting to be confirmed behind a busy turn when the call ends renews its
 * confirmation window every 10 s until the session has been silent for 10 minutes, and the
 * bridge's `close()` does not cancel it. `vox start` is not held by it, because it exits
 * explicitly once its bridge has closed; the runner does the same. The grace lets ordinary closing finish; the line
 * it prints makes such a leak visible in every run that has one, rather than hiding it.
 */

/** How long the runner may outlive its report before it names what holds it open and exits. */
export const EXIT_GRACE_MS = 10_000;

/** What the exit needs from the process, so a test can drive it without ending itself. */
export interface ExitDeps {
  /** The kinds of resource keeping the event loop alive, as `process.getActiveResourcesInfo()` lists them. */
  resources(): readonly string[];
  write(line: string): void;
  exit(code: number): void;
  /** Schedules `run` after `ms` without keeping the process alive for it. */
  later(run: () => void, ms: number): void;
}

const processDeps: ExitDeps = {
  resources: () => process.getActiveResourcesInfo(),
  write: (line) => process.stderr.write(line),
  exit: (code) => process.exit(code),
  later: (run, ms) => {
    setTimeout(run, ms).unref();
  },
};

/**
 * Counts each kind of resource in `resources`, for example "2 UDPWrap, 1 Timeout". Read when the
 * grace has run out, so the grace timer itself, already fired, is not among them.
 */
export function describeHeld(resources: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const kind of resources) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  return [...counts].map(([kind, n]) => `${String(n)} ${kind}`).join(", ");
}

/**
 * Arms the exit: if the process is still up `graceMs` from now, it prints what holds it and exits
 * with `code`. When the event loop empties first, Node exits by itself with `process.exitCode`
 * and the armed exit never runs.
 */
export function exitAfterReport(code: number, graceMs = EXIT_GRACE_MS, deps: ExitDeps = processDeps): void {
  deps.later(() => {
    const held = describeHeld(deps.resources());
    deps.write(`e2e:call: the run is over, but ${held === "" ? "something Node does not list" : held} still held the process ${String(graceMs / 1000)} s after its report; exiting with ${String(code)}\n`);
    deps.exit(code);
  }, graceMs);
}
