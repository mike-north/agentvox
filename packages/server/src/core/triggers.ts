/**
 * Recognition of the spoken trigger phrases the voice model uses to act on Claude Code.
 *
 * Safety model: stop / hang up / approve / deny are never inferred from the user's raw speech. The voice
 * model is instructed (see `openai/prompt.ts`) to speak one exact sentence when it decides to act,
 * and this module recognises that sentence in the model's own output transcript. Matching is
 * deliberately strict: the phrase must be the entire sentence, so negations and quotations
 * ("I'm not stopping Claude now") never fire, and approvals/denials must carry the codeword of
 * the permission request that is currently pending. A phrase set in quotation marks is being
 * mentioned, and one that ends in a question mark is being asked about, so neither is a decision:
 * other punctuation and case are ignored, those two are not.
 *
 * Output transcript deltas arrive as arbitrary fragments, so {@link SentenceSplitter} turns them
 * into complete sentences first and the router calls {@link detectTrigger} once per sentence.
 *
 * Text from outside the bridge that the bridge hands the model is kept from holding a phrase,
 * since the model may read it back as a sentence of its own. Claude's `say` text is refused, and
 * the excerpt of a turn that ended without one is left out, when {@link containsTriggerPhrase}
 * finds one. Any other outside text (the user's words a frame quotes, a reason or error the bridge
 * reports, a step Claude took, a session's label, the user's name) has each stop or hang-up phrase
 * replaced by its name ({@link nameTriggerPhrases}), where it is set in (`openai/prompt.ts`) and
 * again at the router's exit to the voice model, which also names the pending permission's approval
 * and denial phrases. Both find phrases the same way, by what a voice would read aloud. The phrases
 * themselves are worded in `openai/trigger-phrases.ts`.
 */
import { HANG_UP_PHRASE, STOP_PHRASE, TRIGGER_PHRASE_NAMES, approvalPhrase, denialPhrase } from "../openai/trigger-phrases.js";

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
 * Quotation marks of any script, straight or curly, and the primes and backtick that pass for them.
 * No trigger phrase or codeword is spelled with an apostrophe, so a single mark counts too.
 */
