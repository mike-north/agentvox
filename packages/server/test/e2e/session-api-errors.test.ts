/** The scratch session's own API failures can leave a scenario's failure without a verdict. */
import { describe, expect, it } from "vitest";
import { runExitCode } from "../../e2e/harness/run-exit.js";
import { classifySessionFailure } from "../../e2e/harness/session-api-errors.js";

const start = Date.parse("2026-11-10T10:00:00.000Z");
const end = Date.parse("2026-11-10T10:01:00.000Z");
const record = (timestamp: string) => JSON.stringify({ type: "system", subtype: "api_error", retryAttempt: 1, timestamp });
const retry = record("2026-11-10T10:00:10.000Z");
const passed = [{ name: "observed", ok: true, evidence: "observed" }];
const failed = [{ name: "wrong behavior", ok: false, evidence: "observed" }];

describe("scratch session API errors", () => {
  it("keeps a failed check as FAIL even when an API retry occurred", () => {
    expect(classifySessionFailure("stopped", failed, retry, start, end).outcome).toBe("FAIL");
  });
  it("confounds an early stop with no failed check when a retry was recorded", () => {
    expect(classifySessionFailure("stopped", passed, retry, start, end)).toEqual({ outcome: "CONFOUNDED", evidence: "scratch session API error at +10.0s" });
  });
  it("exits without a pass when the only scenario is confounded", () => {
    const result = classifySessionFailure("stopped", passed, retry, start, end);
    expect(runExitCode([result.outcome], 0)).toBe(3);
  });
  it("keeps an early stop without an API error as FAIL", () => {
    expect(classifySessionFailure("stopped", passed, "", start, end).outcome).toBe("FAIL");
  });
  it("does not count a retry before the scenario", () => {
    expect(classifySessionFailure("stopped", passed, record("2026-11-10T09:59:59.000Z"), start, end).outcome).toBe("FAIL");
  });
  it("does not change a pass", () => {
    expect(classifySessionFailure(null, passed, retry, start, end).outcome).toBe("PASS");
  });
  it("keeps a failed check as FAIL even when the scenario did not stop early", () => {
    expect(classifySessionFailure(null, failed, retry, start, end).outcome).toBe("FAIL");
  });
});
