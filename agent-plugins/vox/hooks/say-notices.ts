/**
 * The display-only part of bridge say notices: a strict dependency-free wire reader and one-line
 * formatter for the mod. It never calls tools, submits prompts, writes files or records history.
 * The canonical schema lives in @agtvox/contracts; contract tests pin this sandbox-safe mirror.
 * @see ../../../docs/superpowers/specs/2026-11-09-spoken-reply-notices.md
 */

/** One bridge-origin outcome addressed to the calling session, not a receipt of audio playout. */
export interface SayNotice {
  readonly run: string;
  readonly sessionId: string;
  readonly text: string;
  readonly outcome: "sent" | "no-live-call" | "invalid-input";
}

/** Maximum entire display line, in Unicode code points, including the icon, reason and ellipsis. */
export const SAY_NOTICE_MAX_POINTS = 240;
/**
 * The shortest hold that counts as the bridge having kept a request open (its hold is 750 ms).
 * A request answered with no notice sooner than this was cut short or never admitted, so the
 * mod waits for its next tick instead of opening another at once.
 */
export const SAY_NOTICE_MIN_HELD_MS = 500;
/** The dedicated ephemeral read, independent of snapshot and command-answer semantics. */
export const SAY_NOTICE_PATH = "/api/surface/say-notice";

/** Only JSON objects can carry notice fields; arrays and null are not partially trusted. */
function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads a whole strict response or draws nothing; malformed fields never become display text. */
export function parseSayNotice(text: string): SayNotice | null {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return null; }
  if (!object(raw) || Object.keys(raw).length !== 1 || !Object.hasOwn(raw, "notice")) return null;
  const notice = raw["notice"];
  if (notice === null) return null;
  if (!object(notice) || Object.keys(notice).length !== 4 ||
    !["run", "sessionId", "text", "outcome"].every((key) => Object.hasOwn(notice, key))) return null;
  const { run, sessionId, text: supplied, outcome } = notice;
  if (typeof run !== "string" || run === "" || typeof sessionId !== "string" || sessionId === "" ||
    typeof supplied !== "string" || (outcome !== "sent" && outcome !== "no-live-call" && outcome !== "invalid-input")) return null;
  return { run, sessionId, text: supplied, outcome };
}

/** Keeps the entire notice to one safe line; sent describes handoff, never confirmed playout. */
export function formatSayNotice(notice: SayNotice): string {
  const text = notice.text.replace(/\s+/gu, " ").replace(/\p{Cc}/gu, "").trim();
  const prefix = notice.outcome === "sent" ? "🔊 " : `🔇 Not spoken (${notice.outcome}): `;
  const points = Array.from((prefix + text).trimEnd());
  return points.length <= SAY_NOTICE_MAX_POINTS
    ? points.join("")
    : `${points.slice(0, SAY_NOTICE_MAX_POINTS - 1).join("")}…`;
}
