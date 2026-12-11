/** The rendered request envelope grammar shared by the Claude adapter and the plugin reader. */

const TAG_OPEN = "[agentvox · ";
const TAG_CLOSE = "]";
const REQUEST_KIND = "request";
const SPEAKER_OPEN = " Spoken request from ";
const SPEAKER_CLOSE = ":";
const QUOTE = '"';
const LABEL_SEPARATOR = ": ";
const LINE_END = "(?:\\n|$)";

/** The labels that distinguish the caller from the voice agent in an exchange. */
export const VOICE_LINE_LABEL = "Voice agent";
export const UNNAMED_SPEAKER = "the user";

/** The display label on the user's lines, including when their name matches the voice label. */
export function userLineLabel(who: string, displayName = who === UNNAMED_SPEAKER ? "The user" : who): string {
  return who.toLowerCase() === VOICE_LINE_LABEL.toLowerCase() ? "The user" : displayName;
}

/** The marker that distinguishes a bridge row from ordinary session text. */
export function envelopeTag(kind: string, id?: string): string {
  return TAG_OPEN + kind + (id === undefined ? "" : " " + id) + TAG_CLOSE;
}

/** The shared first line of a request, with or without a quoted transcript. */
export function requestHeader(id: string, who: string): string {
  return envelopeTag(REQUEST_KIND, id) + SPEAKER_OPEN + who + SPEAKER_CLOSE;
}

/** The lead on one labelled, quoted turn. */
function quotedTurnLead(label: string): string {
  return label + LABEL_SEPARATOR + QUOTE;
}

/** One normalized transcript line with an optional speaker label. */
export function quotedLine(text: string, label?: string): string {
  return (label === undefined ? QUOTE : quotedTurnLead(label)) + text + QUOTE;
}

/** Reads the words from one quoted turn belonging to the requested speaker. */
export function quotedTurnText(line: string, label: string): string | null {
  const lead = quotedTurnLead(label);
  return line.startsWith(lead) && line.endsWith(QUOTE) ? line.slice(lead.length, -QUOTE.length) : null;
}

/** Quotes the literal portions of the envelope for use in a regular expression. */
function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const tagStart = "^" + escapeRegex(TAG_OPEN);
const tagEnd = escapeRegex(TAG_CLOSE);
const requestStart = tagStart + escapeRegex(REQUEST_KIND + " ");
const tagContent = "[^" + tagEnd + "]";
const tagWord = "[^" + tagEnd + "\\s]+";
const request = requestStart + tagContent + "+" + tagEnd + escapeRegex(SPEAKER_OPEN) +
  "(?<who>[^\\n]+?)" + escapeRegex(SPEAKER_CLOSE) + "\\s*\\n";
const quote = escapeRegex(QUOTE);

/** Recognizers for requests relayed inside another session's preamble and trailer. */
export const DELEGATION_TAG_RE = new RegExp(requestStart + "(?<id>" + tagWord + ")" + tagEnd, "m");
export const DELEGATION_RE = new RegExp(request + quote + "(?<said>[\\s\\S]*?)" + quote + LINE_END, "m");
export const EXCHANGE_RE = new RegExp(
  request + "(?<lines>(?:[^\\n]+?" + escapeRegex(LABEL_SEPARATOR) + quote + "[^\\n]*" + quote + LINE_END + ")+)", "m",
);
/** Other envelope kinds are identified by their tag alone. */
export const ENVELOPE_RE = new RegExp(tagStart + "(?<kind>" + tagWord + ")" + tagContent + "*" + tagEnd, "m");
