/**
 * The bound on logged peer reports: a repeat of a surface's previous report is dropped, at most
 * the cap are admitted per call, and exactly one report per call is told it crossed the cap.
 * Expected values follow the module's stated contract, written by hand.
 */
import { describe, expect, it } from "vitest";
import {
  PEER_REPORTS_LOGGED_PER_CALL,
  PEER_REPORT_KEYS_REMEMBERED,
  PEER_REPORT_SURFACES_REMEMBERED,
  PeerReportLimiter,
} from "../../src/bridge/peer-report-limiter.js";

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

  it("gives another call its own budget", () => {
    const limiter = new PeerReportLimiter(1);
    limiter.admit("call-1", "p1", "a");
    expect(limiter.admit("call-1", "p1", "b").outcome).toBe("limit");
    expect(limiter.admit("call-2", "p1", "b")).toEqual({ outcome: "logged", firstOverLimit: false });
  });

  // Bug (the cap could be bypassed): state was kept for one key at a time, so two surfaces
  // reporting alternately, under different keys, reset the count and the repeat memory every time
  // and all of their reports were admitted.
  it("regression: interleaving two surfaces under two keys never gets past either key's cap", () => {
    const limiter = new PeerReportLimiter(3);
    const admitted = { held: 0, none: 0 };
    const flagged = { held: 0, none: 0 };
    for (let i = 0; i < 40; i += 1) {
      const states = i % 4 < 2 ? "a" : "b";
      const held = limiter.admit("call-1", "p1", states);
      const none = limiter.admit("no call", "p2", states);
      if (held.outcome === "logged") admitted.held += 1;
      if (none.outcome === "logged") admitted.none += 1;
      if (held.firstOverLimit) flagged.held += 1;
      if (none.firstOverLimit) flagged.none += 1;
    }
    expect(admitted).toEqual({ held: 3, none: 3 });
    expect(flagged).toEqual({ held: 1, none: 1 });
  });

  it("regression: interleaving identical reports under two keys still drops the repeats", () => {
    const limiter = new PeerReportLimiter(3);
    let admitted = 0;
    for (let i = 0; i < 40; i += 1) {
      if (limiter.admit("call-1", "p1", "same").outcome === "logged") admitted += 1;
      if (limiter.admit("no call", "p2", "same").outcome === "logged") admitted += 1;
    }
    expect(admitted).toBe(2);
  });

  it("shares one budget among the surfaces reporting under one key", () => {
    const limiter = new PeerReportLimiter(3);
    const outcomes = ["p1", "p2", "p3", "p4", "p5"].map((surface) => limiter.admit("call-1", surface, "a").outcome);
    expect(outcomes).toEqual(["logged", "logged", "logged", "limit", "limit"]);
  });

  it("remembers at most 8 keys, forgetting the least recently used", () => {
    expect(PEER_REPORT_KEYS_REMEMBERED).toBe(8);
    const limiter = new PeerReportLimiter(1);
    limiter.admit("k0", "p1", "a");
    for (let i = 1; i <= PEER_REPORT_KEYS_REMEMBERED; i += 1) limiter.admit(`k${String(i)}`, "p1", "a");
    // k0 was pushed out by eight newer keys, so it starts afresh; k8, the newest, is still spent.
    expect(limiter.admit("k0", "p1", "b").outcome).toBe("logged");
    expect(limiter.admit("k8", "p1", "b").outcome).toBe("limit");
  });

  it("remembers the latest report of at most 16 surfaces per key", () => {
    expect(PEER_REPORT_SURFACES_REMEMBERED).toBe(16);
    const limiter = new PeerReportLimiter(1000);
    for (let i = 0; i < 17; i += 1) limiter.admit("call-1", `p${String(i)}`, "a");
    // p0 fell out of memory, so its identical report is no longer recognised as a repeat; p16 is.
    expect(limiter.admit("call-1", "p0", "a").outcome).toBe("logged");
    expect(limiter.admit("call-1", "p16", "a").outcome).toBe("repeat");
  });

  it("keeps a surface that just repeated its report from being evicted", () => {
    const limiter = new PeerReportLimiter(18);
    for (let i = 0; i < PEER_REPORT_SURFACES_REMEMBERED; i += 1) {
      limiter.admit("no call", `p${String(i)}`, "a");
    }
    expect(limiter.admit("no call", "p0", "a").outcome).toBe("repeat");
    expect(limiter.admit("no call", "p16", "a").outcome).toBe("logged");
    expect(limiter.admit("no call", "p0", "a").outcome).toBe("repeat");
    // Only the 17 distinct surfaces' first reports spent the budget, leaving one slot.
    expect(limiter.admit("no call", "p0", "b").outcome).toBe("logged");
  });
});
