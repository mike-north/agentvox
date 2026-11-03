/**
 * Builds the surface contract's {@link BridgeState} from the bridge's own records: the bound
 * session, the call, the mute, the router's requests and permission, and the mailbox's pending
 * link. A pure function, so the mapping rules are tested on their own and `server.ts` only
 * gathers its inputs.
 *
 * Rules it owns:
 *  - `muted` is reported only while a call is up (connecting or live): a mute pressed before the
 *    session opened counts, a mute left over from a finished call does not;
 *  - `remoteLink` carries the pending link's id and expiry and nothing else, whatever the caller's
 *    record holds, since the link's fragment is its key. Hiding it from roles that may not see it
 *    is the transports' job.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Domain state")
 */
import type { BridgeState, CallMedia, CallPhase, DeliveryState, EndedDelivery } from "@agtvox/contracts";

/** Everything the bridge state is derived from, as `server.ts` records it. */
export interface BridgeStateInput {
  /** The bound adapter's platform id (`"claude-code"`). */
  readonly agent: string;
  readonly bound: { readonly label: string; readonly cwd: string | null; readonly sessionId: string | null } | null;
  readonly sessionReachable: boolean;
  /** Whether the adapter has heard from the bound session since binding. */
  readonly activitySeen: boolean;
  readonly callPhase: CallPhase;
  readonly callMedia: CallMedia | null;
  /** The bridge's record of the call's mute, which may outlive the call. */
  readonly muted: boolean;
  readonly requests: readonly { readonly id: string; readonly delivery: DeliveryState }[];
  readonly lastEndedRequest: { readonly id: string; readonly delivery: EndedDelivery } | null;
  readonly pendingPermission: { readonly requestId: string; readonly toolName: string; readonly description: string } | null;
  readonly pendingLink: { readonly id: string; readonly expiresAt: string } | null;
  /** Whether remote links are configured (the bridge has a mailbox). */
  readonly remoteLinksConfigured: boolean;
}

/** The bridge state every surface renders from, derived from `input`. */
export function deriveBridgeState(input: BridgeStateInput): BridgeState {
  const { bound, pendingPermission, pendingLink } = input;
  const callUp = input.callPhase === "connecting" || input.callPhase === "live";
  return {
    call: { phase: input.callPhase, media: input.callMedia },
    muted: callUp && input.muted,
    session:
      bound === null
        ? null
        : {
            agent: input.agent,
            label: bound.label,
            cwd: bound.cwd,
            id: bound.sessionId,
            reachable: input.sessionReachable,
            activitySeen: input.activitySeen,
          },
    agent: {
      requests: input.requests.map(({ id, delivery }) => ({ id, delivery })),
      lastEnded:
        input.lastEndedRequest === null
          ? null
          : { id: input.lastEndedRequest.id, delivery: input.lastEndedRequest.delivery },
    },
    permission:
      pendingPermission === null
        ? null
        : { id: pendingPermission.requestId, toolName: pendingPermission.toolName, description: pendingPermission.description },
    remoteLink: pendingLink === null ? null : { id: pendingLink.id, expiresAt: pendingLink.expiresAt },
    features: { remoteLinks: input.remoteLinksConfigured },
  };
}
