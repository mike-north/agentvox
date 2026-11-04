/**
 * Which of the voice model's words travel with a spoken request.
 *
 * The user's answer to a follow-up question means little without the question, so a request
 * carries the conversation since the previous one, not the user's words alone. This module turns
 * the raw time-ordered turns (`TranscriptAssembler.exchangeSince`) into the request's
 * {@link ExchangeLine}s: it keeps every word the user said, and only as much of the voice model as
 * gives those words their context. Every request stays in the agent's conversation for all later
 * turns, so voice text is kept short.
 *
 * Responsible for: dropping the voice model's backchannel filler, its re-speaking of what the agent
 * said with `say` when that adds nothing to it, and its lead-in to the hand-over (anything after
 * the user's last words); bounding the voice text, keeping the words nearest the user's; merging
 * what remains into one line per speaker turn. Not responsible for wording the request for an agent (the adapter's
 * envelope) or for consent: nothing here, and nothing downstream of it, parses this text to approve,
 * stop or hang up.
 *
 * Invariants: the user's words are never dropped, shortened or reordered; the result is empty
 * exactly when the user said nothing; when it is not empty, its last line is the user's.
 */
import type { ExchangeLine } from "@agtvox/contracts";
import type { ExchangeTurn } from "./turns.js";

/**
 * Most characters kept of one run of voice lines before the user's next words: about two
 * sentences, enough for a follow-up question and the remark that led into it.
 */
export const VOICE_RUN_MAX_CHARS = 200;

/** Most characters of voice text one request carries in all, filled from the newest run back. */
export const VOICE_MAX_CHARS = 480;

/** Fewest content words a sentence needs before it can be judged an echo; shorter ones never are. */
export const ECHO_MIN_CONTENT_WORDS = 3;

/**
 * Words that carry no request context on their own: backchannel ("mm-hmm", "right", "got it") and
 * greetings ("welcome back"). A voice sentence made only of these is filler.
 */
const FILLER_WORDS = new Set([
  "mm", "mmm", "mhm", "hmm", "mm-hmm", "mm-hm", "uh-huh", "uh", "um", "ah", "oh", "ooh",
  "right", "yeah", "yep", "yes", "okay", "ok", "sure", "got", "it", "i", "see", "gotcha",
  "alright", "all", "cool", "nice", "great", "perfect", "exactly", "totally", "absolutely",
  "sounds", "good", "makes", "sense", "true", "fair", "enough", "thing", "of", "course",
  "hi", "hey", "hello", "again", "welcome", "back", "so", "well",
]);

/**
 * Function words, contraction pieces and the words the voice model uses to report what the agent
 * said ("Claude says…"): none of them shows that a sentence repeats a `say`.
 */
const NON_CONTENT_WORDS = new Set([
  "a", "an", "the", "and", "or", "but", "if", "then", "so", "of", "to", "in", "on", "at", "by",
  "for", "with", "from", "into", "about", "as", "up", "out", "over", "it", "its", "this", "that",
  "these", "those", "there", "here", "is", "are", "was", "were", "be", "been", "being", "am",
  "do", "does", "did", "done", "have", "has", "had", "will", "would", "can", "could", "should",
  "may", "might", "must", "i", "me", "my", "we", "our", "us", "you", "your", "he", "she", "they",
  "them", "their", "his", "her", "what", "which", "who", "how", "when", "where", "why", "not",
  "no", "yes", "all", "some", "any", "just", "now", "also", "too", "very", "really", "still",
  "s", "t", "ll", "re", "ve", "d", "m", "don", "didn", "isn", "aren", "wasn", "won", "let", "know",
  "claude", "says", "said", "say", "saying", "tells", "told", "mentions", "mentioned", "agent",
  "okay", "ok", "so", "well", "right", "yeah",
]);

/** Splits voice text into sentences at terminal punctuation followed by whitespace. */
function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?…])\s+/u)
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

