/**
 * The envelope a spoken request travels in when it is posted into the Claude Code session, and
 * the inverse that recognises it in a prompt the session reports.
 *
 * Its exact wording is a cross-package contract with the agentvox plugin: the status band
 * (agent-plugins/agentvox/hooks/register.tsx) and the voice-etiquette skill recognise a spoken request
 * by its `[agentvox · request <id>]` tag and its `Spoken request from <name>:` line, and the band
 * reads the user's words from the quoted line or from the lines labelled with the user's name.
 *
 * Invariant: only the envelope's own first line can open with the tag or the `Spoken request
 * from` wording. Transcript text is always on a labelled line, or inside the quoted line, and
 * never carries a line break.
 */
import { oneLine } from "../util/text.js";
import { CALL_START_TAG, type ExchangeLine, type RequestContinuation } from "@agtvox/contracts";
import { continuationNote } from "../core/continuation-note.js";
import { addressee } from "../core/user-name.js";

/** How the envelope labels the voice model's lines, telling them apart from the user's. */
export const VOICE_LINE_LABEL = "Voice agent";

/**
 * The instruction that closes every envelope. It states the guidance for `say`: as short as can
 * be while giving the user what they need to understand and decide, at most six sentences; a
 * choice put to the user is explained aloud (several are counted and named in one sentence with
 * the first in the same reply, then put one per reply; all at once if asked); detail stays in the
 * terminal. On the shell form it says `vox say` runs alone in its Bash call, because a composed
 * command waits at a permission prompt nobody answers when any other part of it is not allowed. Only the
 * character cap (`SAY_MAX_CHARS`) is enforced; no sentence is counted. The plugin's band reads
 * the user's words from the lines above it and never matches this line, so its wording can
 * change without a plugin release.
 */
const REPLY_LINE =
  "Reply for voice with the `say` tool, or the `vox say` shell command, alone in its Bash call (fetch any value in an earlier call and write it into the text), if the tool is missing: as short as you can while giving the user what they need to understand and decide, at most six sentences. If you put a choice or question to the user, explain it aloud with the options. Several questions or decisions: say how many and name them in one sentence, then put the first one in that same reply, then one per reply, waiting for each answer; if the user asks for them all at once, give them all. Code, paths, lists and long output stay in the terminal. Act on the request as transcribed; ask one short question first only if the words look garbled or cut off, or make no sense for this project.";

/**
 * How Claude is told to use the call's reply token: on every `say`, on both surfaces, never aloud
 * and never passed to a subagent. Shared by the envelope's last line and the call-start row.
 */
const REPLY_TOKEN_USE =
  "Pass it with every say (`replyToken` on the tool, `--reply-token` on `vox say`). Never speak it or give it to a subagent.";

/** The envelope's last line while a call is live: the call's reply token, again, for a session that lost it. */
function replyTokenLine(token: string): string {
  return `Reply token for this call: ${token}. ${REPLY_TOKEN_USE}`;
}

/**
 * The hidden row the agentvox plugin appends to the bound session's main conversation when a call
 * starts: the call's reply token, with nothing for Claude to answer. Rendered by the bridge, next
 * to the envelope, so its wording changes with the bridge; one line, opening with
 * {@link CALL_START_TAG}.
 */
export function renderCallStartRow(token: string): string {
  return `${CALL_START_TAG} A voice call is up. Reply token for this call: ${token}; it replaces any earlier one. ${REPLY_TOKEN_USE} Nothing to answer now: wait for a spoken request.`;
}

/**
 * The label on the user's lines: their name, or "The user" when the call carries none, or when
 * the name would read as the voice model's own label.
 */
function userLineLabel(userName: string | null): string {
  const name = addressee(userName).nameAtStart;
  return name.toLowerCase() === VOICE_LINE_LABEL.toLowerCase() ? addressee(null).nameAtStart : name;
}

/**
 * The quotation form keeps the two speakers' words distinct. Flattening transcript lines prevents
 * spoken words from starting a line that looks like an envelope tag or a speaker label.
 */
