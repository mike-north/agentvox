/**
 * The bridge state every surface renders from: the call (and one being placed), the mute, the bound agent session, the
 * last unexpected call end, spoken requests in flight, a pending permission question, the remote link's public half, and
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

/**
 * A call requested from a session that no page has started:
 *  - `waiting`: the companion page offers pickup until the bridge's deadline;
 *  - `lapsed`: no page started it in time, so the call did not start. It stays until the next
 *    call, placement, hang-up or bind, so a surface can say so rather than go quiet.
 * Its id is the one a `busy` answer names. Holds nothing secret.
 *
 * @public
 */
export interface CallPlacement {
  readonly id: string;
  readonly status: "waiting" | "lapsed";
  /** Bridge deadline in Unix milliseconds, included on snapshots for the companion page. */
  readonly expiresAt?: number;
  /** A direct Call action already authorized the page to start this placement. */
  readonly startOnArrival?: boolean;
  /** Session that requested pickup, when different from the current binding or after expiry. */
  readonly sessionId?: string;
  /** Display name of a deferred destination when it differs from the current binding. */
  readonly sessionLabel?: string;
}

/** Why a call ended unexpectedly, without service payloads or transcript text. @public */
export type CallDropReason = "connection-lost" | "expired" | "unknown";

/** Classifies service reasons; an explicit close request is an intentional end. @public */
export function callDropReason(reason: string): CallDropReason | null {
  if (reason === "close_requested") return null;
  if (reason === "expired") return "expired";
  if (reason === "connection_lost" || reason === "disconnected") return "connection-lost";
  return "unknown";
}

/** Which existing action can get this surface another call. @public */
export type CallDropRecovery = "place-call" | "start-here" | "fresh-link";

/** The safe explanation and an action the receiving surface can actually offer. @public */
export function callDropDetail(reason: CallDropReason, recovery: CallDropRecovery = "place-call"): string {
  const explanation = reason === "connection-lost" ? "The connection was lost." : reason === "expired" ? "The voice session expired." : "The call ended unexpectedly.";
  const action = recovery === "fresh-link"
    ? "Ask the laptop for a fresh remote link."
    : recovery === "start-here" ? "Start a new call here." : "Press Call to start again.";
  return `${explanation} ${action}`;
}

/** Where a call is: none, being set up, carrying audio, or being torn down. @public */
export type CallPhase = "idle" | "connecting" | "live" | "awaiting-rejoin" | "ending";

/** Which device holds the call's microphone: the laptop page or a phone through the mailbox. @public */
export type CallMedia = "laptop" | "phone";

/**
 * How a spoken request ended: the agent replied (`answered`), it never reached the session
 * (`undelivered`), or the session took it up and then went away before its turn ended, so it may
 * not have finished (`unfinished`). Only `lastEnded` reports these; a request in flight is never
 * in one.
 *
 * @public
 */
export const ENDED_DELIVERIES = ["answered", "undelivered", "unfinished"] as const;
/** One of {@link ENDED_DELIVERIES}: how a spoken request ended. @public */
export type EndedDelivery = (typeof ENDED_DELIVERIES)[number];

/**
 * What a move to another session did with the previous session's last spoken request that Claude
 * had not started there: `withdrawn`, taken back before the session received it, so it never runs
 * there; or `handed-over`, already with the session (claimed by its plugin, or posted to its
 * inbox), so Claude there picks it up after its current work and only that session's terminal
 * shows the result.
 *
 * @public
 */
export const MOVED_REQUEST_STATUSES = ["withdrawn", "handed-over"] as const;
/** One of {@link MOVED_REQUEST_STATUSES}: what a move to another session did with the previous session's last unstarted request. @public */
export type MovedRequestStatus = (typeof MOVED_REQUEST_STATUSES)[number];

/**
 * The session the call last moved from, when the move left its last spoken request not yet started
 * there: the session's label, as surfaces name it, the request's id, and what the move did with it
 * ({@link MovedRequestStatus}). This is the one sign of that request on the new session; a request
 * Claude there had already started is not reported, since its session has it and shows it.
 *
 * @public
 */
