/**
 * Pure, bounded background for a resumed voice session. The router owns provenance and
 * lifecycle; this formatter describes its observations without inferring task success or
 * promising speech delivery. Only accepted say inputs supply agent-result quotations.
 *
 * The voice model may read background back, so nothing in it is a phrase the bridge acts on: the
 * user's turns are set in as every frame quotes them (`openai/prompt.ts` `quotedUserWords`, which
 * names a stop or hang-up phrase), and the say line, accepted whole by the `say` guard, is left out
 * when its cut holds a phrase or the pending codeword (`core/triggers.ts` `containsTriggerPhrase`).
 */
import { quotedUserWords } from "../openai/prompt.js";
import { containsTriggerPhrase } from "./triggers.js";
import type { UserTurn } from "./turns.js";

/** Character ceiling for the single background append, leaving room under the API token cap. */
export const RECAP_MAX_CHARS = 1400;

/** Numeric observations during one call gap, not a task record or a store of missed speech. */
export interface GapFacts {
  readonly turnsEnded: number;
  readonly requestsEnded: number;
  readonly notTakenUp: number;
  readonly trackingLost: number;
}

/** Current-conversation observations; eligibility and gap consumption belong to the router. */
export interface RecapSource {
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

/** Compact context remains visibly partial when it cannot fit in the background budget. */
function clip(text: string, max: number): string {
  const tidy = text.replace(/\s+/g, " ").trim();
  return tidy.length <= max ? tidy : `${tidy.slice(0, max - 1).trimEnd()}…`;
}

/** Silent background, or null when there are no eligible facts or conversational context. */
export function buildRecap(source: RecapSource): string | null {
  const turns = source.turns.map((t) => quotedUserWords(t.text, 240)).filter(Boolean).slice(-6);
  // The say text passed the guard whole, but a cut can still leave a phrase behind ("Hanging
  // upstairs" cut to "Hanging up…"), and the codeword may be newer than the say.
  const clipped = clip(source.sayText ?? "", 240);
  const say = containsTriggerPhrase(clipped, source.codeword) ? "" : clipped;
  const gap = source.gap;
  const hasEndings = gap !== null && Object.values(gap).some((count) => count > 0);
  if (turns.length === 0 && say === "" && !source.openTurn && source.waiting === 0 && source.takenUp === 0 && !hasEndings) return null;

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
  if (newest !== undefined) parts.push(`User context: ${newest}`);
  if (say !== "") parts.push(`Claude previously supplied to say: "${say}"`);
  for (const turn of turns.reverse()) {
    const line = `Earlier user context: ${turn}`;
    if (parts.join("\n").length + 1 + line.length <= RECAP_MAX_CHARS) parts.push(line);
  }
  return parts.join("\n");
}
