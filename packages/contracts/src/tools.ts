/**
 * The `say` tool's contract, defined once. The stdio MCP server imports it from here to advertise
 * the input to Claude, and `/api/tools/say` imports it to re-validate each call on arrival and
 * answer with an outcome; `bin/vox` repeats its character limit and wording, pinned here by the
 * `vox` UAT, and leaves the token-estimate refusal (`say-tokens.ts`) to the route.
 * So the surfaces can never disagree about what a valid call looks like or what Claude is told
 * about it. The agent's other capability, `doctor`, takes no input; its schema lives here too.
 */
import { z } from "zod";
import { estimateSayTokens, sayTooManyTokensMessage, SAY_TOKEN_BUDGET } from "./say-tokens.js";

/**
 * Longest text Claude may ask the voice agent to speak in one `say` call: room for six sentences
 * of about 25 words each. The sentence count is guidance to Claude, not enforced; only this cap
 * is. Counted after trimming in Unicode code points: the unit JSON Schema's `maxLength` (which the MCP tool advertises) and
 * zod's `.max()` (from zod 4.5) count, so an emoji is one character even though it is two UTF-16
 * code units. `bin/vox` counts the same way.
 *
 * @see https://json-schema.org/draft/2020-12/json-schema-validation#section-6.3.1
 */
export const SAY_MAX_CHARS = 900;

/** Why a `say` call with no text (or only whitespace) is refused, on every surface. */
export const SAY_EMPTY_MESSAGE = "say needs the text to speak";

/**
 * Why a `say` call whose trimmed text is `length` code points long is refused. The MCP tool, the
 * HTTP API and `vox say` all give this wording; `bin/vox` repeats it and its UAT pins it here.
 */
export function sayTooLongMessage(length: number): string {
  return `say text is ${String(length)} characters; the limit is ${String(SAY_MAX_CHARS)}`;
}

/** Length of `text` in Unicode code points (a string iterates by code point). */
function codePointLength(text: string): number {
  let points = 0;
  for (const _ of text) points++;
  return points;
}

/** Fields of a `say` call. Spoken text only: up to six sentences, fewer when fewer will do. */
export const sayShape = {
  text: z
    .string()
    .trim()
    .min(1, { error: SAY_EMPTY_MESSAGE })
    .max(SAY_MAX_CHARS, {
      error: (issue) => sayTooLongMessage(typeof issue.input === "string" ? codePointLength(issue.input) : SAY_MAX_CHARS + 1),
    })
    // Text already refused as empty or over the cap gets only that reason, not a second one.
    .refine((text) => text === "" || codePointLength(text) > SAY_MAX_CHARS || estimateSayTokens(text) <= SAY_TOKEN_BUDGET, {
      error: (issue) => sayTooManyTokensMessage(typeof issue.input === "string" ? estimateSayTokens(issue.input) : SAY_TOKEN_BUDGET + 1),
    }),
};

/** Complete `say` input as advertised to Claude. */
export const sayInputSchema = z.object(sayShape);

/**
 * What the bridge did with a `say` call it accepted. `sent`: the text went to the voice agent
 * through a currently open transport; this is a handoff, not confirmation of audio playout.
 * `no-live-call`: no live voice session accepted the text, so the reply belongs in the terminal.
 * `not-bound-session`: the caller is a Claude Code session
 * other than the one the bridge is bound to, so nothing was spoken; the bridge serves one
 * session's voice, and the tool is available in every session where the MCP server is
 * registered.
 * `held-for-permission`: a permission question is waiting for the user's spoken answer, and a
 * reply beside it could steer that answer, so the text waits and plays once the question is
 * settled; if the call ends or the bridge is re-bound first, it is dropped unspoken.
 * `hold-full`: as many replies as the bridge holds behind a question already wait, so this one
 * was not spoken. `contains-trigger-phrase`: the text holds a phrase the bridge acts on when the
 * voice agent speaks it (stopping Claude, hanging up, or the pending permission's answer), so it
 * was not spoken.
 */
export const SAY_OUTCOMES = [
  "sent",
  "not-bound-session",
  "no-live-call",
  "held-for-permission",
  "hold-full",
  "contains-trigger-phrase",
] as const;
export type SayOutcome = (typeof SAY_OUTCOMES)[number];

/** Body of the bridge's 200 answer to a `say` call. */
export const sayResultSchema = z.object({ ok: z.literal(true), outcome: z.enum(SAY_OUTCOMES) });

/**
 * The one-line, non-error result each outcome gives Claude. The MCP tool returns it as the tool
 * result and `vox say` prints it on stdout, so both surfaces answer alike; `bin/vox` repeats
 * these strings (it runs no Node) and its UAT pins them to this table.
 */
export const SAY_RESULT_TEXT: Readonly<Record<SayOutcome, string>> = {
  sent: "Sent to the voice agent.",
  "no-live-call": "Not spoken: no live call could accept this reply; nobody heard it. Put your reply in the terminal.",
  "not-bound-session":
    "Not spoken: Agent Vox is bound to another Claude Code session; carry on in the terminal.",
  "held-for-permission":
    "Held: a permission question is waiting for the user's spoken answer. This reply plays once it is answered or passes to the terminal, within about a minute; if the call ends first, it is dropped and nobody hears it. Do not send it again.",
  "hold-full":
    "Not spoken: four replies are already waiting behind a permission question; nobody heard this one. Put your reply in the terminal.",
  "contains-trigger-phrase":
    "Not spoken: the text contains a phrase the voice agent acts on (stopping Claude, hanging up, or a permission answer); nobody heard it. Say the same thing in other words.",
};

/**
 * The `doctor` tool's input: none. `doctor` reports what the running bridge is doing, read-only,
 * and has no option on either agent surface, so `vox doctor` and the MCP tool validate against
 * this one empty, strict schema and cannot drift into different options.
 */
export const doctorInputSchema = z.strictObject({});
