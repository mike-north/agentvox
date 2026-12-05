/**
 * The bridge's live port to the agent it serves: what the bridge asks of an agent session and how
 * it hears back, for any agent platform. One `AgentAdapter` represents one bound session.
 *
 * Defines that seam and the shared registry for adapter events. The data that crosses it (`AgentEvent`,
 * `AgentDescription`, `DelegatedRequest`, `PermissionDecision`) is in `@agtvox/contracts`, and
 * delivery policy and session wording, along with mechanisms such as hook names and inbox paths, belong to the
 * adapter that implements it. This is a port, not a contract: it has methods and a subscription,
 * so it lives with the bridge that uses it and never in `contracts`, which holds only data.
 *
 * Invariants an implementation upholds:
 *  - It emits only events about its own bound session, dropping host-global traffic first.
 *  - `events` listeners are called in the order the agent reported, and a throwing listener never
 *    stops the others or the adapter.
 *  - No method blocks the agent: a path that is down fails fast, as hooks and `vox say` do.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("The agent contract")
 */
import type { EntrySource } from "../observability/events.js";
import type { AgentDescription, AgentEvent, DelegatedRequest, ExchangeLine, PermissionDecision } from "@agtvox/contracts";

/** Where an adapter's events are heard. */
export interface AgentEventSource {
  /** Calls `listener` for every later event; the returned function stops it. */
  subscribe(listener: (event: AgentEvent) => void): () => void;
}

/** Confirmation facts supplied by the owner of the ledger and clock. */
export interface ConfirmationFacts {
  /** Time elapsed in this delivery attempt, including time spent checking withdrawal. */
  readonly attemptElapsedMs: number;
  readonly windowMs: number;
  /** Handover age when the disposition is reported. */
  readonly sinceHandover: string;
  /** Elapsed time since the last activity while the session is counted busy, or null while idle. An open turn is not required. */
  readonly busySilenceMs: number | null;
  readonly busyLimitMs?: number;
}

/** The ordinary interval for reporting whether a handover was taken up. */
export const DEFAULT_DELIVERY_CONFIRM_MS = 10_000;

export type ConfirmationDisposition =
  | { readonly kind: "leave-queued" }
  | {
      readonly kind: "extend";
      readonly windowMs: number;
      /** Recompute the timer from the current policy and attempt after reporting the extension. */
      readonly refreshWindow?: true;
      readonly why: string;
    }
  | { readonly kind: "undelivered"; readonly reason: "idle"; readonly why: string; readonly withdraw: boolean; readonly presumedIdleMs?: number }
  | { readonly kind: "stopped-following"; readonly reason: "start-timeout"; readonly why: string };

export type SettlementReason = "session-ended" | "bridge-stopping";
export interface SettlementNotice {
  readonly kind: "dropped" | "uncertain" | "handed-off";
  readonly text: string;
}
export interface DroppedCapture {
  readonly id: string;
  readonly call: symbol;
  readonly notice: SettlementNotice;
  readonly why: string;
}

export interface SettledDelivery {
  readonly call?: symbol;
  readonly notice?: SettlementNotice;
  /** An offer with uncertain receipt is followed only if the post completed. */
  readonly receipt: "none" | "uncertain" | "confirmed";
  readonly followWhy?: string;
}

export interface DeliverySettlement {
  readonly reason: "re-bound" | "shell-session-ended" | "bridge-stopping";
  readonly captures: Iterable<DroppedCapture>;
  /** Read receipt when retiring this entry, after callbacks for earlier work have run. */
  delivery(id: string, rememberedWords: string): SettledDelivery | undefined;
  readonly followWhy: string;
  readonly withdrawWhy: string;
}

/** Owns delivery evidence and decisions. The router applies dispositions to its ledger. */
export interface DeliveryPolicy {
  /** Whether the session can accept a request without first waiting for another action. */
  canReceiveNow(): boolean;
  /** A missing attempt means the request retired during a callback before the window was armed. */
  confirmWindowMs(request: { readonly id: string; readonly windowMs?: number }, attemptElapsedMs: number | null): number;
  onConfirmLapsed(requestId: string, facts: ConfirmationFacts): ConfirmationDisposition;
  /** Records which pending offers can be withdrawn after an interrupt. */
  onInterrupted(requestId: string): { readonly withdraw: boolean } | null;
  /** Classifies an unstarted request as its binding ends, withdrawing it when possible. */
  onRebind(requestId: string, delivered: boolean): "withdrawn" | "not-handed-over" | "handed-over";
  /** Retires adapter claims and reports outstanding delivery evidence for teardown. */
  settle(reason: SettlementReason): DeliverySettlement;
}

