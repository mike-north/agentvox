/**
 * Read-side adapter from the bridge's legacy {@link ServerStatus} to the {@link BridgeState} the
 * page renders from. The page draws itself and makes its session decisions from domain state
 * only; this adapter lets the phone do so while its input is still the old status (the sealed
 * status in the mailbox).
 *
 * It is a translation, not a source of truth: what the status cannot say, the state reports
 * conservatively. The status names at most one spoken request and no delivery progress, so that
 * request reads as `delivered`; nothing renders delivery from it. A pending remote link is carried
 * by its id and expiry, all the status holds of it.
 *
 * Temporary by design: the phone stops needing it once it moves onto the shared envelopes through
 * the mailbox.
 *
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Task 16, step 5)
 */
import type { BridgeState, CallMedia, ServerStatus } from "@agtvox/contracts";

/**
 * The bridge state that `status` describes. `media` says which device carries the call when one
 * is up (the status does not record it); an idle call has no media.
 */
export function bridgeStateFromStatus(status: ServerStatus, media: CallMedia): BridgeState {
  const bound = status.boundSession;
  const pending = status.mailbox?.pending ?? null;
  const permission = status.pendingPermission;
  return {
    call: status.voiceConnected ? { phase: "live", media } : { phase: "idle", media: null },
    muted: status.voiceMuted,
    session:
      bound === null
        ? null
        : {
            agent: "claude-code",
            label: bound.label,
            cwd: bound.cwd,
            id: bound.sessionId,
            reachable: status.sessionReachable,
            activitySeen: status.hooksSeen,
          },
    agent: {
      requests: status.activeDelegationId === null ? [] : [{ id: status.activeDelegationId, delivery: "delivered" }],
      lastEnded: null,
    },
    permission:
      permission === null
        ? null
        : { id: permission.requestId, toolName: permission.toolName, description: permission.description },
    remoteLink: pending === null ? null : { id: pending.id, expiresAt: pending.expiresAt },
    features: { remoteLinks: status.mailbox !== null },
  };
}
