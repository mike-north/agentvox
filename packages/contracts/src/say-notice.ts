/**
 * Transient, session-addressed say outcomes for the vox mod's display. These records are neither
 * agent capability results nor state/command answers: they exist only on an active HTTP response,
 * never in a replay queue or event log. The bridge run identifies origin, not a replay cursor.
 * @see ../../../docs/superpowers/specs/2026-11-09-spoken-reply-notices.md
 */
import { z } from "zod";

/** Reasons the bound session can truthfully display after the bridge receives an attempt. */
export const SAY_NOTICE_OUTCOMES = ["sent", "no-live-call", "invalid-input"] as const;
export type SayNoticeOutcome = (typeof SAY_NOTICE_OUTCOMES)[number];

/** Strict wire record; sent is transport handoff, not playout or presentation acknowledgement. */
export const sayNoticeSchema = z.strictObject({
  run: z.string().min(1),
  sessionId: z.string().min(1),
  text: z.string(),
  outcome: z.enum(SAY_NOTICE_OUTCOMES),
});
export type SayNotice = z.infer<typeof sayNoticeSchema>;

/** A mod's exact session identity, independent of surface command and snapshot cursors. */
export const sayNoticeRequestSchema = z.strictObject({ sessionId: z.string().min(1) });
/** Null means this request ended without a notice; it conveys no past or future outcome. */
export const sayNoticeResponseSchema = z.strictObject({ notice: sayNoticeSchema.nullable() });
export type SayNoticeResponse = z.infer<typeof sayNoticeResponseSchema>;
