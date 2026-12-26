/**
 * Canonical shape of the transient say hand-off carried on a poll answer: no cursor, sequence or
 * arbitrary capability output can be smuggled into this dedicated record.
 * @see ../../../docs/superpowers/specs/2026-11-09-spoken-reply-notices.md
 * @see ../../../docs/superpowers/specs/2026-11-09-reply-token.md ("The spoken-reply notice line")
 */
import { expect, it } from "vitest";
import { SAY_NOTICE_OUTCOMES, sayNoticeSchema, sayNoticesSchema } from "../src/index.js";

const RECORD = { sessionId: "s", text: "Done.", outcome: "sent" } as const;

it("reports handoff and delivery failures without claiming playout", () => {
  expect([...SAY_NOTICE_OUTCOMES]).toEqual([
    "sent",
    "no-live-call",
    "kept-for-next-call",
    "reply-token-refused",
    "append-rejected",
    "not-heard",
  ]);
  expect(sayNoticeSchema.safeParse(RECORD).success).toBe(true);
  expect(sayNoticeSchema.safeParse({ ...RECORD, outcome: "kept-for-next-call" }).success).toBe(true);
  expect(sayNoticeSchema.safeParse({ ...RECORD, outcome: "append-rejected" }).success).toBe(true);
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
