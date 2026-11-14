import type { SpokenRequest } from "@agtvox/contracts";
/**
 * The pull path for spoken requests: the bridge holds each request for the bound Claude Code
 * session until that session's own plugin (the vox hooks module) claims it and submits it as a
 * user turn from inside the session.
 *
 * Why a pull: the inbox socket (`inbox.ts`) is a side channel the session only drains into a
 * running turn. A session hosted by the desktop app that is idle drops an inbox message unseen,
 * so a request posted there is lost without a trace. A prompt the session's plugin submits itself
 * goes through the engine's own prompt path and starts a turn whether the session was idle or
 * busy, in any host.
 *
 * This module owns no HTTP and no router state. It answers two questions for the Claude Code
 * adapter (`adapter.ts`), which owns one per bound session: whether the bound session's plugin is
 * attached (polling for requests recently enough that a request offered here will be picked up),
 * and what the next request for a claiming session is. A claim takes the request off the bridge;
 * whether it then entered the session is the plugin's to report, and the delegation router's to
 * wait for.
 *
 * Invariant: a request is handed out at most once, and never after it was withdrawn.
 */

/**
 * How recently a session must have polled to count as attached. The plugin polls every second
 * while the bridge is bound to its session; several missed polls mean the plugin may be gone.
 * Listing-bound sessions may then use their inbox; self-reported sessions still require a claim.
 */
export const DEFAULT_ATTACH_WINDOW_MS = 4_000;

/** Options for {@link RequestHandoff}; the clock is injectable for deterministic tests. */
export interface RequestHandoffOptions {
  readonly attachWindowMs?: number;
  readonly now?: () => number;
}

export class RequestHandoff {
  readonly #attachWindowMs: number;
  readonly #now: () => number;
  /** Requests offered and not yet claimed or withdrawn, oldest first. */
  #pending: SpokenRequest[] = [];
  /** Wall-clock time of the latest claim poll, per session id. */
  readonly #lastPollAt = new Map<string, number>();

  constructor(options: RequestHandoffOptions = {}) {
    this.#attachWindowMs = options.attachWindowMs ?? DEFAULT_ATTACH_WINDOW_MS;
    this.#now = options.now ?? (() => Date.now());
  }

  /** Whether `sessionId`'s plugin polled within the attach window, so an offered request will be picked up. */
  isAttached(sessionId: string): boolean {
    const at = this.#lastPollAt.get(sessionId);
    return at !== undefined && this.#now() - at <= this.#attachWindowMs;
  }

  /**
   * Holds `request` for the next claim. A request offered again under the same id (a retry)
   * replaces the earlier copy rather than queueing a duplicate.
   */
  offer(request: SpokenRequest): void {
    this.#pending = this.#pending.filter((r) => r.id !== request.id);
    this.#pending.push(request);
  }

  /**
   * Records a claim poll from `sessionId` and hands it the oldest pending request, if any. The
   * request is no longer pending afterwards: the claimer owns it.
   */
  claim(sessionId: string): SpokenRequest | null {
    this.#lastPollAt.set(sessionId, this.#now());
    return this.#pending.shift() ?? null;
  }

  /** Takes a still-pending request back; true when one was pending under that id. */
  withdraw(requestId: string): boolean {
    const before = this.#pending.length;
    this.#pending = this.#pending.filter((r) => r.id !== requestId);
    return this.#pending.length < before;
  }

  /** Drops every pending request and all attachment knowledge (the bridge re-bound). */
  clear(): void {
    this.#pending = [];
    this.#lastPollAt.clear();
  }

  /** How many requests wait to be claimed. */
  get pendingCount(): number {
    return this.#pending.length;
  }
}
