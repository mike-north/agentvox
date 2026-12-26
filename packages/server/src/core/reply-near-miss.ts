/**
 * Recognising a short reply that gives a count when the voice model leaves out one modifier:
 * "There are 114 open issues in the agentvox repo." told as "There are 114 open issues in the repo."
 *
 * `core/reply-tracker.ts` needs three of the reply's own words, or all when it has fewer, so with
 * three or fewer a single dropped name leaves a reply that was told in full judged unheard and
 * repeated. This module says when that one missing word can be forgiven. Claiming a reply was heard
 * when it was not loses the answer, while judging it unheard only repeats it, so every doubt is
 * settled as "not forgiven". All of these must hold:
 *
 *  - Exactly one of the reply's own content words (those the user did not supply) is missing.
 *  - A count that is the reply's own was spoken. The model cannot have it from anywhere but the
 *    reply, unlike an outcome, which a lead-in can name ("I'll see whether the build passed").
 *  - Every word that carries a result, the user's included, was spoken, and no other digits were.
 *  - At least {@link NEAR_MISS_COVERAGE} of all the reply's content words were spoken.
 *  - The missing word directly precedes a spoken content word that is not itself a result: it
 *    qualifies that word ("agentvox repo"), rather than being the predicate or the doer.
 *  - Neither side holds a negation, whose loss a word count cannot see.
 *  - The user did not ask which, who, what, where, when or why: the missing word may be the answer.
 *
 * It judges words only. Which speech counts, and for how long it is remembered, is the tracker's.
 * It cannot tell a modifier that matters ("114 flaky server tests" told as "114 server tests")
 * from one that does not.
 */
import { contentStems, wordStems, wordTokens } from "./content-words.js";
import { NEGATION_WORDS } from "./exchange.js";

/** The least share of a reply's content words, the user's included, that must have been spoken. */
export const NEAR_MISS_COVERAGE = 0.75;

/** Counts written as words. "One" is absent: it is as often a pronoun ("one moment"). */
const COUNT_WORDS = wordStems(
  "zero two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen " +
  "seventeen eighteen nineteen twenty thirty forty fifty sixty seventy eighty ninety hundred thousand million dozen half",
);

/**
 * Words that say how something turned out, or that change a count, beside the participles
 * {@link carriesResult} knows by their endings. "One" must be spoken like any count, but is no proof
 * that the reply was.
 */
const OUTCOME_WORDS = wordStems(
  "one pass passes fail fails failure success successful unsuccessful succeed error crash broke broken ready unready " +
  "valid invalid green red complete incomplete clean dirty stuck down unable missing wrong correct safe unsafe " +
  "true false only except more less fewer most least",
);

const NEGATIONS = wordStems([...NEGATION_WORDS].join(" "));

/** Questions whose answer can be any word of the reply, not only its count. */
const IDENTIFYING_QUESTIONS = wordStems("who whose whom which what where when why");

function isCount(word: string): boolean {
  return /\p{N}/u.test(word) || [...wordStems(word)].some((stem) => COUNT_WORDS.has(stem));
}

/** Whether `word`, as written, tells the result: a count, an outcome, or a participle ("stalled"). */
function carriesResult(word: string): boolean {
  return isCount(word) || (word.length > 4 && /(?:ed|ing)$/u.test(word)) || [...wordStems(word)].some((stem) => OUTCOME_WORDS.has(stem));
}

function overlaps(first: ReadonlySet<string>, second: ReadonlySet<string>): boolean {
  return [...first].some((word) => second.has(word));
}

/**
 * Whether `heard`, the word stems of the model's speech, tells `reply` but for one modifier, given
 * the stems of the user's own words.
 */
export function toldButForOneModifier(reply: string, userWords: ReadonlySet<string>, heard: ReadonlySet<string>): boolean {
  if (overlaps(wordStems(reply), NEGATIONS) || overlaps(heard, NEGATIONS) || overlaps(userWords, IDENTIFYING_QUESTIONS)) return false;

  const content = contentStems(reply);
  const [missing, ...others] = [...content].filter((stem) => !userWords.has(stem) && !heard.has(stem));
  if (missing === undefined || others.length > 0) return false;
  if ([...content].filter((stem) => heard.has(stem)).length < content.size * NEAR_MISS_COVERAGE) return false;
  if ([...heard].some((stem) => /\p{N}/u.test(stem) && !content.has(stem))) return false;

  // Each word in order, with its content stem (undefined for a function word).
  const words = wordTokens(reply).map((word) => ({ word, stem: [...contentStems(word)][0] }));
  const results = words.filter(({ word, stem }) => stem !== undefined && carriesResult(word));
  if (!results.every(({ stem }) => stem !== undefined && heard.has(stem))) return false;
  if (!results.some(({ word, stem }) => stem !== undefined && isCount(word) && !userWords.has(stem))) return false;

  return words.every(({ stem }, index) => {
    if (stem !== missing) return true;
    const next = words[index + 1];
    return next?.stem !== undefined && heard.has(next.stem) && !carriesResult(next.word);
  });
}
