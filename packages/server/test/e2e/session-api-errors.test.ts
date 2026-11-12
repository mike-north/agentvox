/** The scratch session's own API failures can leave a scenario's failure without a verdict. */
import { describe, expect, it } from "vitest";
import { runExitCode } from "../../e2e/harness/run-exit.js";
import { classifySessionFailure } from "../../e2e/harness/session-api-errors.js";

const start = Date.parse("2026-11-10T10:00:00.000Z");
const end = Date.parse("2026-11-10T10:01:00.000Z");
const record = (timestamp: string) => JSON.stringify({ type: "system", subtype: "api_error", retryAttempt: 1, timestamp });

describe("scratch session API errors", () => {
  it("confounds a failure when a retry was recorded during the scenario", () => {
    expect(classifySessionFailure("FAIL", record("2026-11-10T10:00:10.000Z"), start, end)).toEqual({ outcome: "CONFOUNDED", evidence: "scratch session API error at +10.0s" });
  });
  it("exits without a pass when the only scenario is confounded", () => {
    const result = classifySessionFailure("FAIL", record("2026-11-10T10:00:10.000Z"), start, end);
    expect(runExitCode([result.outcome], 0)).toBe(3);
  });
  it("keeps a failure without an API error", () => {
    expect(classifySessionFailure("FAIL", "", start, end).outcome).toBe("FAIL");
  });
  it("does not count a retry before the scenario", () => {
    expect(classifySessionFailure("FAIL", record("2026-11-10T09:59:59.000Z"), start, end).outcome).toBe("FAIL");
  });
  it("does not change a pass", () => {
    expect(classifySessionFailure("PASS", record("2026-11-10T10:00:10.000Z"), start, end).outcome).toBe("PASS");
  });
});
