/**
 * Owns a shell agent's request queue and one waiting listener. Claims are atomic within the
 * bridge process and start a turn only when a listener receives the request.
 *
 * @see ../../../../docs/superpowers/specs/2026-12-02-shell-agent-sessions.md
 */
import type { AgentAdapter, AgentEventSource } from "../bridge/agent-adapter.js";
import type { AgentDescription, AgentEvent, DelegatedRequest, PermissionDecision } from "@agtvox/contracts";

export type ListenResult =
  | { readonly outcome: "request"; readonly request: DelegatedRequest }
  | { readonly outcome: "timeout" | "wrong-session" | "already-listening" | "cancelled" };

export class ShellAgentAdapter implements AgentAdapter {
  readonly deliveryWaitsForListener = true;
  readonly #queue = new Map<string, DelegatedRequest>();
  readonly #seenRequests = new Set<string>();
  readonly #listeners = new Set<(event: AgentEvent) => void>();
  #waiting: ((result: ListenResult) => void) | null = null;
  #working = false;
  #seen = false;
  #closed = false;

  constructor(readonly id: string) {}

  readonly events: AgentEventSource = {
    subscribe: (listener) => {
      if (!this.#closed) this.#listeners.add(listener);
      return () => this.#listeners.delete(listener);
    },
  };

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
      const result = this.#claim();
      this.#waiting(result);
      this.#emit({ kind: "request.taken-up", requestId: request.id });
    }
    return Promise.resolve();
  }

  postMessage(_text: string): Promise<void> { return Promise.reject(new Error("Shell agents cannot receive an interrupt message")); }
  withdraw(id: string): boolean { return this.#queue.delete(id); }
  interrupt(): Promise<boolean> { return Promise.resolve(false); }
  answerPermission(_id: string, _decision: PermissionDecision): boolean { return false; }

  describe(): AgentDescription {
    return {
      platform: "shell",
      session: { id: this.id, label: "Shell agent", cwd: null, reachable: !this.#closed, activitySeen: this.#seen },
      capabilities: { interrupt: false, permissionsByVoice: false },
    };
  }

  async listen(id: string, timeoutMs: number, signal?: AbortSignal): Promise<ListenResult> {
    const cancelled = (): boolean => signal?.aborted === true;
    if (!this.matches(id)) return { outcome: "wrong-session" };
    if (cancelled()) return { outcome: "cancelled" };
    if (this.#waiting !== null || this.#working) return { outcome: "already-listening" };
    if (!this.#seen) {
      this.#seen = true;
      this.#emit({ kind: "agent.changed", description: this.describe() });
    }
    if (cancelled()) return { outcome: "cancelled" };
    if (this.#queue.size > 0) {
      const result = this.#claim();
      if (result.outcome === "request") this.#emit({ kind: "request.taken-up", requestId: result.request.id });
      return result;
    }
    return new Promise((resolve) => {
      const finish = (result: ListenResult): void => {
        if (this.#waiting !== finish) return;
        this.#waiting = null;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        resolve(result);
      };
      const abort = (): void => { finish({ outcome: "cancelled" }); };
      const timer = setTimeout(() => { finish({ outcome: "timeout" }); }, timeoutMs);
      this.#waiting = finish;
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  finishTurn(): void {
    if (!this.#working || this.#closed) return;
    this.#working = false;
    this.#emit({ kind: "turn.finished", finalText: "" });
  }

  close(): void {
    this.#waiting?.({ outcome: "wrong-session" });
    this.#closed = true;
    this.#queue.clear();
    this.#seenRequests.clear();
    this.#listeners.clear();
  }

  #claim(): ListenResult {
    const first = this.#queue.values().next();
    if (first.done) throw new Error("No request queued");
    const request = first.value;
    this.#queue.delete(request.id);
    this.#working = true;
    return { outcome: "request", request };
  }

  #emit(event: AgentEvent): void {
    for (const listener of this.#listeners) {
      try { listener(event); } catch { /* A subscriber cannot invalidate a claim. */ }
    }
  }
}
