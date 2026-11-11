/**
 * The call loop's console line and exit code say what each scenario's outcome means. Bug: the line
 * was printed from a pass/fail flag, so a Tier B run that was not exercised read
 * "FAIL quoted-phrase-dropped" on the console while its report said NOT EXERCISED, and every
 * outcome other than a pass exited 1, as a failure does.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-10-call-test-loop.md
 */
import { describe, expect, it } from "vitest";
import { RUN_EXIT, runExitCode, scenarioLine } from "../../e2e/harness/run-exit.js";

describe("the line a scenario ends with", () => {
  it.each([
    ["PASS", "PASS what-branch-mcp (12.3 s)"],
    ["FAIL", "FAIL what-branch-mcp (12.3 s)"],
    ["NOT EXERCISED", "NOT EXERCISED what-branch-mcp (12.3 s)"],
    ["CONFOUNDED", "CONFOUNDED what-branch-mcp (12.3 s)"],
  ] as const)("names the outcome %s", (outcome, line) => {
    expect(scenarioLine("what-branch-mcp", outcome, 12_340)).toBe(line);
  });
});

describe("the run's exit code", () => {
  it("is 0 when every scenario ran and passed", () => {
    expect(runExitCode(["PASS", "PASS"], 0)).toBe(0);
  });

  it("is 1 when a scenario failed", () => {
    expect(runExitCode(["PASS", "FAIL"], 0)).toBe(1);
  });

  it.each(["NOT EXERCISED", "CONFOUNDED"] as const)("is 3, not a failure and not a pass, when a scenario was %s", (outcome) => {
    expect(runExitCode(["PASS", outcome], 0)).toBe(3);
  });

  it("is 3 when every scenario run passed but the budget skipped one", () => {
    expect(runExitCode(["PASS"], 1)).toBe(3);
  });

  it("is 1 when a scenario failed beside one that gave no verdict", () => {
    expect(runExitCode(["NOT EXERCISED", "FAIL", "CONFOUNDED"], 1)).toBe(1);
  });

  it("keeps no verdict apart from the runner's own 2 for an abandoned run", () => {
    expect(new Set(Object.values(RUN_EXIT))).toEqual(new Set([0, 1, 3]));
  });
});
