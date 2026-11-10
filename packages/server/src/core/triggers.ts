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
const LOOKALIKE_RUN = new RegExp(`[${Object.keys(LOOKALIKES).join("")}]`, "gu");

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
 * A run of letters from {@link NO_LOOKALIKE_SCRIPT}, or a run of anything else: how a visible
 * word is cut into words, so that a Latin word inside a Japanese, Chinese or Korean clause stands
 * on its own.
 */
const SCRIPT_RUN = new RegExp(`[${NO_LOOKALIKE_SCRIPT}]+|[^${NO_LOOKALIKE_SCRIPT}]+`, "gu");

/** One letter from {@link NO_LOOKALIKE_SCRIPT}, which never stands for another letter. */
const NO_LOOKALIKE_LETTER = new RegExp(`^[${NO_LOOKALIKE_SCRIPT}]$`, "u");

/** One letter or digit as heard, and whether it may stand for any letter (see {@link heardWords}). */
interface HeardLetter {
  readonly letter: string;
  readonly free: boolean;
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
 */
function heardWords(text: string): HeardLetter[][] {
  const written = text.normalize("NFKC").normalize("NFD").replace(/\p{Mn}/gu, "");
  return written
    .split(/[^\p{L}\p{N}\p{Cf}]+/u)
    .flatMap((visible) => {
      const mixed = /[A-Za-z]/u.test(visible);
      return visible
        .split(/\p{Cf}+/u)
        .flatMap((piece) => piece.match(SCRIPT_RUN) ?? [])
        .map((word) =>
          Array.from(word.replace(LOOKALIKE_RUN, (letter) => LOOKALIKES[letter] ?? letter).toLowerCase()).map((letter) => ({
            letter,
            free:
              !PLAIN_LETTER.test(letter) &&
              /^\p{L}$/u.test(letter) &&
              !NO_LOOKALIKE_LETTER.test(letter) &&
              (mixed || OTHER_LATIN_LETTER.test(letter)),
          })),
        );
    })
    .filter((word) => word.length > 0);
}

/** Whether `heard` (one word, or words joined across a break) reads as `target`, letter by letter. */
function readsAs(heard: readonly HeardLetter[], target: readonly string[]): boolean {
  return heard.length === target.length && heard.every((h, i) => h.letter === target[i] || h.free);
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
 * "Hanging\u200Bup", "hangingup"), since a voice reads each of those as the phrase. The phrase's
 * ends must still fall on word ends, so "stopped" or "hung" never match; a phrase inside a longer
 * sentence does. Not caught: a phrase split across two separate says, and a word written wholly in
 * lookalikes from a script other than Cyrillic or Greek.
 */
export function containsTriggerPhrase(text: string, codeword: string | null): boolean {
  const words = heardWords(text);
  const phrases = [STOP_PHRASE, HANG_UP_PHRASE, ...(codeword === null ? [] : [codeword])];
  return phrases.some((phrase) => {
    const target = heardWords(phrase)
      .flat()
      .map((h) => h.letter);
    for (let start = 0; start < words.length; start++) {
      const joined: HeardLetter[] = [];
      for (let end = start; end < words.length && joined.length < target.length; end++) {
        joined.push(...(words[end] ?? []));
        if (readsAs(joined, target)) return true;
      }
    }
    return false;
  });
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

const WORD_CHAR = /[\p{L}\p{N}'’-]/u;

/**
 * Incrementally splits streamed transcript text into complete sentences.
 *
 * Invariants: sentences are emitted in order, trimmed and non-empty; text after the last
 * terminator stays buffered until more text arrives or {@link flush} is called. Because a final
 * sentence has no following whitespace, callers must `flush()` after the speaker goes quiet. Each
 * stamped sentence knows when every part of its text was pushed, so a caller can tell the words
 * that arrived after some moment from those already under way before it.
 */
export class SentenceSplitter {
  #buffer = "";
  /** Where each pushed fragment begins in the buffer, oldest first; the first is at 0. */
  #arrivals: Arrival[] = [];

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
    return this.#take(this.#buffer.length);
  }

  /** Removes the buffer's first `end` characters, returning them as a sentence (null if blank). */
  #take(end: number): StampedSentence | null {
    const raw = this.#buffer.slice(0, end);
    const lead = raw.length - raw.trimStart().length;
    const text = raw.trim();
    const pieces = this.#arrivals.filter((a) => a.at < end).map((a) => ({ from: Math.max(0, a.at - lead), stamp: a.stamp }));
    const carried = pieces.at(-1);
    this.#buffer = this.#buffer.slice(end);
    this.#arrivals = this.#arrivals.filter((a) => a.at >= end).map((a) => ({ at: a.at - end, stamp: a.stamp }));
    // The rest of the fragment that completed this sentence arrived with it.
    if (carried !== undefined && this.#buffer !== "" && this.#arrivals[0]?.at !== 0) this.#arrivals.unshift({ at: 0, stamp: carried.stamp });
    if (text === "") return null;
    return {
      text,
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