export interface MovedFrom {
  readonly label: string;
  readonly request: string;
  readonly status: MovedRequestStatus;
}

/** The agent session the bridge is bound to, as surfaces show it. @public */
export interface BridgeSessionState {
  /** The bound adapter's platform id, `"claude-code"` today. */
  readonly agent: string;
  readonly label: string;
  readonly cwd: string | null;
  /** The platform's own session id, when it has told the bridge one. */
  readonly id: string | null;
  /** This bridge run's identity for the current binding, including a rebind to the same session. */
  readonly bindingGeneration: number;
  /** Whether the session is still there to talk to (its process runs and its inbox exists). */
  readonly reachable: boolean;
  /** Whether the adapter has heard from the session since binding, by whatever channel. */
  readonly activitySeen: boolean;
}

/** A spoken request and how far its delivery has got. @public */
export interface RequestInFlight {
  readonly id: string;
  readonly delivery: DeliveryState;
}

/**
 * The optional features this bridge has configured, so a surface offers only what can work.
 * Grouped so each later capability has one home. Holds no secret, so every role sees it.
 *
 * @public
 */
export interface BridgeFeatures {
  /** Whether remote links (a phone joining through the mailbox) are configured. */
  readonly remoteLinks: boolean;
  /**
   * Whether this bridge can place a call: the voice model's settings it lacks, by the `.env` name
   * a person would set, empty when it has them all. Presence only: never a value.
   */
  readonly voice: { readonly missing: readonly VoiceSetting[] };
}

/** The `.env` settings a call needs; a person fixes a missing one by its name. @public */
export const VOICE_SETTINGS = ["OPENAI_API_KEY", "OPENAI_PROJECT_ID"] as const;
/** One of {@link VOICE_SETTINGS}: the name of a `.env` setting a call needs. @public */
export type VoiceSetting = (typeof VOICE_SETTINGS)[number];

/** The idle portion of a call and its value at the published voice rates. @public */
export const callStandbySavingsSchema = z.strictObject({
  mode: z.enum(["measured", "estimated"]),
  milliseconds: z.number().nonnegative(),
  usd: z.number().nonnegative(),
});
/** The idle portion of a call and its value at the published voice rates ({@link callStandbySavingsSchema}). @public */
export type CallStandbySavings = z.infer<typeof callStandbySavingsSchema>;

/** What the call's audio page needs to show about standby and waiting notes. @public */
export const callStandbySchema = z.strictObject({
  enabled: z.boolean(),
  paused: z.boolean(),
  /** Number of cued notes still waiting for wake or for a delivery disposition after wake. */
  waitingNotes: z.number().int().nonnegative(),
  /** Number of cued notes the bridge could not confirm from the call transcript. */
  undeliveredNotes: z.number().int().positive().exactOptional(),
  savings: callStandbySavingsSchema.nullable(),
});
/** What the call's audio page shows about standby and waiting notes. @public */
export type CallStandby = z.infer<typeof callStandbySchema>;

/**
 * How far a move of the laptop's call to a phone has got, while it is under way: `pending` from the
 * moment the phone's offer reserves the call until the phone owns it. The laptop carries the call
 * throughout, and keeps it if the phone's set-up fails. @public
 */
export const PHONE_HANDOVER_STATES = ["pending"] as const;
/** One of {@link PHONE_HANDOVER_STATES}: a phone taking the laptop's call over. @public */
export type PhoneHandover = (typeof PHONE_HANDOVER_STATES)[number];

