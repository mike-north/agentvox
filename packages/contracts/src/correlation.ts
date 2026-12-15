/**
 * Correlation ids: the fixed names under which every bridge event, and later every surface and
 * agent record, carries the ids of the things it concerns, so one spoken request can be followed
 * across the voice model, the bridge, the agent session and every surface by matching ids.
 *
 * Each id is optional: a record carries whichever are in scope where it was made. The names are
 * part of the contract (log readers and reports match on them), so they never change meaning.
 *
 * @see ../../../docs/superpowers/specs/2026-11-02-observability-design.md (§3.1, correlation ids)
 */
import { z } from "zod";

/** The ids a record may carry, each under its fixed name. @public */
export interface CorrelationIds {
  /** One bridge process: a short random id minted when it starts (`r_` and 6 hex characters). */
  readonly run?: string;
  /** The agent session the bridge is bound to (Claude Code's `session_id`). */
  readonly session?: string;
  /** One voice call: the voice model's session id (GPT-Live's `live_…`). */
  readonly call?: string;
  /** One connected surface (for the companion page, its per-load client id). */
  readonly surface?: string;
  /** One spoken request, from the voice model's delegation id (`item_…`) to its answer. */
  readonly request?: string;
  /** One permission hold: the bridge's speakable request id. */
  readonly permission?: string;
  /** One remote link's mailbox. */
  readonly mailbox?: string;
  /** One command: a surface command id, or a command the bridge sent the voice model (`vc_…`). */
  readonly command?: string;
}

/** Every correlation id name, in the order the contract lists them. @public */
export const CORRELATION_ID_NAMES = [
  "run",
  "session",
  "call",
  "surface",
  "request",
  "permission",
  "mailbox",
  "command",
] as const satisfies readonly (keyof CorrelationIds)[];

/** Runtime schema of {@link CorrelationIds}: each id, when present, is a non-empty string. @public */
export const correlationIdsSchema = z
  .object({
    run: z.string().min(1).exactOptional(),
    session: z.string().min(1).exactOptional(),
    call: z.string().min(1).exactOptional(),
    surface: z.string().min(1).exactOptional(),
    request: z.string().min(1).exactOptional(),
    permission: z.string().min(1).exactOptional(),
    mailbox: z.string().min(1).exactOptional(),
    command: z.string().min(1).exactOptional(),
  })
  .strict();
