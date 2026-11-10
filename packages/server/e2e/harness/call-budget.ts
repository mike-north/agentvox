/**
 * Tier B's budget of call-minutes, which bounds what one run of the real voice model may cost.
 *
 * A scenario's call is capped (see `run.ts`), so a run starts a scenario only when that capped
 * call fits in what is left of the budget: a run never starts a call that could take it past the
 * budget. Minutes are printed to the hundredth, so a budget just under a cap does not read as the
 * cap itself.
 */

/** Whether a call capped at `capMinutes` may start, with `usedMinutes` of `budgetMinutes` used. */
export function callFitsBudget(usedMinutes: number, capMinutes: number, budgetMinutes: number): boolean {
  return usedMinutes + capMinutes <= budgetMinutes;
}

/** Call-minutes as the loop prints them. */
export function formatMinutes(minutes: number): string {
  return minutes.toFixed(2);
}

/** The line a run prints for a scenario it does not start because its call would not fit. */
export function budgetSkipLine(scenario: string, usedMinutes: number, capMinutes: number, budgetMinutes: number): string {
  return `SKIP ${scenario}: its call could run ${formatMinutes(capMinutes)} min, and ${formatMinutes(usedMinutes)} of the run's ${formatMinutes(budgetMinutes)} call-minutes are used (raise with --budget-minutes)`;
}