/** The full state of a bridge, as every surface receives it. @public */
export interface BridgeState {
  /** TCP listener state, visible only to terminal control and launcher surfaces. */
  readonly tcp?: "listening" | "port-in-use";
  readonly call: {
    readonly phase: CallPhase;
    readonly media: CallMedia | null;
    /** A call placed from the bound session that no page has started yet; null when none. */
    readonly placement: CallPlacement | null;
    /** Last unexpected end, until the next call, placement, hang-up or bind. Absent on older bridges. */
    readonly dropped?: CallDropReason;
    /** Speech-wake state and cost information, sent only to pages that support it. */
    readonly standby?: CallStandby;
    /**
     * Which reply token the call holds, by number: how many tokens this bridge run has minted,
     * never the token itself. It changes exactly when the token does (a new or replacing call, a
     * bind to another session), so the bound session's plugin knows to fetch and hand over the new
     * one even when the call never stops being live. Sent only to a client that asks for it, since
     * older clients validate a strict state; absent from older bridges.
     */
    readonly tokenGeneration?: number;
    /** Wall-clock deadline for the phone to return with its continuation proof. */
    readonly rejoinUntil?: number;
    /** The phone's last confirmed signed routes shorten its configured window. */
    readonly rejoinLimited?: boolean;
    /**
     * Set while a phone is taking the laptop's call over ({@link PhoneHandover}); absent otherwise
     * and from older bridges. Sent only to a client that asks for it, since older clients validate
     * a strict state.
     */
    readonly phoneHandover?: PhoneHandover;
  };
  /** Whether the call's microphone is muted; false whenever no call is up. */
  readonly muted: boolean;
  /** The bound agent session; null when the bridge is unbound. */
  readonly session: BridgeSessionState | null;
  readonly agent: {
    /** Every spoken request not yet in a terminal state, oldest first (they queue). */
    readonly requests: readonly RequestInFlight[];
    /**
     * The most recent request that ended while the bridge was bound to this session, so a surface
     * can say "not received" after the fact; null for a newly bound session. A request of an
     * earlier binding is never reported here, however it ended.
     */
    readonly lastEnded: { readonly id: string; readonly delivery: EndedDelivery } | null;
    /**
     * Set by a move from another session that left its last request not yet started there (see
     * {@link MovedFrom}), and cleared once a request is made here, the next call here ends, or the
     * bridge is bound again; null otherwise. Absent from older bridges.
     */
    readonly movedFrom?: MovedFrom | null;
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

/** Runtime schema of a {@link BridgeState}; strict at every level. @public */
export const bridgeStateSchema = z.strictObject({
  tcp: z.enum(["listening", "port-in-use"]).exactOptional(),
  call: z.strictObject({
    phase: z.enum(["idle", "connecting", "live", "awaiting-rejoin", "ending"]),
    media: z.enum(["laptop", "phone"]).nullable(),
    placement: z.strictObject({
      id: z.string(),
      status: z.enum(["waiting", "lapsed"]),
      expiresAt: z.number().int().positive().exactOptional(),
      startOnArrival: z.boolean().exactOptional(),
      sessionId: z.string().exactOptional(),
      sessionLabel: z.string().exactOptional(),
    }).nullable(),
    dropped: z.enum(["connection-lost", "expired", "unknown"]).exactOptional(),
    standby: callStandbySchema.exactOptional(),
    tokenGeneration: z.number().int().min(0).exactOptional(),
    rejoinUntil: z.number().int().positive().exactOptional(),
    rejoinLimited: z.boolean().exactOptional(),
    phoneHandover: z.enum(PHONE_HANDOVER_STATES).exactOptional(),
  }),
  muted: z.boolean(),
  session: z
    .strictObject({
      agent: z.string(),
      label: z.string(),
      cwd: z.string().nullable(),
      id: z.string().nullable(),
      bindingGeneration: z.number().int().min(0),
      reachable: z.boolean(),
      activitySeen: z.boolean(),
    })
    .nullable(),
  agent: z.strictObject({
    requests: z.array(z.strictObject({ id: z.string(), delivery: deliveryStateSchema })).readonly(),
    lastEnded: z.strictObject({ id: z.string(), delivery: z.enum(ENDED_DELIVERIES) }).nullable(),
    movedFrom: z
      .strictObject({ label: z.string(), request: z.string(), status: z.enum(MOVED_REQUEST_STATUSES) })
      .nullable()
      .exactOptional(),
  }),
  permission: z.strictObject({ id: z.string(), toolName: z.string(), description: z.string() }).nullable(),
  remoteLink: z.strictObject({ id: z.string(), expiresAt: z.string() }).nullable().exactOptional(),
  features: z.strictObject({
    remoteLinks: z.boolean(),
    voice: z.strictObject({ missing: z.array(z.enum(VOICE_SETTINGS)).readonly() }),
  }),
});
