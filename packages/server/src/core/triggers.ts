/**
 * Recognition of the spoken trigger phrases the voice model uses to act on Claude Code.
 *
 * Safety model: stop / hang up / approve / deny are never inferred from the user's raw speech. The voice
 * model is instructed (see `openai/prompt.ts`) to speak one exact sentence when it decides to act,
 * and this module recognises that sentence in the model's own output transcript. Matching is
 * deliberately strict: the phrase must be the entire sentence, so negations and quotations
 * ("I'm not stopping Claude now") never fire, and approvals/denials must carry the codeword of
 * the permission request that is currently pending.
 *
 * Output transcript deltas arrive as arbitrary fragments, so {@link SentenceSplitter} turns them
 * into complete sentences first and the router calls {@link detectTrigger} once per sentence.
 */
import { HANG_UP_PHRASE, STOP_PHRASE, approvalPhrase, denialPhrase } from "../openai/prompt.js";

/** An action the voice model asked for by speaking a trigger phrase. */
export type Trigger =
  | { readonly kind: "approve" }
  | { readonly kind: "deny" }
  | { readonly kind: "stop" }
  | { readonly kind: "hangUp" };

/** The permission request (if any) that approve/deny phrases are allowed to resolve. */
export interface PendingPermission {
  /** One-time word that must appear in the spoken approval or denial. */
  readonly codeword: string;
}

/**
 * Words the model may put in front of a trigger sentence as a separate, comma-delimited
 * lead-in ("Okay, stopping Claude now"). Anything else before the phrase disqualifies it.
 */
const LEAD_INS: ReadonlySet<string> = new Set([
  "okay",
  "ok",
  "alright",
  "all right",
  "right",
  "sure",
]);

/** Lower-cases and reduces text to space-separated alphanumeric words so punctuation and case never matter. */
function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * True when `sentence` is exactly `phrase`, optionally preceded by one comma-delimited lead-in
 * word. Comparison ignores case and punctuation.
 */
function isWholeSentence(sentence: string, phrase: string): boolean {
  const target = normalize(phrase);
  if (normalize(sentence) === target) return true;

  const comma = sentence.search(/[,;:—–-]/u);
  if (comma < 0) return false;
  const lead = normalize(sentence.slice(0, comma));
  const rest = sentence.slice(comma + 1);
  return LEAD_INS.has(lead) && normalize(rest) === target;
}

/**
 * Classifies one completed sentence of the voice model's speech.
 *
 * @param assistantSentence A single sentence from the model's output transcript.
 * @param pending The permission request awaiting a verdict, or null when none is pending (in
 *   which case approve/deny can never match).
 * @returns The requested action, or null when the sentence is not a trigger phrase.
 */
export function detectTrigger(
  assistantSentence: string,
  pending: PendingPermission | null,
): Trigger | null {
  if (isWholeSentence(assistantSentence, STOP_PHRASE)) return { kind: "stop" };
  if (isWholeSentence(assistantSentence, HANG_UP_PHRASE)) return { kind: "hangUp" };
  if (pending === null) return null;
  if (isWholeSentence(assistantSentence, approvalPhrase(pending.codeword)))
    return { kind: "approve" };
  if (isWholeSentence(assistantSentence, denialPhrase(pending.codeword))) return { kind: "deny" };
  return null;
}

/**
 * True when `text` contains, anywhere and in any case or punctuation, a phrase the bridge acts on
 * when the voice model speaks it: the stop or hang-up phrase, or `codeword` (the pending
 * permission's, null when none is pending), which is all an approval or denial adds to its verb.
 * Text Claude asks the voice model to speak is refused when this holds, so reading a reply aloud
 * can never be what stops Claude, ends the call or settles a permission. Matching is on whole
 * words, so "stopped" or "hung" never match; a phrase inside a longer sentence does.
 */
export function containsTriggerPhrase(text: string, codeword: string | null): boolean {
  const words = ` ${normalize(text)} `;
  const phrases = [STOP_PHRASE, HANG_UP_PHRASE, ...(codeword === null ? [] : [codeword])];
  return phrases.some((phrase) => words.includes(` ${normalize(phrase)} `));
}

/**
 * Sentence terminator (plus any closing quote/bracket) that is followed by whitespace. Requiring
 * the whitespace keeps "3.5" and "foo.ts" intact; a terminator at the very end of the buffer is
 * held back because the next delta might continue the token.
 */
const SENTENCE_END = /[.!?…]+["'”’)\]]*(?=\s)/u;

/** Text ending in a sentence terminator (plus any closing quote/bracket) with nothing after it. */
const TERMINATED = /[.!?…]+["'”’)\]]*$/u;

/**
 * Incrementally splits streamed transcript text into complete sentences.
 *
 * Invariants: sentences are emitted in order, trimmed and non-empty; text after the last
 * terminator stays buffered until more text arrives or {@link flush} is called. Because a final
 * sentence has no following whitespace, callers must `flush()` after the speaker goes quiet.
 */
export class SentenceSplitter {
  #buffer = "";

  /** Adds a transcript fragment and returns every sentence it completed. */
  push(delta: string): string[] {
    this.#buffer += delta;
    const sentences: string[] = [];
    for (;;) {
      const match = SENTENCE_END.exec(this.#buffer);
      if (match === null) break;
      const end = match.index + match[0].length;
      const sentence = this.#buffer.slice(0, end).trim();
      this.#buffer = this.#buffer.slice(end);
      if (sentence !== "") sentences.push(sentence);
    }
    return sentences;
  }

  /**
   * The buffered text when it already ends in a sentence terminator, without consuming it; null
   * otherwise. Such a sentence is held back only because a following delta could still extend
   * its last token ("3." + "5"), so a caller that must act without waiting for the quiet flush
   * may treat it as complete when the alternative reading is implausible for what it matches.
   */
  peekTerminated(): string | null {
    const rest = this.#buffer.trim();
    return TERMINATED.test(rest) ? rest : null;
  }

  /** Emits whatever is buffered as a final sentence (or null if nothing is) and resets. */
  flush(): string | null {
    const rest = this.#buffer.trim();
    this.#buffer = "";
    return rest === "" ? null : rest;
  }
}
