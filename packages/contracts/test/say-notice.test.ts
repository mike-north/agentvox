/**
 * Canonical shape of session-scoped transient notices; no cursor, text persistence or arbitrary
 * capability output can be smuggled into this dedicated wire record.
 * @see ../../../docs/superpowers/specs/2026-11-09-spoken-reply-notices.md
 */
import { expect, it } from "vitest";
import { sayNoticeRequestSchema, sayNoticeResponseSchema } from "../src/index.js";

it("accepts one session request and rejects an empty identity or replay cursor", () => {
  expect(sayNoticeRequestSchema.parse({ sessionId: "caller" })).toEqual({ sessionId: "caller" });
  expect(sayNoticeRequestSchema.safeParse({ sessionId: "" }).success).toBe(false);
  expect(sayNoticeRequestSchema.safeParse({ sessionId: "caller", seen: 1 }).success).toBe(false);
});
it("does not confuse handoff with playout, or accept an acknowledgement queue as notices", () => {
  expect(sayNoticeResponseSchema.safeParse({ notice: { run: "r", sessionId: "s", text: "Done.", outcome: "sent" } }).success).toBe(true);
  expect(sayNoticeResponseSchema.safeParse({ notice: { run: "r", sessionId: "s", text: "Done.", outcome: "played" } }).success).toBe(false);
  expect(sayNoticeResponseSchema.safeParse({ notice: null, answers: [] }).success).toBe(false);
});
