/**
 * Tier B's call-minute budget: a run starts a scenario only when its capped call fits in what is
 * left, and reports a budget skip as no verdict even when no scenario starts.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-10-call-test-loop.md (Two tiers)
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { budgetSkipLine, callFitsBudget, formatMinutes } from "../../e2e/harness/call-budget.js";
import { RUN_LOCK_PATH_ENV } from "../../e2e/harness/run-lock.js";
import { RUN_ROOT_PARENT_ENV } from "../../e2e/harness/run-root.js";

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

  it("reports no verdict instead of abandonment when the budget skips every scenario", () => {
    const work = mkdtempSync(join(tmpdir(), "vox-budget-"));
    const checkout = join(work, "checkout");
    const server = resolve(import.meta.dirname, "../..");
    // The runner checks for build artifacts before it checks the budget. No scenario needs runnable artifacts here.
    for (const artifact of ["packages/server/public/main.js", "packages/contracts/dist/index.js", "packages/server/dist/cli.js"]) {
      const path = join(checkout, artifact);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "");
    }
    const run = spawnSync(process.execPath, ["--import", "tsx", "e2e/run.ts", "--checkout", checkout, "--tier", "B", "--budget-minutes", "1", "what-branch-mcp"], {
      cwd: server,
      encoding: "utf8",
      env: { ...process.env, [RUN_LOCK_PATH_ENV]: join(work, "run.lock"), [RUN_ROOT_PARENT_ENV]: work },
      timeout: 15_000,
    });
    const stamp = /^report: .+\/([\dTZ-]+-tier-B)\/report\.md$/m.exec(run.stdout)?.[1];
    const reportDir = stamp === undefined ? undefined : resolve(server, "../../scratch/call-loop-reports", stamp);
    try {
      expect(run.error).toBeUndefined();
      expect(run.stdout).toContain("SKIP what-branch-mcp: its call could run 1.50 min");
      expect(run.stdout).not.toMatch(/^… /m);
      expect(run.status, run.stderr).toBe(3);
      if (reportDir === undefined) throw new Error("the runner did not announce a report");
      expect(readFileSync(join(reportDir, "report.md"), "utf8")).toContain("## Skipped for budget\n\n- what-branch-mcp");
      const report: unknown = JSON.parse(readFileSync(join(reportDir, "report.json"), "utf8"));
      expect(report).toMatchObject({ budgetMinutes: 1, callMinutes: 0, budgetSkips: ["what-branch-mcp"], results: [] });
    } finally {
      if (reportDir !== undefined) rmSync(reportDir, { recursive: true, force: true });
    }
  });
});
