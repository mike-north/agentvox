/**
 * Tier B's call-minute budget: a run starts a scenario only when its capped call fits in what is
 * left, and says why when it does not.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-10-call-test-loop.md (Two tiers)
 */
import { describe, expect, it } from "vitest";
import { budgetSkipLine, callFitsBudget, formatMinutes } from "../../e2e/harness/call-budget.js";

describe("the Tier B budget", () => {
  it("starts a call that fits exactly, and refuses one that would pass the budget by any amount", () => {
    expect(callFitsBudget(0, 1.5, 1.5)).toBe(true);
    expect(callFitsBudget(0, 1.5, 1.49)).toBe(false);
    expect(callFitsBudget(1.5, 1.5, 3)).toBe(true);
    expect(callFitsBudget(1.51, 1.5, 3)).toBe(false);
  });

  it("allows two capped calls in the default 3-minute budget, and not a third", () => {
    expect(callFitsBudget(0, 1.5, 3)).toBe(true);
    expect(callFitsBudget(1.5, 1.5, 3)).toBe(true);
    expect(callFitsBudget(3, 1.5, 3)).toBe(false);
  });

  // Bug: a 1.49-minute budget printed as "1.5 call-minutes" in the line refusing a 1.5-minute call.
  it("prints a budget just under the cap as what it is", () => {
    expect(formatMinutes(1.49)).toBe("1.49");
    expect(budgetSkipLine("what-branch-mcp", 0, 1.5, 1.49)).toBe(
      "SKIP what-branch-mcp: its call could run 1.50 min, and 0.00 of the run's 1.49 call-minutes are used (raise with --budget-minutes)",
    );
  });
});
