/**
 * Owns a shell agent's request queue and one waiting listener. The oldest request stays in the
 * queue until the agent replies, or until the bridge takes over a reply its call kept refusing.
 * Requests and reply notices share one delivery lease. A notice stays pending until the transport
 * confirms output. A completed request keeps its outcome after
 * the session ends, so a retried reply learns what became of it. The adapter owns indefinite
 * listener delivery, call ownership, teardown evidence and the notes describing receipt. The
 * router owns conversation capture and its request ledger.
 *
 * @see ../../../../docs/superpowers/specs/2026-12-02-shell-agent-sessions.md
 */
import { LISTEN_REPLY_NOTICE_RECEIPT, SAY_SENT_OUTCOME, SAY_NOT_HEARD_OUTCOME, SAY_NO_LIVE_CALL_OUTCOME, SAY_HELD_FOR_CALL_OUTCOME, SAY_WRONG_REQUEST_OUTCOME } from "@agtvox/contracts";
import { randomUUID } from "node:crypto";
import { DEFAULT_DELIVERY_CONFIRM_MS } from "../bridge/agent-adapter.js";
import type { AgentAdapter, AgentEventSource, AgentPhrasebook, DeliveryPolicy, DroppedCapture, HandoverFacts } from "../bridge/agent-adapter.js";
import type { AgentDescription, AgentEvent, DelegatedRequest, ListenOfferResult, PermissionDecision, SayOutcome } from "@agtvox/contracts";

import { claudePhrasebook } from "../claude/phrasebook.js";
import { reportedText } from "../openai/prompt.js";

/** An item in the shell session that can be offered to the listener. */
type ListenItem =
  | { readonly outcome: "request"; readonly request: DelegatedRequest }
  | { readonly outcome: typeof LISTEN_REPLY_NOTICE_RECEIPT; readonly requestId: string };

/** An available item carries the lease for this delivery attempt. */
export type ListenResult = Exclude<ListenOfferResult, { outcome: "delivery-expired" | "bridge-unavailable" }>;

const answerLocation = "the host transport";

export type ShellDelivery = "queued" | "uncertain" | "handed-off";

/** How a request completed: what a retry of its reply is answered with. */
export type ShellCompletion = typeof SAY_SENT_OUTCOME | typeof SAY_NO_LIVE_CALL_OUTCOME | typeof SAY_HELD_FOR_CALL_OUTCOME | typeof SAY_NOT_HEARD_OUTCOME;

/** How long a delivery attempt owns an item, and how long a refused reply stays the agent's to retry. */
export const SHELL_DELIVERY_LEASE_MS = 10_000;

/** The exclusive delivery attempt for one item, from reservation through permission to publish. */
interface ListenLease {
  readonly item: ListenItem;
  readonly deliveryId: string;
  readonly claimId: string;
  readonly expiresAt: number;
  phase: "reserved" | "validated" | "publishing";
  readonly release: () => void;
}

export class ShellAgentAdapter implements AgentAdapter {
  readonly #captures: Map<string, symbol>;
  readonly context = null;
  readonly #queue = new Map<string, { request: DelegatedRequest; call: symbol | undefined; delivery: ShellDelivery }>();
  readonly #seenRequests = new Set<string>();
  readonly #listeners = new Set<(event: AgentEvent) => void>();
  #waiting: ((outcome: "timeout" | "cancelled" | "wrong-session" | "available") => void) | null = null;
  #lease: ListenLease | null = null;
  readonly #completed = new Map<string, ShellCompletion>();
  /** Completion changes for this session's next listener, in the order they became known. */
  readonly #replyNotices: string[] = [];
  #seen = false;
  #closed = false;

  constructor(readonly id: string, captures = new Map<string, symbol>()) {
    this.#captures = captures;
  }

