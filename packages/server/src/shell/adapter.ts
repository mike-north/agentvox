/**
 * Owns a shell agent's request queue and one waiting listener. Claims are atomic within the
 * bridge process and start a turn only when a listener acknowledges delivery.
 *
 * @see ../../../../docs/superpowers/specs/2026-12-02-shell-agent-sessions.md
 */
import { randomUUID } from "node:crypto";
import type { AgentAdapter, AgentEventSource } from "../bridge/agent-adapter.js";
import type { AgentDescription, AgentEvent, DelegatedRequest, PermissionDecision, SayOutcome } from "@agtvox/contracts";

export type ListenResult =
  | { readonly outcome: "request"; readonly claimId: string; readonly request: DelegatedRequest }
  | { readonly outcome: "timeout" | "wrong-session" | "already-listening" | "cancelled" };

export class ShellAgentAdapter implements AgentAdapter {
  readonly deliveryWaitsForListener = true;
  readonly #queue = new Map<string, DelegatedRequest>();
  readonly #seenRequests = new Set<string>();
  readonly #listeners = new Set<(event: AgentEvent) => void>();
  #waiting: ((outcome: "timeout" | "cancelled" | "wrong-session" | "available") => void) | null = null;
  #reservation: { result: Extract<ListenResult, { outcome: "request" }>; release: () => void; settled: Promise<void>; attach: (signal: AbortSignal | undefined) => void } | null = null;
  #working: string | null = null;
  readonly #received = new Map<string, string>();
  readonly #completed = new Map<string, SayOutcome>();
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
  get queuedCount(): number { return this.#queue.size; }
  matches(id: string | null): boolean { return !this.#closed && id === this.id; }

  post(request: DelegatedRequest): Promise<void> {
    if (this.#closed) return Promise.reject(new Error("Shell session ended"));
    if (this.#seenRequests.has(request.id)) return Promise.resolve();
    this.#seenRequests.add(request.id);
    this.#queue.set(request.id, request);
    if (this.#waiting !== null) {
      this.#waiting("available");
    }
    return Promise.resolve();
  }

  postMessage(_text: string): Promise<void> { return Promise.reject(new Error("Shell agents cannot receive an interrupt message")); }
  withdraw(id: string): boolean {
    if (this.#reservation?.result.request.id === id) this.#reservation.release();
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

  async listen(id: string, timeoutMs: number, signal?: AbortSignal, claimId: string = randomUUID()): Promise<ListenResult> {
    const cancelled = (): boolean => signal?.aborted === true;
    if (!this.matches(id)) return { outcome: "wrong-session" };
    if (cancelled()) return { outcome: "cancelled" };
    if (this.#reservation?.result.claimId === claimId) {
      this.#reservation.attach(signal);
      return this.#reservation.result;
    }
    if (this.#waiting !== null || this.#working !== null || this.#reservation !== null || this.#received.has(claimId)) {
      return { outcome: "already-listening" };
    }
    if (!this.#seen) {
      this.#seen = true;
      this.#emit({ kind: "agent.changed", description: this.describe() });
    }
    if (!this.matches(id)) return { outcome: "wrong-session" };
    if (cancelled()) return { outcome: "cancelled" };
    const first = this.#queue.values().next();
    if (!first.done) return this.#reserve(first.value, claimId, signal);
    if (timeoutMs === 0) return { outcome: "timeout" };
    return new Promise((resolve) => {
      const finish = (outcome: "timeout" | "cancelled" | "wrong-session" | "available"): void => {
        if (this.#waiting !== finish) return;
        this.#waiting = null;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        const next = this.#queue.values().next();
        resolve(outcome === "available"
          ? next.done ? { outcome: "timeout" } : this.#reserve(next.value, claimId, signal)
          : { outcome });
      };
      const abort = (): void => { finish("cancelled"); };
      const timer = setTimeout(() => { finish("timeout"); }, timeoutMs);
      this.#waiting = finish;
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  /** A receipt commits ownership once, even when the receipt response is lost. */
  receive(claimId: string, requestId: string): boolean {
    if (this.#closed) return false;
    if (this.#received.has(claimId)) return this.#received.get(claimId) === requestId;
    const reservation = this.#reservation;
    if (reservation?.result.claimId !== claimId || reservation.result.request.id !== requestId) return false;
    const { request } = reservation.result;
    reservation.release();
    this.#queue.delete(request.id);
    this.#received.set(claimId, requestId);
    this.#working = request.id;
    this.#emit({ kind: "request.taken-up", requestId: request.id });
    return true;
  }

  async reply(requestId: string | undefined, deliver: () => SayOutcome, signal?: AbortSignal): Promise<SayOutcome> {
    // A follow consumer can read its flushed line and reply before the receipt POST arrives.
    const reservation = this.#reservation;
    if (reservation !== null && reservation.result.request.id === requestId) await reservation.settled;
    if (requestId === undefined || this.#closed || signal?.aborted === true) return "wrong-request";
    const completed = this.#completed.get(requestId);
    if (completed !== undefined) return completed;
    if (this.#working !== requestId) return "wrong-request";
    const outcome = deliver();
    if (outcome === "sent" || outcome === "no-live-call") {
      this.#completed.set(requestId, outcome);
      this.#working = null;
      this.#emit({ kind: "turn.finished", finalText: "" });
    }
    return outcome;
  }

  close(): void {
    this.#waiting?.("wrong-session");
    this.#reservation?.release();
    this.#closed = true;
    this.#queue.clear();
    this.#seenRequests.clear();
    this.#received.clear();
    this.#completed.clear();
    this.#listeners.clear();
  }

  #reserve(request: DelegatedRequest, claimId: string, signal?: AbortSignal): ListenResult {
    if (signal?.aborted === true) return { outcome: "cancelled" };
    const result = { outcome: "request", request, claimId } as const;
    let settle = (): void => undefined;
    const settled = new Promise<void>((resolve) => { settle = resolve; });
    let client: AbortSignal | undefined;
    const release = (): void => {
      clearTimeout(lease);
      client?.removeEventListener("abort", release);
      if (this.#reservation?.release === release) this.#reservation = null;
      settle();
    };
    const attach = (next: AbortSignal | undefined): void => {
      client?.removeEventListener("abort", release);
      client = next;
      client?.addEventListener("abort", release, { once: true });
    };
    // HTTP finishing only proves the bytes reached the kernel. The receipt is the delivery proof.
    // Keep the request at its FIFO position so releasing a reservation never reorders the queue.
    const lease = setTimeout(release, 10_000);
    lease.unref();
    this.#reservation = { result, release, settled, attach };
    attach(signal);
    return result;
  }

  #emit(event: AgentEvent): void {
    for (const listener of this.#listeners) {
      try { listener(event); } catch { /* A subscriber cannot invalidate a claim. */ }
    }
  }
}
