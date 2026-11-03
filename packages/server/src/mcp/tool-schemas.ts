/**
 * The `say` tool's contract, defined once and shared by the stdio MCP server (which advertises
 * the input to Claude), the HTTP API (which re-validates it on arrival and answers with an
 * outcome) and the `vox say` UAT, so the surfaces can never disagree about what a valid call
 * looks like or what Claude is told about it.
 */
import { z } from "zod";

/** Longest text Claude may ask the voice agent to speak in one `say` call. */
export const SAY_MAX_CHARS = 400;

/** Fields of a `say` call. Spoken text only: one or two short sentences. */
export const sayShape = {
  text: z.string().trim().min(1).max(SAY_MAX_CHARS),
};

/** Complete `say` input as advertised to Claude. */
export const sayInputSchema = z.object(sayShape);

/**
 * What the bridge did with a `say` call it accepted. `sent`: the text went to the voice agent
 * (which speaks it when a call is up). `not-bound-session`: the caller is a Claude Code session
 * other than the one the bridge is bound to, so nothing was spoken; the bridge serves one
 * session's voice, and the tool is available in every session where the MCP server is
 * registered.
 */
export const SAY_OUTCOMES = ["sent", "not-bound-session"] as const;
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
  "not-bound-session":
    "Not spoken: the voice bridge is bound to another Claude Code session; carry on in the terminal.",
};
