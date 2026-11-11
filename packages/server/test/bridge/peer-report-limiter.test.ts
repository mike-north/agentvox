/**
 * The bound on logged peer reports: a repeat of a surface's previous report is dropped, at most
 * the cap are admitted per call, and exactly one report per call is told it crossed the cap.
 * Expected values follow the module's stated contract, written by hand.
 */
import { describe, expect, it } from "vitest";
import { PEER_REPORTS_LOGGED_PER_CALL, PeerReportLimiter } from "../../src/bridge/peer-report-limiter.js";

describe("PeerReportLimiter", () => {
  it("caps logged reports per call at 100", () => {
    expect(PEER_REPORTS_LOGGED_PER_CALL).toBe(100);
  });

  it("admits a first report and drops an identical next one from the same surface", () => {
    const limiter = new PeerReportLimiter();
    expect(limiter.admit("call-1", "p1", "connected/connected").outcome).toBe("logged");
    expect(limiter.admit("call-1", "p1", "connected/connected").outcome).toBe("repeat");
    expect(limiter.admit("call-1", "p1", "failed/failed").outcome).toBe("logged");
  });

  it("compares a report only with the same surface's previous one", () => {
    const limiter = new PeerReportLimiter();
    limiter.admit("call-1", "p1", "connected/connected");
    expect(limiter.admit("call-1", "p2", "connected/connected").outcome).toBe("logged");
  });

  it("stops admitting after the limit and flags the first report over it once", () => {
    const limiter = new PeerReportLimiter(3);
    const outcomes = ["a", "b", "a", "b", "a", "b"].map((s) => limiter.admit("call-1", "p1", s));
    expect(outcomes.map((o) => o.outcome)).toEqual(["logged", "logged", "logged", "limit", "limit", "limit"]);
    expect(outcomes.map((o) => o.firstOverLimit)).toEqual([false, false, false, true, false, false]);
  });

  it("starts a fresh count, and forgets the previous report, for another call", () => {
    const limiter = new PeerReportLimiter(1);
    limiter.admit("call-1", "p1", "a");
    expect(limiter.admit("call-1", "p1", "b").outcome).toBe("limit");
    expect(limiter.admit("call-2", "p1", "b")).toEqual({ outcome: "logged", firstOverLimit: false });
  });
});
