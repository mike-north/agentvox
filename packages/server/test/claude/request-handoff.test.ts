/**
 * Tests for the request handoff: the bridge-side half of the pull path by which the bound
 * session's plugin claims spoken requests (design: docs/superpowers/specs/2026-11-02-idle-session-delivery.md).
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_ATTACH_WINDOW_MS, RequestHandoff } from "../../src/claude/request-handoff.js";

const T0 = 1_700_000_000_000;

function handoff(): { h: RequestHandoff; clock: { now: number } } {
  const clock = { now: T0 };
  return { h: new RequestHandoff({ now: () => clock.now }), clock };
}

describe("RequestHandoff", () => {
  describe("attachment", () => {
    it("knows no session until one polls", () => {
      const { h } = handoff();
      expect(h.isAttached("s1")).toBe(false);
    });

    it("counts a session as attached for the attach window after its last poll", () => {
      const { h, clock } = handoff();
      h.claim("s1");
      clock.now += DEFAULT_ATTACH_WINDOW_MS;
      expect(h.isAttached("s1")).toBe(true);
      clock.now += 1;
      expect(h.isAttached("s1")).toBe(false);
    });

    it("tracks sessions apart", () => {
      const { h } = handoff();
      h.claim("s1");
      expect(h.isAttached("s2")).toBe(false);
    });

    it("honours a configured window", () => {
      const clock = { now: T0 };
      const h = new RequestHandoff({ now: () => clock.now, attachWindowMs: 500 });
      h.claim("s1");
      clock.now += 501;
      expect(h.isAttached("s1")).toBe(false);
    });
  });

  describe("claiming", () => {
    it("hands out requests oldest first, each exactly once", () => {
      const { h } = handoff();
      h.offer({ id: "d_1", text: "first" });
      h.offer({ id: "d_2", text: "second" });
      expect(h.pendingCount).toBe(2);
      expect(h.claim("s1")).toEqual({ id: "d_1", text: "first" });
      expect(h.claim("s1")).toEqual({ id: "d_2", text: "second" });
      expect(h.claim("s1")).toBeNull();
      expect(h.pendingCount).toBe(0);
    });

    it("replaces a request offered again under the same id instead of duplicating it", () => {
      const { h } = handoff();
      h.offer({ id: "d_1", text: "first try" });
      h.offer({ id: "d_1", text: "second try" });
      expect(h.pendingCount).toBe(1);
      expect(h.claim("s1")).toEqual({ id: "d_1", text: "second try" });
    });
  });

  describe("withdrawing", () => {
    it("takes a pending request back so a later claim never sees it", () => {
      const { h } = handoff();
      h.offer({ id: "d_1", text: "lost" });
      expect(h.withdraw("d_1")).toBe(true);
      expect(h.claim("s1")).toBeNull();
    });

    it("reports false for a request that is not pending (already claimed or unknown)", () => {
      const { h } = handoff();
      h.offer({ id: "d_1", text: "x" });
      h.claim("s1");
      expect(h.withdraw("d_1")).toBe(false);
      expect(h.withdraw("never")).toBe(false);
    });

    it("leaves other pending requests in place", () => {
      const { h } = handoff();
      h.offer({ id: "d_1", text: "a" });
      h.offer({ id: "d_2", text: "b" });
      h.withdraw("d_1");
      expect(h.claim("s1")).toEqual({ id: "d_2", text: "b" });
    });
  });

  it("forgets requests and attachments on clear (a re-bind)", () => {
    const { h } = handoff();
    h.offer({ id: "d_1", text: "a" });
    h.claim("s1");
    h.offer({ id: "d_2", text: "b" });
    h.clear();
    expect(h.pendingCount).toBe(0);
    expect(h.isAttached("s1")).toBe(false);
    expect(h.claim("s1")).toBeNull();
  });
});
