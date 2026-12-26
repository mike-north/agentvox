/**
 * Holds speech a shell session owes one call while that call's voice transport refuses it: replies
 * the agent sent, and (through the bridge's retry hook) the notice that the session ended. Each
 * held reply is owed to the call its request came from. It is spoken to that call at most once,
 * as soon as the call can take it, and never to another caller. A refusal that lasts a whole
 * delivery lease settles its request, so one stalled reply cannot stall the queue; the reply
 * stays owed.
 *
 * Not responsible for which call is live, what a reply is framed as, or what the session-end
 * notice says: the bridge supplies those through its dependencies.
 *
 * @see ../../../../docs/superpowers/specs/2026-12-02-shell-agent-sessions.md
 */
import { SAY_HELD_FOR_CALL_OUTCOME, SAY_SENT_OUTCOME } from "@agtvox/contracts";
import { SHELL_DELIVERY_LEASE_MS } from "./adapter.js";

/** What one attempt to speak an owed reply came to. `gone`: its call can never take it now. */
export type OwedAttempt = "spoken" | "refused" | "gone";

/** How often owed speech is retried while any is waiting; a refused append costs nothing. */
export const OWED_SPEECH_RETRY_MS = 250;

/**
 * How long a graceful stop waits for a call whose transport refuses appends to take the speech it
 * is owed (held shell replies and the closing notice) before hanging up without it. This wait is
 * spent from the closing notice's cap (`NOTICE_WAIT_CAP_MS` in `disposition.ts`), not added to it.
 */
export const SHELL_STOP_WRITABLE_WAIT_MS = 12_000;

export interface OwedSpeechDeps {
  /** Tries to speak `text`, the reply to `requestId`, to `call`. */
  readonly speak: (call: symbol, requestId: string, text: string) => OwedAttempt;
  /**
   * Completes the reply's request on the bridge's side: `held-for-call` when the call refused it
   * for a whole lease, `sent` when the bridge spoke it before then.
   */
  readonly settle: (requestId: string, outcome: typeof SAY_SENT_OUTCOME | typeof SAY_HELD_FOR_CALL_OUTCOME) => void;
  /** The bridge spoke a held reply itself. */
  readonly spoken: (requestId: string) => void;
  /** Retries other speech owed to the live call; true while some is still waiting. */
  readonly retryNotices: () => boolean;
}

interface OwedReply {
  readonly call: symbol;
  readonly requestId: string;
  text: string;
  settled: boolean;
  settleTimer: ReturnType<typeof setTimeout> | undefined;
}

export class OwedSpeech {
  readonly #owed = new Map<string, OwedReply>();
  #retryTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly deps: OwedSpeechDeps) {}

  /**
   * Holds the reply to `requestId` for `call` after the call refused it. A later refusal of the
   * same request keeps the newest text, which is the agent's saved reply, and the first deadline.
   */
  hold(call: symbol, requestId: string, text: string): void {
    const existing = this.#owed.get(requestId);
    if (existing?.call === call) {
      existing.text = text;
    } else {
      if (existing !== undefined) clearTimeout(existing.settleTimer);
      const reply: OwedReply = { call, requestId, text, settled: false, settleTimer: undefined };
      reply.settleTimer = setTimeout(() => { this.#settle(reply); }, SHELL_DELIVERY_LEASE_MS);
      reply.settleTimer.unref();
      this.#owed.set(requestId, reply);
    }
    this.retrySoon();
  }

  /** The agent's own retry delivered the reply, or ended its request otherwise: nothing is owed. */
  release(requestId: string): void {
    const reply = this.#owed.get(requestId);
    if (reply === undefined) return;
    clearTimeout(reply.settleTimer);
    this.#owed.delete(requestId);
  }

  /** Whether a reply to `requestId` is held. */
  holds(requestId: string | undefined): boolean {
    return requestId !== undefined && this.#owed.has(requestId);
  }

  /** Whether any reply is still owed to `call`. */
  owes(call: symbol | undefined): boolean {
    return this.countOwed(call) > 0;
  }

  /** How many replies are still owed to `call`. */
  countOwed(call: symbol | undefined): number {
    return call === undefined ? 0 : [...this.#owed.values()].filter((reply) => reply.call === call).length;
  }

  /**
   * Settles at once every reply still owed to `call` whose request has yet to settle, because its
   * session is being retired: the replies stay owed, and their requests are not reported as lost.
   */
  settleAll(call: symbol | undefined): void {
    for (const reply of [...this.#owed.values()]) if (reply.call === call) this.#settle(reply);
  }

  /** Tries every owed reply now, oldest first, then the bridge's other owed speech. */
  flush(): void {
    for (const reply of [...this.#owed.values()]) {
      if (this.#owed.get(reply.requestId) !== reply) continue;
      const attempt = this.deps.speak(reply.call, reply.requestId, reply.text);
      if (attempt === "refused") continue;
      this.release(reply.requestId);
      if (attempt === "spoken") {
        if (reply.settled) this.deps.spoken(reply.requestId);
        else this.deps.settle(reply.requestId, SAY_SENT_OUTCOME);
      }
    }
    const noticesWaiting = this.deps.retryNotices();
    if (this.#owed.size > 0 || noticesWaiting) this.retrySoon();
  }

  /** Schedules the next retry, if none is already due. */
  retrySoon(): void {
    if (this.#retryTimer !== undefined) return;
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined;
      this.flush();
    }, OWED_SPEECH_RETRY_MS);
    this.#retryTimer.unref();
  }

  /** Forgets everything owed, as when the bridge closes. */
  clear(): void {
    for (const reply of this.#owed.values()) clearTimeout(reply.settleTimer);
    this.#owed.clear();
    clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
  }

  #settle(reply: OwedReply): void {
    clearTimeout(reply.settleTimer);
    if (reply.settled || this.#owed.get(reply.requestId) !== reply) return;
    reply.settled = true;
    this.deps.settle(reply.requestId, SAY_HELD_FOR_CALL_OUTCOME);
  }
}
