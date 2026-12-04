/**
 * Decides how long to follow Claude Code delivery, using plugin ownership for reported sessions
 * and turn activity for listing-bound sessions. The router owns the clock and request ledger.
 */
import type { DeliveryPolicy } from "../bridge/agent-adapter.js";

export const DEFAULT_DELIVERY_CONFIRM_MS = 10_000;
/** One long tool call can take ten minutes without reporting activity. */
export const DEFAULT_BUSY_SILENCE_MS = 600_000;
/** An unsubmitted claim can get a fresh attempt; a host-owned prompt cannot be cancelled. */
export const CLAIMED_REQUEST_START_BOUND_MS = DEFAULT_BUSY_SILENCE_MS;

export function claudeDeliveryPolicy(transport: {
  readonly claimRequired: () => boolean;
  readonly withdraw: (id: string) => boolean;
  readonly pending: () => Iterable<string>;
  readonly retire: (id: string) => boolean;
}): DeliveryPolicy {
  return {
    canReceiveNow: () => true,
    confirmWindowMs: (request, elapsed) => {
      const interval = request.windowMs ?? DEFAULT_DELIVERY_CONFIRM_MS;
      return transport.claimRequired() ? Math.max(0, Math.min(interval, CLAIMED_REQUEST_START_BOUND_MS - elapsed)) : interval;
    },
    onConfirmLapsed: (id, facts) => {
      if (transport.claimRequired()) {
        if (transport.withdraw(id)) return {
          kind: "undelivered", reason: "idle", withdraw: false,
          why: `not confirmed ${facts.sinceHandover}; withdrawn before submission`,
        };
        const remaining = CLAIMED_REQUEST_START_BOUND_MS - facts.attemptElapsedMs;
        if (remaining <= 0) return {
          kind: "stopped-following", reason: "start-timeout",
          why: "claimed prompt has not started within the delivery bound; no longer following it",
        };
        return {
          kind: "extend", windowMs: Math.min(facts.windowMs, remaining),
          expiresAtMs: facts.attemptStartedAtMs + CLAIMED_REQUEST_START_BOUND_MS,
          why: "claimed prompt still awaits take-up; extending within its delivery bound",
        };
      }
      const silence = facts.busySilenceMs;
      if (silence !== null && silence < (facts.busyLimitMs ?? DEFAULT_BUSY_SILENCE_MS)) return {
        kind: "extend", windowMs: facts.windowMs,
        why: `not confirmed ${facts.sinceHandover}, but the session is mid-turn; waiting another ${String(facts.windowMs)} ms`,
      };
      return {
        kind: "undelivered", reason: "idle", withdraw: true,
        why: `not confirmed ${facts.sinceHandover} and the session is idle`,
        ...(silence === null ? {} : { presumedIdleMs: silence }),
      };
    },
    onInterrupted: (id) => {
      if (!transport.claimRequired()) return { withdraw: true };
      return transport.withdraw(id) ? { withdraw: false } : null;
    },
    onRebind: (id, delivered) => transport.withdraw(id) ? "withdrawn" : delivered ? "handed-over" : "not-handed-over",
    settle: (reason) => ({
      reason: reason === "bridge-stopping" ? reason : "re-bound",
      followWhy: "host-owned prompt can no longer be followed",
      withdrawWhy: "withdrawn before submission",
      deliveries: Array.from(transport.pending(), (id) => {
        const withdrawn = transport.retire(id);
        return {
          id, receipt: withdrawn ? "none" : "confirmed",
          why: withdrawn ? "withdrawn before submission" : "host-owned prompt can no longer be followed",
        };
      }),
    }),
  };
}

/** A delivery window can still elapse after a binding has been cleared. */
export const unboundDelivery = claudeDeliveryPolicy({
  claimRequired: () => false,
  withdraw: () => false,
  pending: () => [],
  retire: () => false,
});
