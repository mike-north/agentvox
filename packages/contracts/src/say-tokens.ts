/**
 * How many tokens a `say` text will take as one context append to the voice model, estimated
 * before the text is accepted. Responsible for the estimate, its budget and the weights behind
 * it; not for the character cap (`tools.ts`) or for sending anything.
 *
 * Why it exists: each `say` text reaches the voice model as one context append, and the Live API
 * refuses an append over {@link SAY_TOKEN_LIMIT} tokens. A character cap cannot guard that, since
 * 900 characters of English is about 195 tokens and 900 characters of punctuation is about 600.
 * An append the model refuses is dropped, so the user hears nothing; refusing the text up front
 * lets the agent shorten it and say it again.
 *
 * The voice model's own tokenizer is not published, so the estimate rests on two different kinds
 * of ground, and the guarantee differs between them:
 *
 *  - Non-ASCII text is inside the limit by proof. A token is at least one UTF-8 byte, so a text
 *    never takes more tokens than bytes, and every non-ASCII weight is at least 0.9 of its
 *    character's byte length (pinned by a test). An accepted non-ASCII reply is then at most
 *    450 / 0.9 = 500 bytes, so at most 500 tokens, whatever the tokenizer.
 *  - ASCII text (letters, digits, whitespace) is priced from measurement against the GPT-4o
 *    family's tokenizer (o200k_base), the nearest one that can be measured, with a wide margin
 *    over what it counts. That is not a proof: a tokenizer that splits ASCII far worse than
 *    o200k_base could let a text through that the model refuses. Pricing ASCII at a token per
 *    byte would prove it, but would cut English to about 450 characters, short of the six
 *    sentences a reply may have.
 *
 * Either way the estimate may refuse a little early. `test/say-tokens.test.ts` compares it with
 * real counts.
 *
 * Measured with js-tiktoken 1.0.21 (o200k_base), in tokens per code point: for the prose rows, one
 * hand-written passage of 900 characters; for the others, 900 code points of random text of the
 * kind, worst of 20 runs. Random code points are the worst case; fluent prose in a two-byte script
 * costs about a fifth of the weight below, so the weight refuses prose that would have fit.
 *
 * | text                                  | measured |
 * | ------------------------------------- | -------- |
 * | ordinary English                      | 0.22     |
 * | Russian prose (900 characters)        | 0.28     |
 * | Arabic prose (900 characters)         | 0.33     |
 * | Greek prose (900 characters)          | 0.36     |
 * | Hebrew prose (900 characters)         | 0.37     |
 * | digits                                | 0.33     |
 * | random ASCII letters                  | 0.62     |
 * | random printable ASCII                | 0.76     |
 * | ASCII punctuation                     | 0.67     |
 * | ASCII control characters              | 1.00     |
 * | two-byte letters (U+0080-07FF)        | 1.71     |
 * | CJK ideographs                        | 1.94     |
 * | hangul                                | 2.30     |
 * | other three-byte characters           | 2.39     |
 * | emoji (U+1F300-1FAFF)                 | 2.57     |
 * | other astral characters               | 3.97     |
 *
 * @see https://github.com/openai/tiktoken (o200k_base)
 * @see https://platform.openai.com/docs/guides/realtime (the 500-token limit on one append)
 */

/** The most tokens the Live API accepts in one context append. @public */
export const SAY_TOKEN_LIMIT = 500;

/**
 * The most estimated tokens one `say` text may take: the API limit less a tenth, for the
 * difference between the voice model's tokenizer and the one measured here. The text is the
 * whole `content` of its append (the delegation id travels in its own field), so no tokens are
 * reserved for wrapping.
 *
 * @public
 */
export const SAY_TOKEN_BUDGET = Math.floor(SAY_TOKEN_LIMIT * 0.9);

/**
 * Estimated tokens for each kind of character: the one place to tune how the estimate treats a
 * script. Every non-ASCII weight is at least 0.9 of its UTF-8 byte length (the proof in the module
 * comment); the ASCII weights are measured with a margin.
 *
 * @public
 */
