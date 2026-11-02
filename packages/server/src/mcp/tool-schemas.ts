/**
 * Input schema for the `say` tool, defined once and shared by the stdio MCP server (which
 * advertises it to Claude) and the HTTP API (which re-validates it on arrival), so the two
 * surfaces can never disagree about what a valid call looks like.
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
