/**
 * Non-passing scenarios retain local diagnostic files outside the temporary run root; passing
 * scenarios leave no temporary files. Classification must finish before either decision.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { settleScenarioFiles } from "../../e2e/harness/scenario-evidence.js";
import type { ScenarioOutcome } from "../../e2e/harness/report.js";
import { makeRunRoot } from "../../e2e/harness/run-root.js";

/** A scratch run with more events than the report excerpt can hold. */
function fixture() {
  const parent = mkdtempSync(join(tmpdir(), "scenario-evidence-"));
  const reportDir = join(parent, "report");
  const { root } = makeRunRoot(4242, parent);
  const runDir = join(root, "scenario");
  mkdirSync(runDir);
  writeFileSync(join(runDir, "port-guard.jsonl"), '{"allow":false}\n');
  const events = Array.from({ length: 90 }, (_, seq) => ({ seq, kind: "request.taken-up" }));
  return { root, reportDir, runDir, events };
}

describe("scenario evidence after classification", () => {
  it.each<ScenarioOutcome>(["FAIL", "CONFOUNDED", "NOT EXERCISED"])("retains %s files and every judged event under the report, surviving root removal", (outcome) => {
    const f = fixture();
    const evidenceDir = settleScenarioFiles({ ...f, outcome, keep: false, transcript: "scratch transcript", screen: "scratch screen" });
    expect(evidenceDir).toBe(join(f.reportDir, "evidence", "scenario"));
    expect(existsSync(f.runDir)).toBe(false);
    rmSync(f.root, { recursive: true });
    expect(readFileSync(join(evidenceDir ?? "", "port-guard.jsonl"), "utf8")).toBe('{"allow":false}\n');
    expect(JSON.parse(readFileSync(join(evidenceDir ?? "", "judged-events.json"), "utf8"))).toEqual(f.events);
    expect(readFileSync(join(evidenceDir ?? "", "scratch-transcript.jsonl"), "utf8")).toBe("scratch transcript");
    expect(readFileSync(join(evidenceDir ?? "", "screen.txt"), "utf8")).toBe("scratch screen");
    expect(statSync(join(f.reportDir, "evidence")).mode & 0o777).toBe(0o700);
    expect(statSync(evidenceDir ?? "").mode & 0o777).toBe(0o700);
  });

  it("cleans PASS without retaining evidence", () => {
    const f = fixture();
    expect(settleScenarioFiles({ ...f, outcome: "PASS", keep: false, transcript: "", screen: "" })).toBeNull();
    expect(existsSync(f.runDir)).toBe(false);
    expect(existsSync(f.reportDir)).toBe(false);
  });

  it("honors explicit keep for a PASS and names its retained directory", () => {
    const f = fixture();
    expect(settleScenarioFiles({ ...f, outcome: "PASS", keep: true, transcript: "", screen: "" })).toBe(f.runDir);
    expect(existsSync(f.runDir)).toBe(true);
  });
});