const QUOTATION_MARK = /[\p{Pi}\p{Pf}"'`＂＇„‚〝〞〟″′ʺʹ「」『』]/u;

/** Question marks of any script, and the combined question and exclamation marks. */
const QUESTION_MARK = /[?？¿؟⸮⁇⁈⁉‽]/u;

/**
 * How a sentence holds the phrase it matched: `stated` is the voice model acting; `quoted` (any
 * quotation mark in the sentence, since the other may fall in the sentence next to it) and
 * `questioned` are it talking about the phrase, which decides nothing.
 */
export type TriggerForm = "stated" | "quoted" | "questioned";

/** A trigger phrase found as a whole sentence, and the form it was said in. */
export interface TriggerMention {
  readonly trigger: Trigger;
  readonly form: TriggerForm;
}

/**
 * The trigger phrase a completed sentence consists of, in whatever form it was said, or null when
 * the sentence is not one. `inQuotation` says the sentence began inside a quotation an earlier one
 * opened ({@link StampedSentence.inQuotation}). Only a `stated` one may be acted on ({@link detectTrigger}); the others
 * are reported so a caller can record them and still keep a codeword they hold out of a log.
 */
export function findTriggerMention(assistantSentence: string, pending: PendingPermission | null, inQuotation = false): TriggerMention | null {
  const trigger = wholeSentenceTrigger(assistantSentence, pending);
  if (trigger === null) return null;
  const form = inQuotation || QUOTATION_MARK.test(assistantSentence) ? "quoted" : QUESTION_MARK.test(assistantSentence) ? "questioned" : "stated";
  return { trigger, form };
}

/**
 * Classifies one completed sentence of the voice model's speech.
 *
 * @param assistantSentence A single sentence from the model's output transcript.
 * @param pending The permission request awaiting a verdict, or null when none is pending (in
 *   which case approve/deny can never match).
 * @returns The requested action, or null when the sentence is not a trigger phrase, or only quotes
 *   one or asks about it.
 */
export function detectTrigger(
  assistantSentence: string,
  pending: PendingPermission | null,
): Trigger | null {
  const mention = findTriggerMention(assistantSentence, pending);
  return mention?.form === "stated" ? mention.trigger : null;
}

/** The phrase `assistantSentence` consists of, whatever its punctuation. */
function wholeSentenceTrigger(assistantSentence: string, pending: PendingPermission | null): Trigger | null {
  if (isWholeSentence(assistantSentence, STOP_PHRASE)) return { kind: "stop" };
  if (isWholeSentence(assistantSentence, HANG_UP_PHRASE)) return { kind: "hangUp" };
  if (pending === null) return null;
  if (isWholeSentence(assistantSentence, approvalPhrase(pending.codeword)))
    return { kind: "approve" };
  if (isWholeSentence(assistantSentence, denialPhrase(pending.codeword))) return { kind: "deny" };
  return null;
}

/**
 * Letters from other scripts that read as a Latin letter, keyed by the letter they imitate:
 * Cyrillic and Greek capitals and small letters, and Latin forms Unicode does not fold (dotless i,
 * script g). Capitals and small letters are mapped apart, since a capital and its small letter can
 * imitate different Latin letters (Greek `Η` reads as H, `η` as n).
 */
const LOOKALIKES: Readonly<Record<string, string>> = {
  // Cyrillic capitals
  А: "A", В: "B", Е: "E", І: "I", Ј: "J", К: "K", М: "M", Н: "H", О: "O", Р: "P", С: "C", Т: "T",
  У: "Y", Х: "X", Ѕ: "S", Һ: "H", Ӏ: "I", Ԛ: "Q", Ԝ: "W", Ү: "Y",
  // Cyrillic small letters
  а: "a", в: "b", г: "r", е: "e", і: "i", ј: "j", к: "k", м: "m", н: "h", о: "o", п: "n", р: "p",
  с: "c", т: "t", у: "y", х: "x", ь: "b", ѕ: "s", һ: "h", ԁ: "d", ԛ: "q", ԝ: "w", ӏ: "l", ү: "y",
  // Greek capitals
  Α: "A", Β: "B", Ε: "E", Ζ: "Z", Η: "H", Ι: "I", Κ: "K", Μ: "M", Ν: "N", Ο: "O", Ρ: "P", Τ: "T",
  Υ: "Y", Χ: "X", Ϲ: "C",
  // Greek small letters
  α: "a", γ: "y", ε: "e", η: "n", ι: "i", κ: "k", ν: "v", ο: "o", ρ: "p", τ: "t", υ: "u", χ: "x",
  ω: "w", ϲ: "c",
  // Latin letters Unicode does not fold to a-z
  ı: "i", ɡ: "g", ɑ: "a", ɩ: "i",
};

/** A letter a to z: what every trigger phrase and codeword is spelled with. */
const PLAIN_LETTER = /^[a-z]$/u;

/** A letter of the Latin script outside a to z (small capitals, ŋ, ɢ, ø, ß and the like). */
const OTHER_LATIN_LETTER = /^\p{Script=Latin}$/u;

/**
 * Kana, kanji, hangul and bopomofo (with the marks those scripts share, such as the prolonged
 * sound mark ー): letters no Latin letter is mistaken for, from scripts written without spaces
 * between words. Script extensions, not scripts, so that the marks the scripts share count too.
 */
const NO_LOOKALIKE_SCRIPT = String.raw`\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}\p{scx=Bopomofo}`;

/**
 * One letter from {@link NO_LOOKALIKE_SCRIPT}, which never stands for another letter. A visible
 * word is cut where its letters pass into or out of these scripts, so that a Latin word inside a
 * Japanese, Chinese or Korean clause stands on its own.
 */
const NO_LOOKALIKE_LETTER = new RegExp(`^[${NO_LOOKALIKE_SCRIPT}]$`, "u");

/**
 * One letter or digit as heard, whether it may stand for any letter (see {@link heardWords}), and
 * the written character it was read from, as UTF-16 offsets into the text: `start` to `end`.
 */
interface HeardLetter {
  readonly letter: string;
  readonly free: boolean;
  readonly start: number;
  readonly end: number;
}

/** One character of text after folding, and the written character, `start` to `end`, it came from. */
interface ReadChar {
  readonly char: string;
  readonly start: number;
  readonly end: number;
}

/** A character that belongs to a word as written: a letter, a digit or an invisible format character. */
const WORD_PART = /^[\p{L}\p{N}\p{Cf}]$/u;

/** An invisible format character (zero-width space, soft hyphen, joiner). */
const FORMAT_CHAR = /^\p{Cf}$/u;

/**
 * A written character that is neither a letter, a digit, a mark nor a format character: a symbol,
 * punctuation or space. Some symbols fold into letters (™ to "TM", ⒜ to "(a)", ⼀ to 一), so such a
 * character is read both ways (see {@link heardReadings}).
 */
const SYMBOL_CHAR = /^[^\p{L}\p{N}\p{M}\p{Cf}]$/u;

/** A symbol that folds into at least one letter or digit, so its two readings differ. */
function foldsIntoWordPart(written: string): boolean {
  return SYMBOL_CHAR.test(written) && /[\p{L}\p{N}]/u.test(written.normalize("NFKD"));
}

/**
 * `text` folded as {@link heardWords} reads it, one character at a time, each with its source. With
 * `symbolsAsBreaks`, a written symbol ({@link SYMBOL_CHAR}) is read as a word break instead of
 * being folded.
 */
function readChars(text: string, symbolsAsBreaks: boolean): ReadChar[] {
  const chars: ReadChar[] = [];
  let at = 0;
  for (const written of text) {
    const end = at + written.length;
    const read = symbolsAsBreaks && SYMBOL_CHAR.test(written) ? " " : written.normalize("NFKD").replace(/\p{Mn}/gu, "");
    for (const char of read) chars.push({ char, start: at, end });
    at = end;
  }
  return chars;
}

/** `items` cut into runs of consecutive items that `kind` puts in the same group. */
function runsOf<T>(items: readonly T[], kind: (item: T) => boolean): { readonly kind: boolean; readonly items: T[] }[] {
  const runs: { kind: boolean; items: T[] }[] = [];
  for (const item of items) {
    const k = kind(item);
    const last = runs.at(-1);
    if (last?.kind === k) last.items.push(item);
    else runs.push({ kind: k, items: [item] });
  }
  return runs;
}

/**
 * Text as a listener would hear it read aloud, for matching: compatibility forms folded (fullwidth
 * letters, ligatures), accents and other combining marks dropped, lookalike letters from Cyrillic
 * and Greek read as the Latin letter they imitate, and every run of anything that is not a letter
 * or digit (spaces, punctuation, hyphens, and invisible format characters such as zero-width
 * spaces, soft hyphens and joiners) taken as a word break. Lower-cased words, in order, letter by
 * letter.
 *
 * A letter outside a to z that the map does not know is `free`: it may stand for any letter. That
 * holds always for a Latin letter (small capitals, ŋ), and for a letter from another script when
 * the word it is written in, as written and before any mapping, also holds a letter a to z.
 * Lookalikes are many and scattered across scripts (Armenian օ, Cherokee Ꮋ, Lisu ꓑ), so this
 * catches the word a voice could read as the phrase without listing every lookalike: a word that
 * mixes Latin with another script, or uses Latin letters English does not, is not something Claude
 * needs to say. A word written wholly in another script has no free letters, so ordinary text in
 * that script is matched exactly after mapping, never by its length alone; deciding "mixed" after
 * mapping would count a Russian word as mixed. "The word as written" ends only at a visible
 * break: an invisible format character inside it ("Ꮋ\u200Banging") splits it for matching but not
 * for deciding whether it mixes scripts.
 *
 * Kana, kanji and hangul are never free, and a run of them is a word of its own (see
 * {@link NO_LOOKALIKE_SCRIPT}). No Latin letter is mistaken for one, and Japanese and Chinese put
 * no space between words, so a Latin word inside such a clause ("そのコードを見たClaudeの感想")
 * would otherwise make the whole clause one mixed word, every kana and kanji in it free, and the
 * clause a match for any phrase of its length. Cut out as its own word, the Latin word is matched
 * like any other, lookalikes and all ("すぐにhanging upします" still reads as the phrase), and
 * the kana and kanji around it match nothing.
 *
 * A format character inside a word is invisible on the page but may or may not split the word for
 * a transcriber, so it is a break here, and the matcher below also tries the words around a break
 * joined. That is why this does not reuse the user name's filter for models, which keeps the
 * joiners a name is spelled with.
 *
 * Dropping combining marks is belt and braces: a mark left in would be a word break, and joining
 * the words around it already reads "Hangíng" as "hanging".
 *
 * Each letter keeps where in `text` it was written, so a match can be found again in the text as
 * written ({@link nameTriggerPhrases}). Folding is done one written character at a time, by
 * compatibility decomposition, so every letter it yields belongs to exactly one written character;
 * that gives the same match as folding the whole text and then decomposing it.
 *
 * With `symbolsAsBreaks`, a symbol that would fold into letters is read as a break instead; see
 * {@link heardReadings} for why both readings are needed.
 */
function heardWords(text: string, symbolsAsBreaks = false): HeardLetter[][] {
  return runsOf(readChars(text, symbolsAsBreaks), (c) => WORD_PART.test(c.char))
    .filter((run) => run.kind)
    .flatMap(({ items: visible }) => {
      const mixed = visible.some((c) => /^[A-Za-z]$/u.test(c.char));
      return runsOf(visible, (c) => FORMAT_CHAR.test(c.char))
        .filter((run) => !run.kind)
        .flatMap(({ items: piece }) => runsOf(piece, (c) => NO_LOOKALIKE_LETTER.test(c.char)).map((run) => run.items))
        .map((word) =>
          word.flatMap((c) =>
            Array.from((LOOKALIKES[c.char] ?? c.char).toLowerCase()).map((letter) => ({
              letter,
              free:
                !PLAIN_LETTER.test(letter) &&
                /^\p{L}$/u.test(letter) &&
                !NO_LOOKALIKE_LETTER.test(letter) &&
                (mixed || OTHER_LATIN_LETTER.test(letter)),
              start: c.start,
              end: c.end,
            })),
          ),
        );
    })
    .filter((word) => word.length > 0);
}

/**
 * Every way `text` may be heard: {@link heardWords} as folded, and, when it holds a symbol that
 * folds into letters or digits (™, ℠, №, ⒜, Ⓐ, ⼀, the squared CJK units), also with each such
 * symbol read as a break. A voice may say "TM" for ™, and {@link detectTrigger} reads any
 * character that is not a letter or digit as a break, so "Hanging™up." fires there while its folded
 * reading, "hanging" and "tmup", holds no phrase. A phrase heard in either reading counts.
 */
function heardReadings(text: string): HeardLetter[][][] {
  const folded = heardWords(text);
  return Array.from(text).some(foldsIntoWordPart) ? [folded, heardWords(text, true)] : [folded];
}

/** Whether `heard` (one word, or words joined across a break) reads as `target`, letter by letter. */
function readsAs(heard: readonly HeardLetter[], target: readonly string[]): boolean {
  return heard.length === target.length && heard.every((h, i) => h.letter === target[i] || h.free);
}

/** Where a phrase was heard in a text: the written span, `start` to `end`, of the words that read as it. */
interface HeardSpan {
  readonly start: number;
  readonly end: number;
}

/**
 * Every run of whole words, in any of `readings` ({@link heardReadings}), that reads as `phrase`,
 * joined across any breaks between them, as the span of the text it was written in; overlapping
 * runs are all reported.
 */
function phraseSpans(readings: readonly HeardLetter[][][], phrase: string): HeardSpan[] {
  const target = heardWords(phrase)
    .flat()
    .map((h) => h.letter);
  const spans: HeardSpan[] = [];
  for (const words of readings) {
    for (let start = 0; start < words.length; start++) {
      const joined: HeardLetter[] = [];
      for (let end = start; end < words.length && joined.length < target.length; end++) {
        // One push per letter: spreading a word into one call fails on a very long word.
        for (const letter of words[end] ?? []) joined.push(letter);
        const first = joined[0];
        const last = joined.at(-1);
        if (first !== undefined && last !== undefined && readsAs(joined, target)) spans.push({ start: first.start, end: last.end });
      }
    }
  }
  return spans;
}

/**
 * True when `text` contains a phrase the bridge acts on when the voice model speaks it: the stop or
 * hang-up phrase, or `codeword` (the pending permission's, null when none is pending), which is
 * all an approval or denial adds to its verb. Text Claude asks the voice model to speak is refused
 * when this holds, so reading a reply aloud can never be what stops Claude, ends the call or
 * settles a permission.
 *
 * It matches what would be heard, not what is typed: in any case, punctuation or spacing, through
 * fullwidth letters, accents, Cyrillic or Greek lookalike letters, and a word that mixes Latin
 * letters with another script's or holds Latin letters outside a to z (see {@link heardWords}), and
 * with word breaks moved, hidden or missing ("Hang-ing up", "Hang\u200Bing up",
 * "Hanging\u200Bup", "hangingup"), since a voice reads each of those as the phrase, and with a
 * symbol between its words read either as the letters it folds into or as a break ("Hanging™up",
 * see {@link heardReadings}), so that it finds every phrase {@link detectTrigger} fires on. The phrase's
 * ends must still fall on word ends, so "stopped" or "hung" never match; a phrase inside a longer
 * sentence does. Not caught: a phrase split across two separate says, and a word written wholly in
 * lookalikes from a script other than Cyrillic or Greek.
 */
export function containsTriggerPhrase(text: string, codeword: string | null): boolean {
  const readings = heardReadings(text);
  const phrases = [STOP_PHRASE, HANG_UP_PHRASE, ...(codeword === null ? [] : [codeword])];
  return phrases.some((phrase) => phraseSpans(readings, phrase).length > 0);
}

/**
 * True when `text` holds `codeword` (a pending or candidate permission's) the way the voice model
 * would read it aloud, by the same matching as {@link containsTriggerPhrase}. Unlike that guard it
 * looks for nothing else, so a permission's codeword can be chosen to be one the text it is
 * announced with does not hold.
 */
export function containsCodeword(text: string, codeword: string): boolean {
  return phraseSpans(heardReadings(text), codeword).length > 0;
}

/** A list of codewords, keyed for {@link codewordsHeard}: each by its heard letters. */
interface CodewordIndex {
  /** Codewords by their letters as heard, joined ("copperfalcon"). */
  readonly byLetters: ReadonlyMap<string, readonly string[]>;
  /** Codewords with their heard letters, by how many letters they have. */
  readonly byLength: ReadonlyMap<number, readonly { readonly codeword: string; readonly target: readonly string[] }[]>;
  /** The most letters any codeword has: no run of words longer than this can read as one. */
  readonly longest: number;
}

/** Indexes already built, one per codeword list, since the bridge scans with the same list each time. */
const codewordIndexes = new WeakMap<readonly string[], CodewordIndex>();

function codewordIndex(codewords: readonly string[]): CodewordIndex {
  const cached = codewordIndexes.get(codewords);
  if (cached !== undefined) return cached;
  const byLetters = new Map<string, string[]>();
  const byLength = new Map<number, { codeword: string; target: string[] }[]>();
  let longest = 0;
  for (const codeword of codewords) {
    const target = heardWords(codeword)
      .flat()
      .map((h) => h.letter);
    const key = target.join("");
    byLetters.set(key, [...(byLetters.get(key) ?? []), codeword]);
    byLength.set(target.length, [...(byLength.get(target.length) ?? []), { codeword, target }]);
    longest = Math.max(longest, target.length);
  }
  const index = { byLetters, byLength, longest };
  codewordIndexes.set(codewords, index);
  return index;
}

/**
 * Every one of `codewords` that `text` holds, read as {@link containsCodeword} reads each, in one
 * pass over the text: so a text can be checked against a whole codeword list as it is sent, which
 * one call to {@link containsCodeword} per codeword is far too slow for. A run of words that holds
 * a letter that may stand for any letter (see {@link heardWords}) is compared with every codeword of
 * its length; any other run is looked up by its letters.
 */
export function codewordsHeard(text: string, codewords: readonly string[]): Set<string> {
  const index = codewordIndex(codewords);
  const found = new Set<string>();
  for (const words of heardReadings(text)) {
    for (let start = 0; start < words.length; start++) {
      const joined: HeardLetter[] = [];
      for (let end = start; end < words.length && joined.length < index.longest; end++) {
        // One push per letter: spreading a word into one call fails on a very long word.
        for (const letter of words[end] ?? []) joined.push(letter);
        const candidates = index.byLength.get(joined.length);
        if (candidates === undefined) continue;
        if (joined.some((h) => h.free)) {
          for (const { codeword, target } of candidates) if (readsAs(joined, target)) found.add(codeword);
        } else {
          for (const codeword of index.byLetters.get(joined.map((h) => h.letter).join("")) ?? []) found.add(codeword);
        }
      }
    }
  }
  return found;
}

/**
 * `text`, someone else's words the bridge is about to hand the voice model, with every stop or
 * hang-up phrase in it replaced by that phrase's plain name ({@link TRIGGER_PHRASE_NAMES}), and,
 * given the pending permission's `codeword`, every approval or denial phrase it makes, so a model
 * that reads the text back says the name and never the phrase. It finds the phrases exactly as
 * {@link containsTriggerPhrase} does, so no stop or hang-up phrase that guard would refuse
 * survives; the codeword alone, without its verb, is no phrase and is kept. The words between and
 * around the phrases are kept as written, and text with no phrase in it is returned unchanged.
 * Matches that overlap (the same phrase heard in two readings, or a phrase repeated without a
 * break) are named once, as one stretch of text, so no part of either is left.
 */
export function nameTriggerPhrases(text: string, codeword: string | null = null): string {
  const readings = heardReadings(text);
  const phrases: { readonly phrase: string; readonly name: string }[] = [
    { phrase: STOP_PHRASE, name: TRIGGER_PHRASE_NAMES.stop },
    { phrase: HANG_UP_PHRASE, name: TRIGGER_PHRASE_NAMES.hangUp },
    ...(codeword === null
      ? []
      : [
          { phrase: approvalPhrase(codeword), name: TRIGGER_PHRASE_NAMES.approve },
          { phrase: denialPhrase(codeword), name: TRIGGER_PHRASE_NAMES.deny },
        ]),
  ];
  const found = phrases
    .flatMap(({ phrase, name }) => phraseSpans(readings, phrase).map((span) => ({ ...span, name })))
    .sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: { start: number; end: number; name: string }[] = [];
  for (const span of found) {
    const last = merged.at(-1);
    if (last !== undefined && span.start < last.end) last.end = Math.max(last.end, span.end);
    else merged.push({ ...span });
  }
  let named = "";
  let at = 0;
  for (const span of merged) {
    named += text.slice(at, span.start) + span.name;
    at = span.end;
  }
  return named + text.slice(at);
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
 * A complete sentence, with when each part of its text reached the splitter: a stamp is whatever
 * clock the caller pushes with (the router's own clock, for when a fragment arrived).
 */
export interface StampedSentence {
  readonly text: string;
  /** Whether it began inside a quotation that an earlier sentence opened and none had closed. */
  readonly inQuotation: boolean;
  /** Whether the first non-whitespace character arrived at or after `stamp`. */
  beganAtOrAfter(stamp: number): boolean;
  /**
   * The part of the sentence that arrived at or after `stamp`, from the start of the first word
   * that finished arriving then: "" when all of it arrived earlier, the whole text when all of it
   * arrived since.
   */
  arrivedSince(stamp: number): string;
}

/** Where, within buffered text, a fragment pushed with `stamp` begins. */
interface Arrival {
  readonly at: number;
  readonly stamp: number;
}

/**
 * Marks that open and close a quotation, each taken to do whichever is due, since languages pair
 * them differently (“a”, „a“, «a»). Single marks are left out: most are apostrophes.
 */
const DOUBLE_QUOTATION_MARKS = /["＂“”„‟«»「」『』〝〞〟`]/gu;

const WORD_CHAR = /[\p{L}\p{N}'’-]/u;

/**
 * Incrementally splits streamed transcript text into complete sentences.
 *
 * Invariants: sentences are emitted in order, trimmed and non-empty; text after the last
 * terminator stays buffered until more text arrives or {@link flush} is called. Because a final
 * sentence has no following whitespace, callers must `flush()` after the speaker goes quiet. Each
 * stamped sentence knows when every part of its text was pushed, so a caller can tell the words
 * that arrived after some moment from those already under way before it. A quotation left open is
 * forgotten at a flush, when the speaker has gone quiet, so one stray mark never marks what is said
 * from then on as quoted.
 */
export class SentenceSplitter {
  #buffer = "";
  /** Where each pushed fragment begins in the buffer, oldest first; the first is at 0. */
  #arrivals: Arrival[] = [];
  /** Whether the text emitted so far, since the last flush, left a quotation open. */
  #quoting = false;

  /** Adds a transcript fragment and returns every sentence it completed. */
  push(delta: string): string[] {
    return this.pushStamped(delta, 0).map((s) => s.text);
  }

  /** Adds a transcript fragment that arrived at `stamp` and returns every sentence it completed. */
  pushStamped(delta: string, stamp: number): StampedSentence[] {
    if (delta !== "") this.#arrivals.push({ at: this.#buffer.length, stamp });
    this.#buffer += delta;
    const sentences: StampedSentence[] = [];
    for (;;) {
      const match = SENTENCE_END.exec(this.#buffer);
      if (match === null) break;
      const sentence = this.#take(match.index + match[0].length);
      if (sentence !== null) sentences.push(sentence);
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

  /** A terminated tail with its arrival times, still held for normal transcript processing. */
  peekTerminatedStamped(): StampedSentence | null {
    return this.peekTerminated() === null ? null : this.#stamp(this.#buffer, this.#arrivals);
  }

  /** Whether the buffered text begins inside a quotation an earlier sentence opened. */
  inQuotation(): boolean {
    return this.#quoting;
  }

  /** Whether part of a sentence is buffered, waiting for the words or whitespace that complete it. */
  buffering(): boolean {
    return this.#buffer.trim() !== "";
  }

  /** Emits whatever is buffered as a final sentence (or null if nothing is) and resets. */
  flush(): string | null {
    return this.flushStamped()?.text ?? null;
  }

  /** {@link flush}, keeping when each part of the sentence arrived. */
  flushStamped(): StampedSentence | null {
    const sentence = this.#take(this.#buffer.length);
    this.#quoting = false;
    return sentence;
  }

  /** Removes the buffer's first `end` characters, returning them as a sentence (null if blank). */
  #take(end: number): StampedSentence | null {
    const arrivals = this.#arrivals.filter((a) => a.at < end);
    const raw = this.#buffer.slice(0, end);
    const sentence = this.#stamp(raw, arrivals);
    for (const mark of raw.matchAll(DOUBLE_QUOTATION_MARKS)) {
      // A straight mark after a digit, with no quotation open, is inches or seconds.
      if (!this.#quoting && mark[0] === '"' && /\d$/u.test(raw.slice(0, mark.index))) continue;
      this.#quoting = !this.#quoting;
    }
    const carried = arrivals.at(-1);
    this.#buffer = this.#buffer.slice(end);
    this.#arrivals = this.#arrivals.filter((a) => a.at >= end).map((a) => ({ at: a.at - end, stamp: a.stamp }));
    // The rest of the fragment that completed this sentence arrived with it.
    if (carried !== undefined && this.#buffer !== "" && this.#arrivals[0]?.at !== 0) this.#arrivals.unshift({ at: 0, stamp: carried.stamp });
    return sentence;
  }

  /** Keeps arrival times relative to the trimmed sentence, independent of buffer consumption. */
  #stamp(raw: string, arrivals: readonly Arrival[]): StampedSentence | null {
    const lead = raw.length - raw.trimStart().length;
    const text = raw.trim();
    if (text === "") return null;
    const first = arrivals.findLast(({ at }) => at <= lead);
    const pieces = arrivals.map((a) => ({ from: Math.max(0, a.at - lead), stamp: a.stamp }));
    return {
      text,
      inQuotation: this.#quoting,
      beganAtOrAfter(stamp: number): boolean {
        return first !== undefined && first.stamp >= stamp;
      },
      arrivedSince(stamp: number): string {
        const first = pieces.find((p) => p.stamp >= stamp);
        if (first === undefined) return "";
        let from = Math.min(first.from, text.length);
        // A word split across two fragments finished arriving with the later one.
        while (from > 0 && WORD_CHAR.test(text[from - 1] ?? "") && WORD_CHAR.test(text[from] ?? "")) from--;
        return text.slice(from).trim();
      },
    };
  }
}
