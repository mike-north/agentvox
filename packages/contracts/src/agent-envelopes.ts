/**
 * The agent leg's claim wire data: how the bound agent session's plugin pulls a spoken request
 * off the bridge (`claim`), and reports what became of it (`delivered`, `dropped`). Each is the
 * body of one request or answer, strict, so a plugin and the bridge route validate against one
 * definition.
 *
 * Responsible for data and its schemas only. How the bridge routes or acts on them is the
 * bridge's business, and the live adapter port that uses them is not a contract.
 *
 * @see ../../../docs/superpowers/specs/2026-11-02-idle-session-delivery.md (the claim leg)
 */
import { z } from "zod";
import { spokenRequestSchema, type SpokenRequest } from "./agent.js";

/** Longest reason a session may attach to a dropped request; anything longer is a bug report, not a reason. @public */
export const REQUEST_DROPPED_REASON_MAX_CHARS = 500;

/** The session asks for the next request addressed to it. @public */
export interface RequestClaim {
  readonly sessionId: string;
}

/** The answer to a claim: the request now owned by the session, or null when none waits for it. @public */
export interface RequestClaimed {
  readonly request: SpokenRequest | null;
}

/** The claimed request entered the session as a user turn. @public */
export interface RequestDelivered {
  readonly sessionId: string;
  readonly requestId: string;
}

/** The session refused to submit the claimed request; it will not run. @public */
export interface RequestDropped {
  readonly sessionId: string;
  readonly requestId: string;
  readonly reason: string;
}

/** Runtime schema of a {@link RequestClaim}. @public */
export const requestClaimSchema = z.strictObject({ sessionId: z.string() });

/** Runtime schema of a {@link RequestClaimed}. @public */
export const requestClaimedSchema = z.strictObject({ request: spokenRequestSchema.nullable() });

/** Runtime schema of a {@link RequestDelivered}. @public */
export const requestDeliveredSchema = z.strictObject({ sessionId: z.string(), requestId: z.string() });

/** Runtime schema of a {@link RequestDropped}. @public */
export const requestDroppedSchema = z.strictObject({
  sessionId: z.string(),
  requestId: z.string(),
  reason: z.string().max(REQUEST_DROPPED_REASON_MAX_CHARS),
});
