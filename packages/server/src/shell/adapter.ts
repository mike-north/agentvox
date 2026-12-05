/**
 * Owns a shell agent's request queue and one waiting listener. The oldest request stays in the
 * queue until the agent replies. Only one delivery attempt owns its lease at a time.
 *
 * @see ../../../../docs/superpowers/specs/2026-12-02-shell-agent-sessions.md
 */
import { randomUUID } from "node:crypto";
import type { AgentAdapter, AgentEventSource } from "../bridge/agent-adapter.js";
import { SAY_NO_LIVE_CALL_OUTCOME, SAY_SENT_OUTCOME, SAY_WRONG_REQUEST_OUTCOME } from "@agtvox/contracts";
import type { AgentDescription, AgentEvent, DelegatedRequest, ListenResult, PermissionDecision, SayOutcome } from "@agtvox/contracts";

/** Outcomes the bridge emits before the client's delivery and output checks. */
export type ShellListenResult = Exclude<ListenResult, { outcome: "delivery-expired" | "bridge-unavailable" }>;

export type ShellDelivery = "queued" | "uncertain" | "handed-off";

export class ShellAgentAdapter implements AgentAdapter {
  readonly deliveryWaitsForListener = true;
  readonly #queue = new Map<string, { request: DelegatedRequest; call: symbol | undefined; delivery: ShellDelivery }>();
  readonly #seenRequests = new Set<string>();
  readonly #listeners = new Set<(event: AgentEvent) => void>();
  #waiting: ((outcome: "timeout" | "cancelled" | "wrong-session" | "available") => void) | null = null;
  #lease: { deliveryId: string; claimId: string; expiresAt: number; publishing: boolean; release: () => void } | null = null;
  readonly #completed = new Map<string, typeof SAY_SENT_OUTCOME | typeof SAY_NO_LIVE_CALL_OUTCOME>();
  #seen = false;
  #closed = false;

  constructor(readonly id: string) {}