export const SAY_TOKEN_WEIGHTS = {
  /** A run of ASCII letters of up to {@link SAY_TOKEN_WEIGHTS.shortWordLetters} letters: one token per this many letters, rounded up. */
  lettersPerTokenInWord: 3,
  /** The longest letter run priced as an ordinary word; longer runs are priced as unbroken random letters. */
  shortWordLetters: 6,
  /** Each letter beyond a short word (measured 0.62 for unbroken random letters). */
  longRunLetter: 0.67,
  /** Each ASCII digit (measured 0.33; kept pessimistic because the voice model's tokenizer is unknown). */
  digit: 0.6,
  /** Each space, tab or newline: a token boundary more often than a token. */
  whitespace: 0.25,
  /** Every other ASCII character, control characters included (measured up to 1.00). */
  asciiOther: 1,
  /** A code point of two UTF-8 bytes: accented Latin, Greek, Cyrillic, Arabic, Hebrew (measured up to 1.71). */
  twoByte: 1.9,
  /** A code point of three UTF-8 bytes: CJK, Korean, most symbols (measured up to 2.39). */
  threeByte: 2.7,
  /** An emoji or pictograph, U+1F000-1FAFF, four UTF-8 bytes: at 0.9 of its byte length (measured up to 2.57). */
  emoji: 3.6,
  /** Any other code point of four UTF-8 bytes (measured up to 3.97). */
  astral: 4.4,
} as const;

/** Whether `code` is an ASCII letter. */
function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

/** Estimated tokens for a run of `length` ASCII letters. */
function letterRunTokens(length: number): number {
  const w = SAY_TOKEN_WEIGHTS;
  if (length <= w.shortWordLetters) return Math.ceil(length / w.lettersPerTokenInWord);
  return (
    Math.ceil(w.shortWordLetters / w.lettersPerTokenInWord) + (length - w.shortWordLetters) * w.longRunLetter
  );
}

/** Estimated tokens for one non-ASCII code point. */
function nonAsciiTokens(code: number): number {
  const w = SAY_TOKEN_WEIGHTS;
  if (code <= 0x7ff) return w.twoByte;
  if (code <= 0xffff) return w.threeByte;
  return code >= 0x1f000 && code <= 0x1faff ? w.emoji : w.astral;
}

/**
 * The tokens `text` is estimated to take as a context append, rounded up. Pessimistic by design
 * (see the module comment): a text estimated within {@link SAY_TOKEN_BUDGET} is inside the voice
 * model's append limit by proof for its non-ASCII characters and by measurement, with a margin,
 * for its ASCII ones; one estimated above it may still fit.
 *
 * @public
 */
export function estimateSayTokens(text: string): number {
  const w = SAY_TOKEN_WEIGHTS;
  let tokens = 0;
  let letters = 0;
  const closeLetterRun = () => {
    if (letters > 0) tokens += letterRunTokens(letters);
    letters = 0;
  };
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (isAsciiLetter(code)) {
      letters++;
      continue;
    }
    closeLetterRun();
    if (code > 0x7f) tokens += nonAsciiTokens(code);
    else if (code >= 0x30 && code <= 0x39) tokens += w.digit;
    else if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) tokens += w.whitespace;
    else tokens += w.asciiOther;
  }
  closeLetterRun();
  // Summing fractional weights leaves float noise (125 x 3.6 is 450.00000000000006); drop it before rounding up.
  return Math.max(0, Math.ceil(tokens - 1e-9));
}

/** The stable lead by which the shell recognizes a refusal for the append budget. @public */
export const SAY_TOKEN_REFUSAL_PREFIX = "say text is too long for the voice agent to take in one reply";

/**
 * Why a `say` call whose text is estimated at `estimate` tokens is refused, on every surface. It
 * tells the agent what to do about it, and names neither a particular coding agent nor any
 * quoting character, so `bin/vox` can lift it out of the bridge's JSON answer unchanged.
 *
 * @public
 */
export function sayTooManyTokensMessage(estimate: number): string {
  return `${SAY_TOKEN_REFUSAL_PREFIX} (about ${String(estimate)} tokens; the limit is ${String(SAY_TOKEN_BUDGET)}); shorten it, or keep the detail in the terminal`;
}