  readonly events: AgentEventSource = {
    subscribe: (listener) => {
      if (!this.#closed) this.#listeners.add(listener);
      return () => this.#listeners.delete(listener);
    },
  };

  get closed(): boolean { return this.#closed; }
  get waiting(): boolean { return this.#waiting !== null; }
  get queuedCount(): number {
    const first = this.#queue.values().next().value;
    return this.#queue.size - Number(first !== undefined && first.delivery !== "queued");
  }
  matches(id: string | null): boolean { return !this.#closed && id === this.id; }

  /** The first completed cut consumes the capture. A rejection leaves it available to a replay. */
  capture(id: string, call: symbol): { consume: () => symbol | undefined } {
    // Teardown reports unfinished capture to the latest caller. A post belongs to the cut's caller.
    this.#captures.set(id, call);
    return { consume: () => this.#captures.delete(id) ? call : undefined };
  }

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
    this.#releaseRequestLease(id);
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

  /** Selects only items this listener can publish and acknowledge. */
  async listen(id: string, timeoutMs: number, signal?: AbortSignal, claimId: string = randomUUID(), acceptsReplyNotices = false): Promise<ListenResult> {
    const cancelled = (): boolean => signal?.aborted === true;
    if (!this.matches(id)) return { outcome: "wrong-session" };
    if (cancelled()) return { outcome: "cancelled" };
    const lease = this.#activeLease();
    if (this.#waiting !== null || (lease !== null && (lease.claimId !== claimId || lease.phase === "publishing"))) {
      return { outcome: "already-listening" };
    }
    // A retry may reclaim an item, but never inherits the old attempt's ownership.
    lease?.release();
    if (!this.#seen) {
      this.#seen = true;
      this.#emit({ kind: "agent.changed", description: this.describe() });
    }
    if (!this.matches(id)) return { outcome: "wrong-session" };
    if (cancelled()) return { outcome: "cancelled" };
    const available = this.#available(acceptsReplyNotices, claimId, signal);
    if (available !== undefined) return available;
    if (timeoutMs === 0) return { outcome: "timeout" };
    return new Promise((resolve) => {
      const finish = (outcome: "timeout" | "cancelled" | "wrong-session" | "available"): void => {
        if (this.#waiting !== finish) return;
        const result = outcome === "available" ? this.#available(acceptsReplyNotices, claimId, signal) : { outcome };
        if (result === undefined) return;
        this.#waiting = null;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        resolve(result);
      };
      const abort = (): void => { finish("cancelled"); };
      const timer = setTimeout(() => { finish("timeout"); }, timeoutMs);
      this.#waiting = finish;
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  /** Notice-capable listeners take notices first. Older listeners advance the same request FIFO. */
  #available(acceptsReplyNotices: boolean, claimId: string, signal?: AbortSignal): ListenResult | undefined {
    const requestId = acceptsReplyNotices ? this.#replyNotices[0] : undefined;
    if (requestId !== undefined) return this.#reserve({ outcome: LISTEN_REPLY_NOTICE_RECEIPT, requestId }, claimId, signal);
    const next = this.#queue.values().next();
    return next.done ? undefined : this.#reserve({ outcome: "request", request: next.value.request }, claimId, signal);
  }

  deliveryStatus(requestId: string): ShellDelivery {
    return this.#queue.get(requestId)?.delivery ?? "queued";
  }

  stopFollowing(_id: string): void {
    // A request remains the host's responsibility independently of the router's ledger.
  }

  readonly deliveryPolicy: DeliveryPolicy = {
    canReceiveNow: () => this.waiting,
    confirmWindowMs: (request) => request.windowMs ?? DEFAULT_DELIVERY_CONFIRM_MS,
    onConfirmLapsed: () => ({ kind: "leave-queued" }),
    onInterrupted: () => null,
    onRebind: (id, delivered) => this.withdraw(id) ? "withdrawn" : delivered ? "handed-over" : "not-handed-over",
    settle: (reason) => {
      const eventReason = reason === "bridge-stopping" ? reason : "shell-session-ended";
      const after = reason === "bridge-stopping" ? "bridge shutdown" : "session end";
      return {
        reason: eventReason,
        captures: this.#dropCaptures(),
        delivery: (id, rememberedWords) => {
          const entry = this.#queue.get(id);
          if (entry === undefined) return undefined;
          const { call, delivery } = entry;
          const excerpt = reportedText(rememberedWords, 80);
          const subject = excerpt === "" ? "A spoken request" : `The request about “${excerpt}”`;
          const disposition = delivery === "queued" ? "was dropped from the queue."
            : delivery === "uncertain" ? "may have reached the shell agent, but receipt was unconfirmed and no further reply will be spoken."
            : "was handed to the host transport, but no further reply will be spoken.";
          return {
            ...(call === undefined ? {} : { call }),
            ...(delivery === "uncertain" ? { followWhy: `shell delivery was unconfirmed; no further reply after ${after}` } : {}),
            receipt: delivery === "queued" ? "none" : delivery === "uncertain" ? "uncertain" : "confirmed",
            notice: { kind: delivery === "queued" ? "dropped" : delivery, text: `${subject} ${disposition}` },
          };
        },
        followWhy: `shell delivery was confirmed; no further reply after ${after}`,
        withdrawWhy: "the shell request was withdrawn",
      };
    },
  };

  /** Retires captures after their drop notices have been reported. */
  *#dropCaptures(): Iterable<DroppedCapture> {
    for (const [id, call] of this.#captures) {
      yield {
        id, call,
        why: "the shell request was dropped before speech capture finished",
        notice: { kind: "dropped", text: "A spoken request that was still being captured was dropped." },
      };
    }
    this.#captures.clear();
  }

  // Session-move and permission notes retain their wording for the legacy paths.
  readonly phrases: AgentPhrasebook = {
    ...claudePhrasebook,
    instructions: (user) => ({
      terminalAgent: "the shell agent",
      stopRule: `If ${user.name} asks you to stop work, explain that the shell agent cannot be interrupted through this call. If they have access to the agent workspace, ask them to stop it there. Do not say the stop trigger phrase.`,
      permissionRule: `The shell agent's permission prompts cannot be answered through this call. If ${user.name} has access to the agent workspace, ask them to answer there. Never approve or deny an action on your own initiative.`,
      approvalDelegation: "",
      approvalExclusion: "\n- The user is answering a permission prompt or asking you to approve or deny one. If they can access their workspace, ask them to answer it there.",
      handoverStatus: "Generate <|SpawnThinking|> to request a hand-over. Wait for the bridge note before acknowledging it, and wait for a reply before reporting a result.",
      deliveryStatus: "Notes distinguish queued requests, offers with unconfirmed receipt, and handoff to the host transport. A transport handoff does not prove that the agent received the request or started work.",
      queuedStatus: "When it says queued, give the reason stated in the note.",
      settledContext: "What you answer yourself, without generating <|SpawnThinking|>, does not reach the terminal then; it goes along only with the next request you hand over. Never say you have it in hand before then.",
      queuedProgress: "If the latest note says the request is queued, give the reason stated in the note.",
      handoverAck: "Wait for a queue or transport note before acknowledging the hand-over. In one brief line, describe only what the note confirms.",
      queuedAck: "your one line explains the reason stated in the note, in the first person.",
      workspace: "a terminal session that may be on a remote host",
      detail: "Describe any details the caller needs aloud and only point to the terminal when the caller can access it.",
      summary: "Summarize in one or two sentences, and mention where the detail is available if the caller can access it.",
    }),
    name: "the shell agent",
    sessionName: "the shell agent",
    answerLocation,
    offered: "Background only. The request was offered to the shell agent. Receipt is unconfirmed.",
    started: "Background only, nothing to say now. The request was handed to the host transport. A reply is pending. Mention this only if asked.",
    entrySource: "shell-output",
    emptyTurn: null,
    entered: () => "handed to the host transport; waiting for a shell reply",
    entryLog: () => "request handed to the host transport or acknowledged by a matching reply",
    finishedLog: () => "The shell agent submitted a reply",
    finished: () => "The shell agent replied and its turn ended. No further result is pending for this request.",
    handover: (facts) => ({ text: this.#handoverNote(facts), queued: !facts.received }),
    repeated: (requests) => [...new Set(requests.map((facts) => this.#handoverNote(facts)))].join(" "),
  };

  #handoverNote({ id, first, received, readyAtPost }: HandoverFacts): string {
    if (received) return `The request was handed to ${answerLocation}. A reply is pending.`;
    if (!first) return "The request is queued behind an earlier request awaiting its shell reply.";
    if (this.deliveryStatus(id) !== "queued") return "The request is being offered to the shell agent. Receipt is unconfirmed.";
    if (readyAtPost) return "A shell listener was waiting. Receipt is unconfirmed.";
    return "The request is queued until the shell agent listens. Tell the user it is still waiting.";
  }

  /** Validation is evidence of an offer. The receiving transport has yet to flush it. */
  validateDelivery(deliveryId: string): boolean {
    const lease = this.#activeLease();
    if (lease?.deliveryId !== deliveryId) return false;
    if (lease.item.outcome === "request") {
      const entry = this.#queue.get(lease.item.request.id);
      if (entry?.delivery === "queued") {
        entry.delivery = "uncertain";
        this.#emit({ kind: "request.offered", requestId: entry.request.id });
      }
    } else if (lease.phase === "reserved") {
      lease.phase = "validated";
    }
    return this.#activeLease()?.deliveryId === deliveryId;
  }

  /** The last fence before output. Once granted, a retry must wait for lease expiry. */
  beginOutput(deliveryId: string): boolean {
    const lease = this.#activeLease();
    if (lease?.deliveryId !== deliveryId || lease.phase === "publishing") return false;
    if (lease.item.outcome === "request") {
      // Request offer evidence belongs to the queued request and survives a client's retry.
      const entry = this.#queue.get(lease.item.request.id);
      if (entry === undefined || entry.delivery === "queued") return false;
    } else if (lease.phase !== "validated") {
      return false;
    }
    lease.phase = "publishing";
    return true;
  }

  /** A request awaits its reply after handoff. A notice is complete as soon as it is flushed. */
  confirmOutput(deliveryId: string): void {
    const lease = this.#lease;
    if (lease?.deliveryId !== deliveryId || lease.phase !== "publishing") return;
    if (lease.item.outcome === "request") {
      this.#recordHandoff();
    } else if (this.#activeLease() === lease) {
      this.#replyNotices.shift();
      lease.release();
    }
  }

  #recordHandoff(): void {
    const first = this.#queue.values().next().value;
    if (first?.delivery !== "uncertain") return;
    first.delivery = "handed-off";
    this.#emit({ kind: "request.taken-up", requestId: first.request.id });
  }

  reply(requestId: string | undefined, deliver: (call: symbol | undefined, requestId: string) => SayOutcome, signal?: AbortSignal): SayOutcome {
    if (requestId === undefined || this.#closed || signal?.aborted === true) return SAY_WRONG_REQUEST_OUTCOME;
    const completed = this.#completed.get(requestId);
    if (completed !== undefined) return completed;
    const first = this.#queue.values().next().value;
    if (first?.request.id !== requestId || first.delivery === "queued") return SAY_WRONG_REQUEST_OUTCOME;
    // A matching reply also proves receipt if it raced the transport confirmation.
    this.#recordHandoff();
    const outcome = deliver(this.#queue.get(requestId)?.call, requestId);
    if (outcome === SAY_SENT_OUTCOME || outcome === SAY_NO_LIVE_CALL_OUTCOME) this.#complete(requestId, outcome);
    return outcome;
  }

  /**
   * Completes the oldest request on the bridge's side: its reply was refused and the bridge now
   * holds it (`held-for-call`), or the bridge spoke the held reply itself (`sent`). Only a request
   * whose reply was attempted, so one the agent received, can be settled this way.
   */
  settle(requestId: string, outcome: typeof SAY_SENT_OUTCOME | typeof SAY_HELD_FOR_CALL_OUTCOME): boolean {
    if (this.#closed) return false;
    const first = this.#queue.values().next().value;
    if (first?.request.id !== requestId || first.delivery === "queued") return false;
    this.#recordHandoff();
    this.#complete(requestId, outcome);
    return true;
  }

  /** A reply the bridge held after its request completed has now been handed to its call. */
  heldReplySpoken(requestId: string): void {
    if (this.#completed.get(requestId) === SAY_HELD_FOR_CALL_OUTCOME) this.#completed.set(requestId, SAY_SENT_OUTCOME);
  }

  /** Updates retry evidence and wakes the listener without re-opening the completed request. */
  replyNotHeard(requestId: string): void {
    const outcome = this.#completed.get(requestId);
    if (outcome !== SAY_SENT_OUTCOME && outcome !== SAY_HELD_FOR_CALL_OUTCOME) return;
    this.#completed.set(requestId, SAY_NOT_HEARD_OUTCOME);
    if (this.#closed) return;
    this.#replyNotices.push(requestId);
    this.#waiting?.("available");
  }

  /** The outcome a completed request's reply was given; it outlives the session for retries. */
  completion(requestId: string | undefined): ShellCompletion | undefined {
    return requestId === undefined ? undefined : this.#completed.get(requestId);
  }

  close(): void {
    this.#waiting?.("wrong-session");
    this.#lease?.release();
    this.#closed = true;
    this.#replyNotices.length = 0;
    this.#queue.clear();
    // A cut already in progress still consumes its capture to report a rebind.
    // Delivery settlement consumes captures separately when it reports drop notices.
    this.#seenRequests.clear();
    this.#listeners.clear();
  }

  #complete(requestId: string, outcome: ShellCompletion): void {
    this.#completed.set(requestId, outcome);
    this.#queue.delete(requestId);
    this.#releaseRequestLease(requestId);
    this.#emit({ kind: "turn.finished", finalText: "" });
  }

  /** Withdrawing or completing a request retires only an attempt to deliver that request. */
  #releaseRequestLease(id: string): void {
    const lease = this.#lease;
    if (lease?.item.outcome === "request" && lease.item.request.id === id) lease.release();
  }

  #activeLease() {
    if (this.#lease !== null && this.#lease.expiresAt <= Date.now()) this.#lease.release();
    return this.#lease;
  }

  #reserve(item: ListenItem, claimId: string, signal?: AbortSignal): ListenResult {
    if (signal?.aborted === true) return { outcome: "cancelled" };
    const deliveryId = randomUUID();
    const release = (): void => {
      signal?.removeEventListener("abort", release);
      if (this.#lease?.deliveryId === deliveryId) this.#lease = null;
    };
    const expiresAt = Date.now() + SHELL_DELIVERY_LEASE_MS;
    this.#lease = { item, deliveryId, claimId, expiresAt, phase: "reserved", release };
    signal?.addEventListener("abort", release, { once: true });
    return { ...item, deliveryId, expiresAt };
  }

  #emit(event: AgentEvent): void {
    for (const listener of this.#listeners) {
      try { listener(event); } catch { /* A subscriber cannot invalidate a claim. */ }
    }
  }
}
