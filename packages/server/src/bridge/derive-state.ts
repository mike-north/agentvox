/**
 * Builds the surface contract's {@link BridgeState} from the bridge's own records: the bound
 * session, the call, the mute, the router's requests and permission, and the mailbox's pending
 * link. A pure function, so the mapping rules are tested on their own and `server.ts` only
 * gathers its inputs.
 *
 * Rules it owns:
 *  - `muted` is reported only while a call is up (connecting or live): a mute pressed before the
 *    session opened counts, a mute left over from a finished call does not;
 *  - `call.placement` and `features.voice` carry ids, a status and setting names, never a value;
 *  - `call.phoneHandover` is reported only while the laptop still holds the call being moved, live
 *    or closing for the move;
 *  - `remoteLink` carries the pending link's id and expiry and nothing else, whatever the caller's
 *    record holds, since the link's fragment is its key. Hiding it from roles that may not see it
 *    is the transports' job.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Domain state")
 */
import type {
  BridgeState,
  CallDropReason,
  CallMedia,
  CallPhase,
  CallStandby,
  CallPlacement,
  DeliveryState,
  EndedDelivery,
  MovedFrom,
  PhoneHandover,
  VoiceSetting,
} from "@agtvox/contracts";

/** Everything the bridge state is derived from, as `server.ts` records it. */
export interface BridgeStateInput {
  /** Whether the companion page's TCP listener is available for this bridge. */
  readonly tcp: "listening" | "port-in-use";
  /** The bound adapter's platform id (`"claude-code"`). */
  readonly agent: string;
  readonly bound: { readonly label: string; readonly cwd: string | null; readonly sessionId: string | null; readonly bindingGeneration: number } | null;
  readonly sessionReachable: boolean;
  /** Whether the adapter has heard from the bound session since binding. */
  readonly activitySeen: boolean;
  readonly callPhase: CallPhase;
  readonly callMedia: CallMedia | null;
  /** A move of the laptop's call to a phone that has started and not finished; null otherwise. */
  readonly phoneHandover: PhoneHandover | null;
  /** Effective deadline of the dropped phone call and whether its routes shorten the window. */
  readonly rejoin?: { readonly until: number; readonly limited: boolean };
  /** A call placed from the bound session that no page has started; null when none. */
  readonly placement: CallPlacement | null;
  /** Last unexpected call end, retained until an explicit call action. */
  readonly dropped?: CallDropReason;
  /** Standby preference and any current or completed standby accounting. */
  readonly standby?: CallStandby;
  /** How many reply tokens this run has minted: the live call's token's public number. */
  readonly tokenGeneration: number;
  /** The bridge's record of the call's mute, which may outlive the call. */
  readonly muted: boolean;
  readonly requests: readonly { readonly id: string; readonly delivery: DeliveryState }[];
  readonly lastEndedRequest: { readonly id: string; readonly delivery: EndedDelivery } | null;
  /** The session the call moved from, when the move left its last request not received. */
  readonly movedFrom: MovedFrom | null;
  readonly pendingPermission: { readonly requestId: string; readonly toolName: string; readonly description: string } | null;
  readonly pendingLink: { readonly id: string; readonly expiresAt: string } | null;
  /** Whether remote links are configured (the bridge has a mailbox). */
  readonly remoteLinksConfigured: boolean;
  /** The `.env` settings a call needs that the bridge lacks, by name. */
  readonly voiceMissing: readonly VoiceSetting[];
}

/** The bridge state every surface renders from, derived from `input`. */
export function deriveBridgeState(input: BridgeStateInput): BridgeState {
  const { bound, pendingPermission, pendingLink } = input;
  const callUp = input.callPhase === "connecting" || input.callPhase === "live" || input.callPhase === "awaiting-rejoin";
  const laptopHoldsCall = input.callMedia === "laptop" && (input.callPhase === "live" || input.callPhase === "ending");
  return {
    tcp: input.tcp,
    call: {
      ...(input.dropped === undefined ? {} : { dropped: input.dropped }),
      ...(input.standby === undefined ? {} : { standby: input.standby }),
      tokenGeneration: input.tokenGeneration,
      phase: input.callPhase,
      media: input.callMedia,
      ...(input.rejoin === undefined ? {} : {
        rejoinUntil: input.rejoin.until,
        ...(input.rejoin.limited ? { rejoinLimited: true as const } : {}),
      }),
      placement: input.placement,
      ...(laptopHoldsCall && input.phoneHandover !== null ? { phoneHandover: input.phoneHandover } : {}),
    },
    muted: callUp && input.muted,
    session:
      bound === null
        ? null
        : {
            agent: input.agent,
            label: bound.label,
            cwd: bound.cwd,
            id: bound.sessionId,
            bindingGeneration: bound.bindingGeneration,
            reachable: input.sessionReachable,
            activitySeen: input.activitySeen,
          },
    agent: {
      requests: input.requests.map(({ id, delivery }) => ({ id, delivery })),
      lastEnded:
        input.lastEndedRequest === null
          ? null
          : { id: input.lastEndedRequest.id, delivery: input.lastEndedRequest.delivery },
      movedFrom:
        input.movedFrom === null
          ? null
          : { label: input.movedFrom.label, request: input.movedFrom.request, status: input.movedFrom.status },
    },
    permission:
      pendingPermission === null
        ? null
        : { id: pendingPermission.requestId, toolName: pendingPermission.toolName, description: pendingPermission.description },
    remoteLink: pendingLink === null ? null : { id: pendingLink.id, expiresAt: pendingLink.expiresAt },
    features: { remoteLinks: input.remoteLinksConfigured, voice: { missing: [...input.voiceMissing] } },
  };
}
