/**
 * Transient display hand-offs for the session that spoke: what the bridge did with a `say` call,
 * carried once on that session's own poll answer. These records are neither agent capability
 * results nor bridge state nor command answers: they have no sequence or cursor, are never
 * replayed, and exist only until the bound session's plugin collects them or a few seconds pass.
 * @see ../../../docs/superpowers/specs/2026-11-09-spoken-reply-notices.md
 */
import { z } from "zod";

/**
 * What the bridge did with an attributable `say` call. `sent` is the handoff to an open voice
 * transport, never confirmed playout or display; `no-live-call` means no call could accept it;
 * `kept-for-next-call` means the call dropped before the reply was spoken and the bridge kept it to
 * offer on the user's next call (it can still be let go first, by a newer reply, a bind to another
 * session or the user ending the conversation, so the notice only says it may be offered);
 * `reply-token-refused` means a call was live but the say did not carry its reply token, so
 * something in the session tried to speak and was stopped. `append-rejected` corrects an earlier
 * handoff when the voice transport later reports that it refused a waiting standby note,
 * or refused a reply both times it was offered. `not-heard` means the bridge could not confirm that
 * a cued reply, or one refused at first and offered again, was spoken.
 *
 * @public
 */
export const SAY_NOTICE_OUTCOMES = ["sent", "no-live-call", "kept-for-next-call", "reply-token-refused", "append-rejected", "not-heard"] as const;
/** One of {@link SAY_NOTICE_OUTCOMES}: what the bridge did with an attributable `say` call. @public */
export type SayNoticeOutcome = (typeof SAY_NOTICE_OUTCOMES)[number];

/** One hand-off: the text the bridge held for the attempt, the outcome, and whose it is. @public */
export const sayNoticeSchema = z.strictObject({
  sessionId: z.string().min(1),
  text: z.string(),
  outcome: z.enum(SAY_NOTICE_OUTCOMES),
});
/** One transient display hand-off for the session that spoke ({@link sayNoticeSchema}). @public */
export type SayNotice = z.infer<typeof sayNoticeSchema>;

/**
 * The poll answer's `notices` part: transient display hand-offs for the caller's own session,
 * oldest first. Present only on the bound session's plugin poll and only when non-empty.
 *
 * @public
 */
export const sayNoticesSchema = z.array(sayNoticeSchema);
