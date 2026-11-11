/**
 * What a call-loop run says to whoever started it: the line each scenario ends with, naming its
 * outcome, and the run's exit code, read from the outcomes by what they mean.
 *
 * - `0`: every scenario selected ran and passed.
 * - `1`: a scenario failed. Its behavior, or the run, is broken; a scenario that stopped on an error
 *   fails too.
 * - `3`: no scenario failed, but at least one gave no verdict: it was confounded or not exercised, or
 *   the call-minute budget skipped it. Nothing is known to be broken, and nothing is proven either,
 *   so a caller must not read it as a pass; running it again, or a sharper scenario, may settle it.
 *
 * A failure outranks no verdict, which outranks a pass. Exit `2` (the run was abandoned, or stopped
 * on its own error before it could report) is the runner's own, set outside this module.
 */
import type { ScenarioOutcome } from "./report.js";

/** The run's exit codes by meaning; see the module comment. */
export const RUN_EXIT = { passed: 0, failed: 1, noVerdict: 3 } as const;

/** The exit code of a run whose scenarios ended with `outcomes`, `skipped` more not run for the budget. */
export function runExitCode(outcomes: readonly ScenarioOutcome[], skipped: number): number {
  if (outcomes.includes("FAIL")) return RUN_EXIT.failed;
  if (skipped > 0 || outcomes.some((o) => o !== "PASS")) return RUN_EXIT.noVerdict;
  return RUN_EXIT.passed;
}

/** The line the runner prints when a scenario ends: its outcome by name, its name and how long it ran. */
export function scenarioLine(name: string, outcome: ScenarioOutcome, durationMs: number): string {
  return `${outcome} ${name} (${(durationMs / 1000).toFixed(1)} s)`;
}
