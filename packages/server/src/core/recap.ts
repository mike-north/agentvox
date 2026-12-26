/**
 * Pure background for a resumed voice session, bounded by both the local character ceiling and
 * the voice service's shared append budget. The router owns provenance and lifecycle; this
 * formatter describes its observations without inferring task success or promising speech
 * delivery. Only accepted say inputs supply agent-result quotations.
 *
 * The voice model may read background back, so nothing in it is a phrase the bridge acts on: the
 * user's turns are set in as every frame quotes them (`openai/prompt.ts` `quotedUserWords`, which
 * names a stop or hang-up phrase), and the say line, the agent's text set in as other outside text is
 * (`untrustedText`) and accepted whole by the `say` guard, is left out when its cut holds a phrase
 * or the pending codeword (`core/triggers.ts` `containsTriggerPhrase`).
 */
import { estimateSayTokens, SAY_TOKEN_BUDGET } from "@agtvox/contracts";
import { quotedUserWords, untrustedText } from "../openai/prompt.js";
import { containsTriggerPhrase } from "./triggers.js";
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
  const say = untrustedText(sayText, max);
  return say === "" || containsTriggerPhrase(say, codeword) ? null : say;
}

/** Silent background, or null when there are no eligible facts or conversational context. */
export function buildRecap(source: RecapSource): string | null {
  const turns = source.turns.map((t) => t.text).filter((text) => untrustedText(text, CONTEXT_MAX_POINTS) !== "").slice(-6);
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