function quotedExchange(exchange: readonly ExchangeLine[], userName: string | null): string[] {
  const hasVoice = exchange.some((line) => line.speaker === "voice");
  const userLabel = userLineLabel(userName);
  return hasVoice
    ? exchange.map((line) => `${line.speaker === "voice" ? VOICE_LINE_LABEL : userLabel}: "${oneLine(line.text)}"`)
    : [`"${oneLine(exchange.filter((line) => line.speaker === "user").map((line) => line.text).join(" "))}"`];
}

/** A settled exchange is information, not authorization to act on the conversation. */
export function renderContextRow(sequence: number, exchange: readonly ExchangeLine[], userName: string | null): string {
  return [
    `[agentvox · context ${String(sequence)}] Conversation for context only; do not act until a spoken request arrives.`,
    ...quotedExchange(exchange, userName),
  ].join("\n");
}

/** A request referring to context already acknowledged by the bound session. */
export function renderActSignal(
  delegationId: string,
  firstSequence: number,
  lastSequence: number,
  userName: string | null,
  replyToken: string | null = null,
  continues?: RequestContinuation,
): string {
  return [
    `[agentvox · request ${delegationId}] Spoken request from ${addressee(userName).name}:`,
    `Act on the user's request in context ${String(firstSequence)} through ${String(lastSequence)}.`,
    ...(continues === undefined ? [] : [continuationNote(continues)]),
    REPLY_LINE,
    ...(replyToken === null ? [] : [replyTokenLine(replyToken)]),
  ].join("\n");
}

/**
 * The prompt envelope posted into Claude Code for a delegated spoken request. The tag reads as
 * the user's own request relayed by Agent Vox (`[agentvox · request <id>]`), not as one agent
 * delegating to another; the id is the GPT-Live delegation id. The request is attributed to the
 * call's user by name when the call carries one (`Spoken request from Ada:`), otherwise to "the
 * user". Kept as a pure function so the exact wording is unit-testable; the plugin's status band
 * and etiquette skill match this tag and the `Spoken request from <name>:` line, which open every
 * envelope unchanged.
 *
 * While a call is live the envelope ends with a line carrying the call's reply token, so a session
 * that lost it (after compaction or `/clear`) holds it again from the next spoken request.
 *
 * A request whose exchange holds only the user's words is one quoted line, as it has always been.
 * One that carries the voice model's lines lists the exchange in order, a line per speaker turn,
 * each labelled (`Voice agent: "…"`, `Ada: "…"`), so Claude reads a follow-up question directly
 * before the user's answer to it and never takes the voice model's words for the user's.
 *
 * One that opens with the rest of an earlier request's utterance says so on the line after the
 * exchange ({@link continuationNote}), so Claude never acts on those words alone.
 */
export function renderDelegationEnvelope(
  delegationId: string,
  exchange: readonly ExchangeLine[],
  userName: string | null,
  replyToken: string | null = null,
  continues?: RequestContinuation,
): string {
  const header = `[agentvox · request ${delegationId}] Spoken request from ${addressee(userName).name}:`;
  const body = quotedExchange(exchange, userName);
  return [header, ...body, ...(continues === undefined ? [] : [continuationNote(continues)]), REPLY_LINE, ...(replyToken === null ? [] : [replyTokenLine(replyToken)])].join("\n");
}

/**
 * The envelope's tag as it opens a line: a prompt that carries it anywhere (at its start, or
 * wrapped in another session's relay preamble) is a spoken request entering the session.
 */
const DELEGATION_TAG_RE = /^\[agentvox · request (?<id>[^\]\s]+)\]/m;

/**
 * The delegation id a prompt's envelope tag names, or null when the prompt is not (or does not
 * carry) a spoken request. The inverse of {@link renderDelegationEnvelope}'s tag, used to match
 * a prompt the session reports entering back to the delegation waiting to hear it was taken up.
 */
export function delegationIdOfPrompt(prompt: string): string | null {
  return DELEGATION_TAG_RE.exec(prompt)?.groups?.["id"] ?? null;
}
