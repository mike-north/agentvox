/**
 * Pure work and conversation background for a new voice session, bounded by the character ceiling and
 * the voice service's shared append budget. The router owns provenance and lifecycle; this
 * formatter describes its observations without inferring task success or promising speech
 * delivery. Only accepted say inputs are quoted as the agent's results. The work brief can also
 * quote a request, a tool step and a possible question, each labelled as what it is; whether the
 * terminal's own text may be among them is the router's to decide ({@link WorkBriefSource.scope}).
 *
 * The voice model may read background back, so nothing in it is a phrase the bridge acts on: the
 * user's words are set in as every frame quotes them (`openai/prompt.ts` `quotedUserWords`, which
 * names a stop or hang-up phrase), as are steps and questions (`reportedText`). A say line, the
 * agent's text set in as other outside text is (`untrustedText`) and accepted whole by the `say`
 * guard, is left out when its cut holds a phrase or the pending codeword (`core/triggers.ts`
 * `containsTriggerPhrase`). The work brief leaves out any excerpt that holds the codeword.
 */
import { estimateSayTokens, maskReplyTokens, SAY_TOKEN_BUDGET } from "@agtvox/contracts";
import { redact } from "../observability/redact.js";
import { quotedUserWords, reportedText, untrustedText } from "../openai/prompt.js";
import { containsCodeword, containsTriggerPhrase } from "./triggers.js";
import type { UserTurn } from "./turns.js";

/**
 * Independent character ceiling for the whole background append. The shared token budget is the
 * service-safety bound; this ceiling also keeps ASCII-heavy recaps concise. The facts, which are
 * counts, always fit; the newest user turn and then the say line are cut to fit what is left, and
 * earlier turns are added while they fit whole.
 */
export const RECAP_MAX_CHARS = 1400;

/** Longest a turn or the say line is quoted, in code points, before naming and before any cut to fit. */
const CONTEXT_MAX_POINTS = 240;

/** How many recent reports can share a brief alongside the request, step and outstanding items. */
export const WORK_BRIEF_REPORTS = 3;

/** A trailing question is evidence of a possible decision, not evidence the terminal is blocked. */
export function possibleQuestion(text: string): string | null {
  const trimmed = text.trimEnd();
  if (!/[?？]$/u.test(trimmed)) return null;
  const safe = redact(maskReplyTokens(trimmed));
  return untrustedText(safe.slice(safe.lastIndexOf("\n") + 1), CONTEXT_MAX_POINTS) || null;
}

/** Evidence held for the current binding, sampled before a call can receive audio. */
export interface WorkBriefSource {
  /**
   * What the brief may draw on. `spoken` holds only requests made by voice, `say` reports and
   * permission state, and says so, since newer work may have been typed; `session` adds the
   * terminal's own work.
   */
  readonly scope: "spoken" | "session";
  /** Latest observed user request that entered the session: a spoken one in `spoken` scope, either in `session`. */
  readonly task: string | null;
  /** State inferred from bound session events, as of setup. Null means there is no state evidence. */
  readonly activity: "busy" | "idle" | null;
  /** Latest tool step observed for that work. It establishes neither success nor current activity. */
  readonly step: { readonly text: string; readonly ageSeconds: number } | null;
  /** Accepted reports in arrival order. A report does not establish that the caller heard it. */
  readonly reports: readonly string[];
  /** A question the session may still be waiting on, inferred from its most recent relevant text. */
  readonly question: string | null;
  /** Permission waiting at setup, independent of whether the new call can answer it. */
  readonly permission: "terminal" | "voice" | null;
  /** The previous or current call's active consent word, which must stay out of the brief. */
  readonly codeword: string | null;
}

/** Builds silent work context within the same budget as the conversation recap. */
export function buildWorkBrief(source: WorkBriefSource): string | null {
  const heading = "# Work at call setup";
  const spokenOnly = source.scope === "spoken";
  const lines = [heading];
  if (spokenOnly) lines.push("This covers only requests made by voice, spoken reports and permission state. Work typed in the terminal is not included, so check with the terminal about it.");
  const factsFrom = lines.length;
  if (source.activity !== null) lines.push(`Last known session state at setup: ${source.activity}.`);
  if (source.permission === "terminal") lines.push("The session was waiting for a permission answer in the terminal at setup.");
  if (source.permission === "voice") lines.push("A permission prompt was pending at setup. Follow current permission instructions for where it can be answered.");

  // Bound each field before fitting the whole brief so one long excerpt leaves room for other facts.
  const excerpts = [
    { label: spokenOnly ? "Latest request made by voice" : "Latest user request in the session", raw: source.task, points: 128, format: quotedUserWords },
    { label: "Possible open question", raw: source.question, points: 100, format: reportedText },
    ...source.reports.slice(-WORK_BRIEF_REPORTS).reverse().map((raw) => ({
      label: "Recent reported result", raw, points: 80, format: (text: string, max: number) => sayQuote(text, max, source.codeword),
    })),
    ...(source.step === null ? [] : [{
      label: `Last observed step (${String(source.step.ageSeconds)} seconds before setup)`,
      raw: source.step.text, points: 88, format: reportedText,
    }]),
  ];
  // Shorten excerpts together under pressure, so an expensive quote cannot crowd out all reports.
  for (const limit of [128, 80, 48, 24, 12, 4]) {
    const observations = excerpts.flatMap(({ label, raw, points, format }) => {
      if (raw === null) return [];
      const quote = format(redact(maskReplyTokens(raw)), Math.min(points, limit));
      if (!quote || (source.codeword !== null && containsCodeword(quote, source.codeword))) return [];
      return [`${label}: "${quote}"`];
    });
    const brief = [...lines, ...observations].join("\n");
    if (brief.length <= RECAP_MAX_CHARS && estimateSayTokens(brief) <= SAY_TOKEN_BUDGET) {
      return lines.length + observations.length === factsFrom ? null : brief;
    }
  }
  return lines.length === factsFrom ? null : lines.join("\n");
}

