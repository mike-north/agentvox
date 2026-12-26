/**
 * Recognising a short reply that gives a number when the voice model leaves out one qualifier:
 * "There are 114 open issues in the agentvox repo." told as "There are 114 open issues in the repo."
 *
 * `core/reply-tracker.ts` needs three of the reply's own words, or all when it has fewer, so with
 * three or fewer a single dropped name leaves a reply that was told in full judged unheard and
 * repeated. This module says when that one missing word can be forgiven. Claiming a reply was heard
 * when it was not loses the answer, while judging it unheard only repeats it, so every doubt is
 * settled as "not forgiven". All of these must hold:
 *
 *  - Every content word of the reply was spoken but one, including the words the user supplied.
 *  - The model added no content word found in neither the reply nor the user's words: a lead-in
 *    ("give me two seconds"), another subject or another quantity ("114 thousand") brings one.
 *  - The reply gives a number in digits that the user did not say, before the missing word.
 *  - The missing word stands between a determiner or preposition and a spoken content word
 *    ("in the [agentvox] repo"): it qualifies that word, and is not a doer, a verb or a
 *    modifier of what was counted ("3 [critical] issues").
 *  - Neither side holds a negation, whose loss a word count cannot see.
 *  - The user did not ask which, who, what, where, when or why: the missing word may be the answer.
 *
 * It judges words only. Which speech counts, and for how long it is remembered, is the tracker's.
 */
import { contentStems, isContentStem, wordStems, wordTokens } from "./content-words.js";
import { NEGATION_WORDS } from "./exchange.js";

const NEGATIONS = wordStems([...NEGATION_WORDS].join(" "));

/** Questions whose answer can be any word of the reply, not only its number. */
const IDENTIFYING_QUESTIONS = wordStems("who whose whom which what where when why");

/** Words that open the phrase a forgivable qualifier belongs to. */
const PHRASE_OPENERS: ReadonlySet<string> = new Set(["the", "a", "an", "our", "your", "my", "in", "on", "of", "for", "at", "to", "from"]);

function overlaps(first: ReadonlySet<string>, second: ReadonlySet<string>): boolean {
  return [...first].some((word) => second.has(word));
}

/**
 * Whether `heard`, the word stems of the model's speech, tells `reply` but for one qualifier, given
 * the stems of the user's own words.
 */
export function toldButForOneQualifier(reply: string, userWords: ReadonlySet<string>, heard: ReadonlySet<string>): boolean {
  if (overlaps(wordStems(reply), NEGATIONS) || overlaps(heard, NEGATIONS) || overlaps(userWords, IDENTIFYING_QUESTIONS)) return false;

  const content = contentStems(reply);
  const [missing, ...others] = [...content].filter((stem) => !heard.has(stem));
  if (missing === undefined || others.length > 0) return false;
  if ([...heard].some((stem) => isContentStem(stem) && !content.has(stem) && !userWords.has(stem))) return false;

  // Each word in order, with its content stem (undefined for a function word).
  const words = wordTokens(reply).map((word) => ({ word, stem: [...contentStems(word)][0] }));
  const number = words.findIndex(({ word, stem }) => /\p{N}/u.test(word) && stem !== undefined && !userWords.has(stem));
  if (number === -1) return false;
  return words.every(({ stem }, index) => {
    if (stem !== missing) return true;
    const before = words[index - 1];
    const after = words[index + 1];
    return index > number && before !== undefined && PHRASE_OPENERS.has(before.word)
      && after?.stem !== undefined && heard.has(after.stem);
  });
}