  readonly events: AgentEventSource = {
    subscribe: (listener) => {
      if (!this.#closed) this.#listeners.add(listener);
      return () => this.#listeners.delete(listener);
    },
  };

  get closed(): boolean { return this.#closed; }
  get waiting(): boolean { return this.#waiting !== null; }
  get readyForRequest(): boolean { return this.waiting; }
  get queuedCount(): number {
    const first = this.#queue.values().next().value;
    return this.#queue.size - Number(first !== undefined && first.delivery !== "queued");
  }
  matches(id: string | null): boolean { return !this.#closed && id === this.id; }

  post(request: DelegatedRequest, call?: symbol): Promise<void> {
    if (this.#closed) return Promise.reject(new Error("Shell session ended"));
    if (this.#seenRequests.has(request.id)) return Promise.resolve();
    this.#seenRequests.add(request.id);
    this.#queue.set(request.id, { request, call, delivery: "queued" });
    if (this.#waiting !== null) {
      this.#waiting("available");
    }
    return Promise.resolve();
  }

  postMessage(_text: string): Promise<void> { return Promise.reject(new Error("Shell agents cannot receive an interrupt message")); }
  withdraw(id: string): boolean {
    if (this.deliveryStatus(id) !== "queued") return false;
    if (this.#queue.keys().next().value === id) this.#lease?.release();
    return this.#queue.delete(id);
  }
  interrupt(): Promise<boolean> { return Promise.resolve(false); }
  answerPermission(_id: string, _decision: PermissionDecision): boolean { return false; }

  describe(): AgentDescription {
    return {
      platform: "shell",
      session: { id: this.id, label: "Shell agent", cwd: null, reachable: !this.#closed, activitySeen: this.#seen },
      capabilities: { interrupt: false, permissionsByVoice: false },
    };
  }

  async listen(id: string, timeoutMs: number, signal?: AbortSignal, claimId: string = randomUUID()): Promise<ShellListenResult> {
    const cancelled = (): boolean => signal?.aborted === true;
    if (!this.matches(id)) return { outcome: "wrong-session" };
    if (cancelled()) return { outcome: "cancelled" };
    const lease = this.#activeLease();
    if (this.#waiting !== null || (lease !== null && (lease.claimId !== claimId || lease.publishing))) {
      return { outcome: "already-listening" };
    }
    // A retry may reclaim this request, but never inherits the old attempt's ownership.
    lease?.release();
    if (!this.#seen) {
      this.#seen = true;
      this.#emit({ kind: "agent.changed", description: this.describe() });
    }
    if (!this.matches(id)) return { outcome: "wrong-session" };
    if (cancelled()) return { outcome: "cancelled" };
    const first = this.#queue.values().next();
    if (!first.done) return this.#reserve(first.value.request, claimId, signal);
    if (timeoutMs === 0) return { outcome: "timeout" };
    return new Promise((resolve) => {
      const finish = (outcome: "timeout" | "cancelled" | "wrong-session" | "available"): void => {
        if (this.#waiting !== finish) return;
        this.#waiting = null;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        const next = this.#queue.values().next();
        resolve(outcome === "available"
          ? next.done ? { outcome: "timeout" } : this.#reserve(next.value.request, claimId, signal)
          : { outcome });
      };
      const abort = (): void => { finish("cancelled"); };
      const timer = setTimeout(() => { finish("timeout"); }, timeoutMs);
      this.#waiting = finish;
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  deliveryStatus(requestId: string): ShellDelivery {
    return this.#queue.get(requestId)?.delivery ?? "queued";
  }

  ownsRequest(requestId: string, call: symbol | undefined): boolean {
    return call !== undefined && this.#queue.get(requestId)?.call === call;
  }

  /** Validation is evidence of an offer. The receiving transport has yet to flush it. */
  validateDelivery(deliveryId: string): boolean {
    if (this.#activeLease()?.deliveryId !== deliveryId) return false;
    const first = this.#queue.values().next().value;
    if (first === undefined) return false;
    if (first.delivery === "queued") {
      first.delivery = "uncertain";
      this.#emit({ kind: "request.offered", requestId: first.request.id });
    }
    return this.#activeLease()?.deliveryId === deliveryId;
  }

  /** The last fence before output. Once granted, a retry must wait for lease expiry. */
  beginOutput(deliveryId: string): boolean {
    const lease = this.#activeLease();
    const first = this.#queue.values().next().value;
    if (lease?.deliveryId !== deliveryId || lease.publishing || first === undefined || first.delivery === "queued") return false;
    lease.publishing = true;
    return true;
  }

  confirmOutput(deliveryId: string): void {
    if (this.#lease?.deliveryId !== deliveryId || !this.#lease.publishing) return;
    this.#recordHandoff();
  }

  #recordHandoff(): void {
    const first = this.#queue.values().next().value;
    if (first?.delivery !== "uncertain") return;
    first.delivery = "handed-off";
    this.#emit({ kind: "request.taken-up", requestId: first.request.id });
  }

  reply(requestId: string | undefined, deliver: (call: symbol | undefined) => SayOutcome, signal?: AbortSignal): SayOutcome {
    if (requestId === undefined || this.#closed || signal?.aborted === true) return SAY_WRONG_REQUEST_OUTCOME;
    const completed = this.#completed.get(requestId);
    if (completed !== undefined) return completed;
    const first = this.#queue.values().next().value;
    if (first?.request.id !== requestId || first.delivery === "queued") return SAY_WRONG_REQUEST_OUTCOME;
    // A matching reply also proves receipt if it raced the transport confirmation.
    this.#recordHandoff();
    const outcome = deliver(this.#queue.get(requestId)?.call);
    if (outcome === SAY_SENT_OUTCOME || outcome === SAY_NO_LIVE_CALL_OUTCOME) {
      this.#completed.set(requestId, outcome);
      this.#queue.delete(requestId);
      this.#lease?.release();
      this.#emit({ kind: "turn.finished", finalText: "" });
    }
    return outcome;
  }

  close(): void {
    this.#waiting?.("wrong-session");
    this.#lease?.release();
    this.#closed = true;
    this.#queue.clear();
    this.#seenRequests.clear();
    this.#completed.clear();
    this.#listeners.clear();
  }

  #activeLease() {
    if (this.#lease !== null && this.#lease.expiresAt <= Date.now()) this.#lease.release();
    return this.#lease;
  }

  #reserve(request: DelegatedRequest, claimId: string, signal?: AbortSignal): ShellListenResult {
    if (signal?.aborted === true) return { outcome: "cancelled" };
    const deliveryId = randomUUID();
    const release = (): void => {
      signal?.removeEventListener("abort", release);
      if (this.#lease?.deliveryId === deliveryId) this.#lease = null;
    };
    const expiresAt = Date.now() + 10_000;
    this.#lease = { deliveryId, claimId, expiresAt, publishing: false, release };
    signal?.addEventListener("abort", release, { once: true });
    return { outcome: "request", request, deliveryId, expiresAt };
  }

  #emit(event: AgentEvent): void {
    for (const listener of this.#listeners) {
      try { listener(event); } catch { /* A subscriber cannot invalidate a claim. */ }
    }
  }
}
