/**
 * Redaction for text the user may be asked to approve: a shell command, a path or a search a tool
 * call would run. It hides the same secret shapes as `redact.ts`, under the opposite default for
 * what surrounds them. There, losing the rest of a line is harmless; here it would put a question
 * about half a command. So it upholds two invariants: a recognized credential never survives, and
 * text that could be a command is never dropped without {@link COMMAND_TEXT_HIDDEN} in its place.
 *
 * It reads just enough shell quoting to find where a quoted header ends. It is not a shell parser:
 * wherever nesting, here-documents or substitutions leave the end in doubt, it hides the rest of
 * the line and says so.
 *
 * @see https://pubs.opengroup.org/onlinepubs/9799919799/utilities/V3_chap02.html#tag_19_02 (quoting)
 * @see https://www.rfc-editor.org/rfc/rfc9110#section-11.6.2 (Authorization)
 * @see https://www.rfc-editor.org/rfc/rfc6265#section-4.2.1 (Cookie)
 */
import {
  CREDENTIAL_HEADER_MARKER,
  CREDENTIAL_HEADER_NAME,
  NOT_YET_REDACTED,
  SECRET_ASSIGNMENT_NAME,
  SECRET_SHAPES,
  type StringRule,
} from "./redact.js";

/** Stands in for a span that held a credential and may also have held part of the command. */
export const COMMAND_TEXT_HIDDEN = "[redacted: command text also hidden]";

/** Any marker redaction leaves in a command. */
export const REDACTION_MARKER = /\[redacted(?::[^\]]*)?\]/g;

/** Characters that separate words or commands, so a hidden span holding one may hide a command. */
const MAY_HOLD_COMMAND = /[\s;&|<>()`]/;

/**
 * Header values that are certainly only a credential: nothing, a scheme and one token, a scheme
 * and its parameters, or cookie pairs. None can hold a shell operator other than a cookie's `;`.
 */
const PLAIN_HEADER_VALUES: readonly RegExp[] = [
  /^[ \t]*(?:[A-Za-z][\w-]*[ \t]+)?(?:[A-Za-z0-9$][\w.~+/=:${}%-]*[ \t]*)?$/,
  /^[ \t]*[A-Za-z][\w-]*[ \t]+[\w-]+=(?:\\?"[^"\\;&|<>()`]*\\?"|[\w.-]+)(?:,[ \t]*[\w-]+=(?:\\?"[^"\\;&|<>()`]*\\?"|[\w.-]+))*[ \t]*$/,
  /^[ \t]*[\w.-]+=[^\s;&|<>()`\\]*(?:;[ \t]*[\w.-]+=[^\s;&|<>()`\\]*)*;?[ \t]*$/,
];

/** What may follow a header's closing quote: a variable that completes the value, then a word end. */
const ENDS_WORD = /(?:"?\$(?:\w+|\{\w+\})"?)?(?=$|[\s;&|<>)])/y;

/** The rest of a line, with escaped line breaks and folded header lines. */
const REST_OF_LINE = /(?:\\\r?\n|[^\r\n])*(?:\r?\n[ \t][^\r\n]*)*/y;

/**
 * An assigned value in a command. An unquoted one ends at a shell operator, and an empty one
 * (`NAME= command`) takes nothing from the command after it. Substitutions (`$(…)`, `${…}`) stay,
 * since they are command text and not a secret.
 */
const COMMAND_ASSIGNMENT: StringRule = {
  pattern: new RegExp(
    String.raw`(${SECRET_ASSIGNMENT_NAME}[ \t]*(?:=|:[ \t]*))${NOT_YET_REDACTED}(?!"?\$[({])` +
      String.raw`(?:"[^"\r\n]*"|'[^'\r\n]*'|["'][^\r\n]*|(?:\\${NOT_YET_REDACTED}[^\r\n]|"[^"\s]+"|'[^'\s]+'|${NOT_YET_REDACTED}[^\s"'\\;&|<>()\x60])+)`,
    "g",
  ),
  replacement: "$1[redacted]",
};

/** `command` with every recognized credential replaced, and a visible sign wherever more was lost. */
export function redactCommand(command: string): string {
  let out = redactHeaders(command);
  for (const rule of [COMMAND_ASSIGNMENT, ...SECRET_SHAPES]) out = applyVisibly(out, rule);
  return out;
}