/** Numeric observations during one call gap, not a task record or a store of missed speech. */
export interface GapFacts {
  readonly turnsEnded: number;
  readonly requestsEnded: number;
  readonly notTakenUp: number;
  readonly trackingLost: number;
}

/** Current-conversation observations; eligibility and gap consumption belong to the router. */
export interface RecapSource {
  readonly agentName: string;
  /** User speech is conversational context, never evidence of an agent result. */
  readonly turns: readonly UserTurn[];
  /** A session turn is observed open; pending delivery alone cannot establish this. */
  readonly openTurn: boolean;
  /** Requests still awaiting confirmation that the session took them up. */
  readonly waiting: number;
  /** Taken-up requests still tracked, without assuming they remain in an open turn. */
  readonly takenUp: number;
  /** Earlier accepted say input; acceptance establishes neither playback nor that it was heard. */
  readonly sayText: string | null;
  /** Endings during the latest gap, absent once successfully handed to the resumed voice. */
  readonly gap: GapFacts | null;
  /** The pending permission's codeword, null when none is pending: a say line holding it is left out. */
  readonly codeword: string | null;
}

/**
 * Whether one more line keeps the complete recap inside both independent append bounds.
 */
function fitsRecap(parts: readonly string[], line: string): boolean {
  const recap = [...parts, line].join("\n");
  return recap.length <= RECAP_MAX_CHARS && estimateSayTokens(recap) <= SAY_TOKEN_BUDGET;
}

/**
 * The longest line `line(max)` gives that keeps the complete recap within its bounds, cutting its
 * text to fewer code points until it does; null when none fits or `line` leaves the text out.
 */
function fitted(parts: readonly string[], line: (max: number) => string | null): string | null {
  for (let max = CONTEXT_MAX_POINTS; max > 0; max -= 1) {
    const text = line(max);
    if (text === null) return null;
    if (fitsRecap(parts, text)) return text;
  }
  return null;
}

/**
 * The agent's say text as the recap quotes it, cut to `max` code points; null when that is empty or
 * holds a phrase or `codeword`. The text passed the guard whole, but a cut can still leave a
 * phrase behind ("Hanging upstairs" cut to "Hanging up…"), and the codeword may be newer than the say.
 */
function sayQuote(sayText: string, max: number, codeword: string | null): string | null {
  const say = untrustedText(redact(maskReplyTokens(sayText)), max);
  return say === "" || containsTriggerPhrase(say, codeword) ? null : say;
}

/** Silent background, or null when there are no eligible facts or conversational context. */
export function buildRecap(source: RecapSource): string | null {
  const turns = source.turns.map((t) => redact(maskReplyTokens(t.text))).filter((text) => untrustedText(text, CONTEXT_MAX_POINTS) !== "").slice(-6);
  const sayText = source.sayText ?? "";
  const hasSay = sayQuote(sayText, CONTEXT_MAX_POINTS, source.codeword) !== null;
  const gap = source.gap;
  const hasEndings = gap !== null && Object.values(gap).some((count) => count > 0);
  if (turns.length === 0 && !hasSay && !source.openTurn && source.waiting === 0 && source.takenUp === 0 && !hasEndings) return null;

  const parts = [
    "Background only: resuming an interrupted conversation. Do not announce or summarize this. " +
    "Open with a brief casual greeting, then wait. Use these facts when asked; context is partial, not a complete history.",
    "Turn ending does not establish task success. Never promise later commentary or playback.",
  ];
  if (source.openTurn) parts.push("A session turn is still open; queued requests need not belong to it.");
  if (source.waiting > 0) parts.push(`${String(source.waiting)} requests await take-up confirmation.`);
  if (source.takenUp > 0) parts.push(`${String(source.takenUp)} taken-up requests remain tracked.`);
  if (hasEndings) {
    parts.push(
      `During the call gap: ${String(gap.turnsEnded)} turns ended; ${String(gap.requestsEnded)} requests had their turns end; ` +
      `${String(gap.notTakenUp)} requests ended without confirmed take-up; ${String(gap.trackingLost)} taken-up requests lost tracking.`,
    );
  }
  if (gap !== null) parts.push("No stored say result from the gap; do not invent the outcome.");
  // Reserve the newest user context before earlier say context; neither may displace the facts.
  const newest = turns.pop();
  const newestLine = newest === undefined ? null : fitted(parts, (max) => `User context: ${quotedUserWords(newest, max)}`);
  if (newestLine !== null) parts.push(newestLine);
  const sayLine = fitted(parts, (max) => {
    const say = sayQuote(sayText, max, source.codeword);
    return say === null ? null : `${source.agentName} previously supplied to say: "${say}"`;
  });
  if (sayLine !== null) parts.push(sayLine);
  for (const turn of turns.reverse()) {
    const line = `Earlier user context: ${quotedUserWords(turn, CONTEXT_MAX_POINTS)}`;
    if (fitsRecap(parts, line)) parts.push(line);
  }
  return parts.join("\n");
}
