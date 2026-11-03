/**
 * The agent data contract: what passes between the bridge and the agent session it serves, as
 * data. A spoken request on its way into the session, the verdict on a permission request the
 * session is holding, and the names of the states a spoken request moves through on delivery.
 *
 * Only data lives here. The events an agent adapter reports (today Claude Code's `ClaudeEvent`,
 * whose permission request carries a live callback) stay in that adapter.
 *
 * @see ../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("The agent contract")
 */
import { z } from "zod";

/** A decision the server returns to a pending `PermissionRequest` hook. */
export type PermissionDecision =
  | { readonly behavior: "allow" }
  | { readonly behavior: "deny"; readonly message: string }
  /** No decision: Claude Code falls through to its normal terminal prompt. */
  | { readonly behavior: "passthrough" };

/** Runtime schema of a {@link PermissionDecision}. */
export const permissionDecisionSchema = z.discriminatedUnion("behavior", [
  z.object({ behavior: z.literal("allow") }),
  z.object({ behavior: z.literal("deny"), message: z.string() }),
  z.object({ behavior: z.literal("passthrough") }),
]);

/**
 * A spoken request on its way into the bound Claude Code session: the delegation id the voice
 * model gave it (the id in the envelope's tag) and the envelope text Claude reads. The id is how
 * the session's plugin claims and acknowledges the request, and how a hook that sees the
 * envelope enter the session is matched back to the delegation waiting for that confirmation.
 */
export interface SpokenRequest {
  readonly id: string;
  readonly text: string;
}

/** Runtime schema of a {@link SpokenRequest}. */
export const spokenRequestSchema = z.object({ id: z.string(), text: z.string() });

/**
 * The states a spoken request moves through on its way to an answer: `queued` (waiting for the
 * session), `delivered` (handed to it), `taken-up` (the session started on it), `answered` (the
 * agent replied) or `undelivered` (it never reached the session). Spoken requests queue, and none
 * is ever superseded by a later one, so there is no state for that.
 */
export const DELIVERY_STATES = ["queued", "delivered", "taken-up", "answered", "undelivered"] as const;
export type DeliveryState = (typeof DELIVERY_STATES)[number];

/** Runtime schema of a {@link DeliveryState}. */
export const deliveryStateSchema = z.enum(DELIVERY_STATES);
