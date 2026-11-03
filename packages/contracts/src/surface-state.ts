/**
 * The bridge state every surface renders from: the call, the mute, the bound agent session, the
 * spoken requests in flight, a pending permission question, the remote link's public half, and
 * which optional features the bridge has configured.
 *
 * State is the contract. A surface must be able to draw itself from state alone, since the
 * polling transport carries no events; events only enrich it. The bridge sends one shape to every
 * surface, leaving out a field a surface's role may not see (`remoteLink` for the phone) rather
 * than reshaping it.
 *
 * Every object is strict: an unknown key fails validation, so no field can hold a remote link or
 * its key. The link itself travels only in `remoteLink.mint`'s ack, to the surface that asked.
 *
 * @see ../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Domain state")
 */
import { z } from "zod";
import { deliveryStateSchema, type DeliveryState } from "./agent.js";

/** Where a call is: none, being set up, carrying audio, or being torn down. */
export type CallPhase = "idle" | "connecting" | "live" | "ending";

/** Which device holds the call's microphone: the laptop page or a phone through the mailbox. */
export type CallMedia = "laptop" | "phone";

/** How a spoken request ended: the agent replied, or it never reached the session. */
export type EndedDelivery = "answered" | "undelivered";

/** The agent session the bridge is bound to, as surfaces show it. */
export interface BridgeSessionState {
  /** The bound adapter's platform id, `"claude-code"` today. */
  readonly agent: string;
  readonly label: string;
  readonly cwd: string | null;
  /** The platform's own session id, when it has told the bridge one. */
  readonly id: string | null;
  /** Whether the session is still there to talk to (its process runs and its inbox exists). */
  readonly reachable: boolean;
  /** Whether the adapter has heard from the session since binding, by whatever channel. */
  readonly activitySeen: boolean;
}

/** A spoken request and how far its delivery has got. */
export interface RequestInFlight {
  readonly id: string;
  readonly delivery: DeliveryState;
}

/**
 * The optional features this bridge has configured, so a surface offers only what can work.
 * Grouped so each later capability has one home. Holds no secret, so every role sees it.
 */
export interface BridgeFeatures {
  /** Whether remote links (a phone joining through the mailbox) are configured. */
  readonly remoteLinks: boolean;
}

/** The full state of a bridge, as every surface receives it. */
export interface BridgeState {
  readonly call: { readonly phase: CallPhase; readonly media: CallMedia | null };
  /** Whether the call's microphone is muted; false whenever no call is up. */
  readonly muted: boolean;
  /** The bound agent session; null when the bridge is unbound. */
  readonly session: BridgeSessionState | null;
  readonly agent: {
    /** Every spoken request not yet in a terminal state, oldest first (they queue). */
    readonly requests: readonly RequestInFlight[];
    /** The most recent request that ended, so a surface can say "not received" after the fact. */
    readonly lastEnded: { readonly id: string; readonly delivery: EndedDelivery } | null;
  };
  /** The permission question the session is holding for a spoken answer; null when none. */
  readonly permission: { readonly id: string; readonly toolName: string; readonly description: string } | null;
  /**
   * The one remote link waiting for a phone, by id and expiry only (never the link, whose
   * fragment is its key); null when none. Absent for a surface whose role may not see it.
   */
  readonly remoteLink?: { readonly id: string; readonly expiresAt: string } | null;
  readonly features: BridgeFeatures;
}

/** Runtime schema of a {@link BridgeState}; strict at every level. */
export const bridgeStateSchema = z.strictObject({
  call: z.strictObject({
    phase: z.enum(["idle", "connecting", "live", "ending"]),
    media: z.enum(["laptop", "phone"]).nullable(),
  }),
  muted: z.boolean(),
  session: z
    .strictObject({
      agent: z.string(),
      label: z.string(),
      cwd: z.string().nullable(),
      id: z.string().nullable(),
      reachable: z.boolean(),
      activitySeen: z.boolean(),
    })
    .nullable(),
  agent: z.strictObject({
    requests: z.array(z.strictObject({ id: z.string(), delivery: deliveryStateSchema })).readonly(),
    lastEnded: z.strictObject({ id: z.string(), delivery: z.enum(["answered", "undelivered"]) }).nullable(),
  }),
  permission: z.strictObject({ id: z.string(), toolName: z.string(), description: z.string() }).nullable(),
  remoteLink: z.strictObject({ id: z.string(), expiresAt: z.string() }).nullable().exactOptional(),
  features: z.strictObject({ remoteLinks: z.boolean() }),
});