/** Applies a rule, marking a match that could hold command text beside the secret. */
function applyVisibly(text: string, { pattern, replacement }: StringRule): string {
  return text.replace(pattern, (match: string, first: unknown) => {
    const kept = typeof first === "string" ? first : "";
    const marker = MAY_HOLD_COMMAND.test(match.slice(kept.length)) ? replacement.replace(/\[redacted[^\]]*\]/, COMMAND_TEXT_HIDDEN) : replacement;
    return marker.replace("$1", () => kept);
  });
}

function redactHeaders(command: string): string {
  const quoting = new Quoting(command);
  let out = "";
  let from = 0;
  for (const header of command.matchAll(CREDENTIAL_HEADER_NAME)) {
    if (header.index < from) continue;
    const valueStart = header.index + header[0].length;
    quoting.advanceTo(header.index);
    out += command.slice(from, header.index);
    const close = quoting.closingQuote(valueStart);
    if (close === null || !matchesAt(ENDS_WORD, command, close + 1)) {
      REST_OF_LINE.lastIndex = valueStart;
      REST_OF_LINE.test(command);
      from = REST_OF_LINE.lastIndex;
      out += COMMAND_TEXT_HIDDEN;
      quoting.lose(from);
      continue;
    }
    const value = command.slice(valueStart, close);
    // Text before the header inside the quotes may make the whole string a command of its own.
    const plain = quoting.opensAt(header.index) && PLAIN_HEADER_VALUES.some((shape) => shape.test(value));
    out += plain ? CREDENTIAL_HEADER_MARKER : COMMAND_TEXT_HIDDEN;
    from = close;
    quoting.skipTo(close);
  }
  return out + command.slice(from);
}

function matchesAt(sticky: RegExp, text: string, index: number): boolean {
  sticky.lastIndex = index;
  return sticky.test(text);
}

/**
 * The shell quoting in force at a position, read once from the start of the command. It is `sure`
 * only while no construct has appeared that starts a quoting context of its own.
 */
class Quoting {
  readonly #text: string;
  #index = 0;
  #quote: '"' | "'" | null = null;
  /** Index of the first character inside the current quotes. */
  #inside = 0;
  #wordStart = true;
  #sure = true;

  constructor(text: string) {
    this.#text = text;
  }

  /** Whether the current quotes hold nothing but blanks before `index`. */
  opensAt(index: number): boolean {
    return this.#quote !== null && this.#text.slice(this.#inside, index).trim() === "";
  }

  /** Moves over text inside the current quotes that is already accounted for. */
  skipTo(index: number): void {
    this.#index = index;
  }

  /** Resumes at `index` without knowing what quotes the skipped text opened or closed. */
  lose(index: number): void {
    this.#index = index;
    this.#sure = false;
  }

  /**
   * Where the current quotes close, searching from `from`; null outside quotes, when they never
   * close, or when a substitution or doubt about the quoting makes the answer unreliable.
   */
  closingQuote(from: number): number | null {
    if (!this.#sure || this.#quote === null) return null;
    if (this.#quote === "'") {
      const close = this.#text.indexOf("'", from);
      return close === -1 ? null : close;
    }
    for (let i = from; i < this.#text.length; i += 1) {
      const char = this.#text.charAt(i);
      if (char === "\\") i += 1;
      else if (char === '"') return i;
      else if (this.#substitutesAt(i)) return null;
    }
    return null;
  }

  advanceTo(target: number): void {
    while (this.#sure && this.#index < target) this.#step(target);
  }

  #step(target: number): void {
    const text = this.#text;
    const char = text.charAt(this.#index);
    if (this.#quote === "'") {
      if (char === "'") this.#quote = null;
    } else if (char === "\\") {
      this.#index += 1;
      this.#wordStart = false;
    } else if (this.#quote === '"') {
      if (char === '"') this.#quote = null;
      else if (this.#substitutesAt(this.#index)) this.#sure = false;
    } else if (char === "#" && this.#wordStart) {
      const end = text.indexOf("\n", this.#index);
      this.#index = end === -1 ? target : Math.min(end, target);
      return;
    } else if (char === "`" || text.startsWith("${", this.#index) || text.startsWith("$'", this.#index) || text.startsWith("<<", this.#index)) {
      this.#sure = false;
    } else if (char === '"' || char === "'") {
      this.#quote = char;
      this.#inside = this.#index + 1;
      this.#wordStart = false;
    } else {
      this.#wordStart = /[\s;&|<>()]/.test(char);
    }
    this.#index += 1;
  }

  #substitutesAt(index: number): boolean {
    return this.#text.charAt(index) === "`" || this.#text.startsWith("$(", index) || this.#text.startsWith("${", index);
  }
}
