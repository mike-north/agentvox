/**
 * Content words: the words of a sentence that carry what it says, reduced to crude stems, so two
 * wordings of one statement can be compared ("Claude says the tests passed" and "the tests pass").
 *
 * Responsible for tokenizing words, deciding which words count as content, and stemming them.
 * `core/exchange.ts` uses the words to drop the voice model's echoes of a `say`, and
 * `core/reply-tracker.ts` uses them to see whether the model spoke a reply at all.
 */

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

/** Stems of the words that are not content, for texts already reduced to stems. */
const NON_CONTENT_STEMS = new Set([...NON_CONTENT_WORDS].map(stem));

/** Whether `wordStem`, one of {@link wordStems}, may come from a content word. */
export function isContentStem(wordStem: string): boolean {
  return !NON_CONTENT_STEMS.has(wordStem);
}

/** The ordered lower-cased words of a text, split at anything that is not a letter or digit. */
export function wordTokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w !== "");
}

/** The distinct content-word stems of a text. */
export function contentStems(text: string): Set<string> {
  return new Set(wordTokens(text).filter((w) => !NON_CONTENT_WORDS.has(w)).map(stem));
}

/**
 * The distinct stems of every word of a text, function words included: what is left to compare
 * when a text is too short for its content words alone to tell it from another ("Yes, all done.").
 */
export function wordStems(text: string): Set<string> {
  return new Set(wordTokens(text).map(stem));
}
