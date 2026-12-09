/**
 * The display-only part of bridge say notices: a strict dependency-free wire reader and one-line
 * formatter for the mod. It never calls tools, submits prompts, writes files or records history.
 * The canonical schema lives in @agtvox/contracts; contract tests pin this sandbox-safe mirror.
 * @see ../../../docs/superpowers/specs/2026-11-09-spoken-reply-notices.md
 */

/** The outcomes a notice can report; pinned to the shared contract by say-notices.spec.ts. */
export const SAY_NOTICE_OUTCOMES = ["sent", "no-live-call", "kept-for-next-call", "reply-token-refused", "append-rejected", "not-heard"] as const;
/** The record's keys, exactly; pinned to the shared contract by say-notices.spec.ts. */
export const SAY_NOTICE_KEYS = ["sessionId", "text", "outcome"] as const;
/** The header naming this plugin's own session, which asks the bridge for that session's notices. */
export const SESSION_ID_HEADER = "x-agentvox-session-id";

/** One bridge-origin outcome addressed to the calling session, not a receipt of audio playout. */
export interface SayNotice {
  readonly sessionId: string;
  readonly text: string;
  readonly outcome: (typeof SAY_NOTICE_OUTCOMES)[number];
}

/** Maximum entire display line, in Unicode code points, including the icon, reason and ellipsis. */
export const SAY_NOTICE_MAX_POINTS = 240;

/**
 * Replaces a control or format character with nothing, except the format characters that shape
 * text rather than reorder or hide it: the joiner inside emoji sequences (U+200D), the non-joiner
 * that Persian and Indic words need (U+200C), and the tag run that spells flag emoji
 * (U+E0020 to U+E007F). Bidirectional overrides, isolates and zero-width spaces are removed.
 */
function keepJoiningFormat(mark: string): string {
  const point = mark.codePointAt(0) ?? 0;
  return point === 0x200d || point === 0x200c || (point >= 0xe0020 && point <= 0xe007f) ? mark : "";
}

/**
 * What a reply kept for the next call is drawn after: not lost, and not promised. "May" stays
 * because the bridge can still let the reply go before any next call (a newer reply, a bind to
 * another session, the user ending the conversation).
 */
export const KEPT_NOTICE_PREFIX = "🔇 Not spoken yet: the call dropped; it may be offered on your next call: ";

/**
 * Keeps the entire notice to one safe line. `sent` is drawn as 📨, a reply handed to the call: the
 * voice model may still hold or drop it, so the mark never claims the reply was spoken.
 */
export function formatSayNotice(notice: SayNotice): string {
  const text = notice.text.replace(/\s+/gu, " ").replace(/[\p{Cc}\p{Cf}]/gu, keepJoiningFormat).trim();
  const prefix =
    notice.outcome === "sent"
      ? "📨 "
      : notice.outcome === "kept-for-next-call"
        ? KEPT_NOTICE_PREFIX
        : notice.outcome === "append-rejected"
          ? "🔇 Not spoken (call refused the note): "
          : notice.outcome === "not-heard"
            ? "🔇 Speech not confirmed: "
            : `🔇 Not spoken (${notice.outcome}): `;
  const points = Array.from((prefix + text).trimEnd());
  return points.length <= SAY_NOTICE_MAX_POINTS
    ? points.join("")
    : `${points.slice(0, SAY_NOTICE_MAX_POINTS - 1).join("")}…`;
}
