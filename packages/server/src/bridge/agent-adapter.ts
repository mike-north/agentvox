/**
 * The bridge's live port to the agent it serves: what the bridge asks of an agent session and how
 * it hears back, for any agent platform. One `AgentAdapter` represents one bound session.
 *
 * Defines that seam and the shared registry for adapter events. The data that crosses it (`AgentEvent`,
 * `AgentDescription`, `DelegatedRequest`, `PermissionDecision`) is in `@agtvox/contracts`, and
 * everything platform-specific (hook names, inbox paths, tokens, envelope wording) belongs to the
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
import type { AgentDescription, AgentEvent, DelegatedRequest, ExchangeLine, PermissionDecision } from "@agtvox/contracts";

/** Where an adapter's events are heard. */
export interface AgentEventSource {
  /** Calls `listener` for every later event; the returned function stops it. */
  subscribe(listener: (event: AgentEvent) => void): () => void;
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
  /** A queued request remains deliverable while waiting for a listener. */
  readonly deliveryWaitsForListener?: boolean;
  /** Whether a shell listener is ready to receive a request now. */
  readonly readyForRequest?: boolean;
  /** Whether a request still held by the adapter expires at its delivery deadline. */
  readonly deliveryRequiresTimelyClaim?: boolean;
  /** Stores a sequenced context row, returning true only on an unchanged stored-row receipt. */
  postContext?(sequence: number, exchange: readonly ExchangeLine[]): Promise<boolean>;
  /**
   * Offers a spoken request to the session: the user's words with the voice model's lines that
   * give them context, which the adapter words for its agent so the two speakers stay distinct.
   * A shell request carries its originating call identity for reply routing.
   * Resolves when one of the adapter's paths accepted it, not when the agent's turn on it began:
   * `turn.started` and `request.taken-up` report that.
   */
  post(request: DelegatedRequest, call?: symbol): Promise<void>;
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
  stopFollowing?(requestId: string): void;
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