export interface HandoverNote {
  readonly text: string;
  readonly queued: boolean;
}

export interface HandoverFacts {
  readonly id: string;
  readonly first: boolean;
  readonly received: boolean;
  readonly behind: boolean;
  readonly readyAtPost: boolean;
}

/** Wording reported to the voice model about one agent's session and work. */
export interface AgentPhrasebook {
  readonly instructions: (user: { readonly name: string; readonly possessive: string }) => {
    readonly terminalAgent: string;
    readonly stopRule: string;
    readonly permissionRule: string;
    readonly approvalDelegation: string;
    readonly approvalExclusion: string;
    readonly handoverStatus: string;
    readonly deliveryStatus: string;
    readonly queuedStatus: string;
    /** What reaches the agent when the voice model answers without handing anything over. */
    readonly settledContext: string;
    readonly queuedProgress: string;
    readonly handoverAck: string;
    readonly queuedAck: string;
    readonly workspace: string;
    readonly detail: string;
    readonly summary: string;
  };
  readonly name: string;
  readonly sessionName: string;
  readonly answerLocation: string;
  readonly terminology: {
    readonly name: string;
    readonly sessionName: string;
    readonly workspace: string;
    readonly plugin: string;
  };
  readonly offered: string | null;
  readonly started: string;
  readonly entrySource: EntrySource;
  readonly emptyTurn: string | null;
  readonly entered: (turn: number) => string;
  readonly entryLabel: (source: EntrySource) => string;
  readonly entryLog: (source: EntrySource, elapsedMs: number) => string;
  readonly finishedLog: (said: boolean) => string;
  readonly finished: (said: boolean, user: string, excerpt: string | null) => string;
  readonly handover: (facts: HandoverFacts) => HandoverNote;
  readonly repeated: (requests: readonly HandoverFacts[], behind: boolean) => string;
  readonly idleTimeout: (user: string) => string;
}

/** A listener registry that calls each listener in turn and contains a throwing one. */
export class Listeners<T> {
  readonly #listeners = new Set<(event: T) => void>();

  subscribe(listener: (event: T) => void): () => void {
    // Wrapped so subscribing the same function twice yields two independent subscriptions.
    const entry = (event: T): void => {
      listener(event);
    };
    this.#listeners.add(entry);
    return () => {
      this.#listeners.delete(entry);
    };
  }

  emit(event: T): void {
    for (const listener of [...this.#listeners]) {
      try {
        listener(event);
      } catch {
        // A listener owns its own error reporting; the others and the adapter carry on.
      }
    }
  }

  clear(): void {
    this.#listeners.clear();
  }
}

/** The bridge's live handle on one bound agent session. */
export interface AgentAdapter {
  readonly deliveryPolicy: DeliveryPolicy;
  readonly phrases: AgentPhrasebook;
  /** Sequenced context storage, when the adapter offers durable row receipts. */
  readonly context: ((sequence: number, exchange: readonly ExchangeLine[]) => Promise<boolean>) | null;
  /**
   * Offers the user's words and the voice model lines that give them context. Resolution reports
   * acceptance by a delivery path. Agent events report evidence of receipt or take-up.
   * The originating call identity follows the request for reply routing.
   */
  post(request: DelegatedRequest, originatingCall?: symbol): Promise<void>;
  /**
   * Sends an unattributed plain user message, such as the queued stop request used when the agent
   * cannot be interrupted directly. It never carries a spoken-request envelope, so no request id
   * is tied to it.
   */
  postMessage(text: string): Promise<void>;
  /**
   * Takes a request back before the agent could start it, so an offer whose confirmation window
   * has expired cannot be claimed late. True only when the adapter still held `requestId` and
   * withdrew it; false when it was never held, was already taken, or was already withdrawn.
   */
  withdraw(requestId: string): boolean;
  /**
   * Ends delivery bookkeeping after a terminal outcome. Prevents a later returned claim from
   * being offered again; cannot cancel a prompt the host already owns. Late starts still emit.
   */
  stopFollowing(requestId: string): void;
  /** Stops the agent's running turn. True when an interrupt was sent. */
  interrupt(): Promise<boolean>;
  /** What the agent reports happening in its session. */
  readonly events: AgentEventSource;
  /**
   * Gives the agent's held permission request `id` its verdict. False when no such hold exists,
   * because it was already withdrawn, already answered or never known.
   */
  answerPermission(id: string, decision: PermissionDecision): boolean;
  /** The agent's current description. Changes are announced as `agent.changed` events. */
  describe(): AgentDescription;
  /** Releases the adapter's resources. The adapter emits nothing afterwards. */
  close(): void;
}