/** Lower-cased words, keeping in-word hyphens ("mm-hmm") and dropping other punctuation. */
function fillerTokens(sentence: string): string[] {
  return sentence
    .toLowerCase()
    .replace(/[’']/gu, "")
    .split(/[^\p{L}\p{N}-]+/u)
    .map((w) => w.replace(/^-+|-+$/gu, ""))
    .filter((w) => w !== "");
}

/** True when the sentence holds nothing but backchannel or greeting words. */
export function isFiller(sentence: string): boolean {
  return fillerTokens(sentence).every((w) => FILLER_WORDS.has(w));
}

/**
 * A crude English stem, enough to match "passes", "passing" and "passed" to "pass", or "tests" to
 * "test": plural and -ed/-ing suffixes and a final silent e are removed.
 */
function stem(word: string): string {
  let w = word;
  if (w.length > 4 && w.endsWith("sses")) w = w.slice(0, -2);
  else if (w.length > 4 && w.endsWith("ies")) w = `${w.slice(0, -3)}y`;
  else if (w.length > 4 && /(?:x|z|ch|sh)es$/u.test(w)) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
  if (w.length > 5 && w.endsWith("ing")) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith("ed")) w = w.slice(0, -2);
  if (w.length > 4 && w.endsWith("e")) w = w.slice(0, -1);
  return w;
}

/** The distinct content-word stems of a text. */
function contentStems(text: string): Set<string> {
  const words = text.toLowerCase().split(/[^\p{L}\p{N}]+/u);
  return new Set(words.filter((w) => w !== "" && !NON_CONTENT_WORDS.has(w)).map(stem));
}

/**
 * Words that negate what they qualify. Function words, so they are not content words, but a
 * restatement that adds or drops one says the opposite of the `say`. "t" is the tail of every
 * "n't" contraction ("don't", "won't", "can't") once apostrophes split words.
 */
const NEGATION_WORDS = new Set(["not", "no", "never", "nothing", "none", "nobody", "nor", "neither", "cannot", "without", "t"]);

/** True when the text holds a negation word anywhere. */
function isNegated(text: string): boolean {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .some((w) => NEGATION_WORDS.has(w));
}

/**
 * True when `sentence` is the voice model re-speaking one of `spokenSays` (the agent's `say` texts
 * it was handed), adding nothing to it: at least {@link ECHO_MIN_CONTENT_WORDS} content words,
 * every one of them found in a single `say`, and negated exactly when that `say` is. Reporting
 * words ("Claude says"), function words and word endings ("passed", "passing") are not compared.
 * A question is never an echo: a question the agent asked through the voice is the context the
 * user's answer needs.
 *
 * Dropping an echo loses nothing only because the agent already knows what it said. A sentence
 * that adds even one content word may carry something the agent never said (a new proposal, a
 * different number or name), and nothing here can tell a harmless added word from a meaningful
 * one, so it is kept: a kept echo costs a few words of context, a dropped line leaves the user's
 * answer to it unexplained.
 */
export function isSayEcho(sentence: string, spokenSays: readonly string[]): boolean {
  if (sentence.trimEnd().endsWith("?")) return false;
  const words = contentStems(sentence);
  if (words.size < ECHO_MIN_CONTENT_WORDS) return false;
  const negated = isNegated(sentence);
  return spokenSays.some((say) => {
    if (isNegated(say) !== negated) return false;
    const said = contentStems(say);
    for (const w of words) if (!said.has(w)) return false;
    return true;
  });
}

/**
 * The end of a voice run within `max` characters: whole sentences from the end while they fit.
 * When even the last sentence is longer, its tail cut at a word boundary after an ellipsis if
 * `partial` allows it, and otherwise nothing (empty string).
 */
function tailOf(run: readonly string[], max: number, partial: boolean): string {
  const kept: string[] = [];
  let length = -1;
  for (const sentence of [...run].reverse()) {
    if (length + 1 + sentence.length > max) break;
    kept.unshift(sentence);
    length += 1 + sentence.length;
  }
  if (kept.length > 0) return kept.join(" ");
  if (!partial) return "";
  const last = run.at(-1) ?? "";
  const tail = last.slice(last.length - (max - 1));
  const space = tail.indexOf(" ");
  return space >= 0 ? `…${tail.slice(space + 1)}` : "";
}

/** One speaker's stretch while composing: voice text is kept as sentences until it is bounded. */
type Draft = { speaker: "user"; text: string } | { speaker: "voice"; sentences: string[] };

/**
 * The lines a spoken request carries, from the raw turns since the previous request (oldest first)
 * and the `say` texts recently handed to the voice model. Empty when the user said nothing.
 */
export function composeExchange(turns: readonly ExchangeTurn[], spokenSays: readonly string[]): ExchangeLine[] {
  const lastUser = turns.findLastIndex((t) => t.speaker === "user");
  if (lastUser < 0) return [];

  // Voice after the user's last words leads into the hand-over; it is not context for them.
  const drafts: Draft[] = [];
  for (const turn of turns.slice(0, lastUser + 1)) {
    const last = drafts.at(-1);
    if (turn.speaker === "user") {
      if (last?.speaker === "user") last.text = `${last.text} ${turn.text}`;
      else drafts.push({ speaker: "user", text: turn.text });
      continue;
    }
    const kept = sentences(turn.text).filter((s) => !isFiller(s) && !isSayEcho(s, spokenSays));
    if (kept.length === 0) continue;
    if (last?.speaker === "voice") last.sentences.push(...kept);
    else drafts.push({ speaker: "voice", sentences: kept });
  }

  // Bound the voice text from the newest run back; once a run does not fit, older ones go too. A
  // run may be cut mid-sentence only while a whole run's worth of budget is left.
  let budget = VOICE_MAX_CHARS;
  let exhausted = false;
  const bounded: ExchangeLine[] = [];
  for (const draft of [...drafts].reverse()) {
    if (draft.speaker === "user") {
      bounded.unshift({ speaker: "user", text: draft.text });
      continue;
    }
    if (exhausted) continue;
    const text = tailOf(draft.sentences, Math.min(VOICE_RUN_MAX_CHARS, budget), budget >= VOICE_RUN_MAX_CHARS);
    if (text === "") {
      exhausted = true;
      continue;
    }
    budget -= text.length;
    bounded.unshift({ speaker: "voice", text });
  }

  // A dropped voice run leaves the user's lines either side of it adjacent: they are one line.
  const lines: ExchangeLine[] = [];
  for (const line of bounded) {
    const last = lines.at(-1);
    if (last?.speaker === "user" && line.speaker === "user") {
      lines[lines.length - 1] = { speaker: "user", text: `${last.text} ${line.text}` };
    } else {
      lines.push(line);
    }
  }
  return lines;
}
