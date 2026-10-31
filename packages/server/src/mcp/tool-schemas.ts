/**
 * Input schemas for the `say` and `present` tools, defined once and shared by the stdio MCP
 * server (which advertises them to Claude) and the HTTP API (which re-validates them on arrival),
 * so the two surfaces can never disagree about what a valid call looks like.
 */
import { z } from "zod";

/** Longest text Claude may ask the voice agent to speak in one `say` call. */
export const SAY_MAX_CHARS = 400;

/** Longest `summary` accepted for a whiteboard update (what the voice agent is told is on screen). */
export const SUMMARY_MAX_CHARS = 400;

/** Longest whiteboard title. */
export const TITLE_MAX_CHARS = 120;

/** Fields of a `say` call. Spoken text only: one or two short sentences. */
export const sayShape = {
  text: z.string().trim().min(1).max(SAY_MAX_CHARS),
};

/** Fields of a `present` call. */
export const presentShape = {
  title: z.string().trim().min(1).max(TITLE_MAX_CHARS),
  summary: z.string().trim().min(1).max(SUMMARY_MAX_CHARS),
  markdown: z.string().optional(),
  mermaid: z.string().optional(),
};

/** A whiteboard update must carry something to draw. */
export function hasBoardContent(input: { readonly markdown?: string | undefined; readonly mermaid?: string | undefined }): boolean {
  return (input.markdown?.trim() ?? "") !== "" || (input.mermaid?.trim() ?? "") !== "";
}

/** Message shown when {@link hasBoardContent} fails. */
export const BOARD_CONTENT_MESSAGE = "provide at least one of `markdown` or `mermaid`";

/** Complete `say` input as advertised to Claude. */
export const sayInputSchema = z.object(sayShape);

/** Complete `present` input as advertised to Claude. */
export const presentInputSchema = z
  .object(presentShape)
  .refine(hasBoardContent, { message: BOARD_CONTENT_MESSAGE });
