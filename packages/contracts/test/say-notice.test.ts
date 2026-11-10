/**
 * Canonical shape of the transient say hand-off carried on a poll answer: no cursor, sequence or
 * arbitrary capability output can be smuggled into this dedicated record.
 * @see ../../../docs/superpowers/specs/2026-11-09-spoken-reply-notices.md
 */
import { expect, it } from "vitest";
import { SAY_NOTICE_OUTCOMES, sayNoticeSchema, sayNoticesSchema } from "../src/index.js";

const RECORD = { sessionId: "s", text: "Done.", outcome: "sent" } as const;

it("reports only a handoff or a missing call, never playout or a refusal", () => {
  expect([...SAY_NOTICE_OUTCOMES]).toEqual(["sent", "no-live-call"]);
  expect(sayNoticeSchema.safeParse(RECORD).success).toBe(true);
  for (const outcome of ["played", "invalid-input", "not-bound-session"]) {
    expect(sayNoticeSchema.safeParse({ ...RECORD, outcome }).success).toBe(false);
  }
});
it("accepts a list of records and nothing that carries a cursor, sequence or other field", () => {
  expect(sayNoticesSchema.safeParse([RECORD, { ...RECORD, outcome: "no-live-call" }]).success).toBe(true);
  expect(sayNoticesSchema.safeParse([]).success).toBe(true);
  for (const extra of [{ seq: 1 }, { run: "r" }, { answers: [] }]) {
    expect(sayNoticesSchema.safeParse([{ ...RECORD, ...extra }]).success).toBe(false);
  }
  expect(sayNoticeSchema.safeParse({ ...RECORD, sessionId: "" }).success).toBe(false);
  expect(sayNoticesSchema.safeParse({ notices: [RECORD] }).success).toBe(false);
});
