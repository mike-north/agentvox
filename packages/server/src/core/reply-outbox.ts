/**
 * Owns the delivery lifetime of a spoken reply across permission and call boundaries.
 * The tracker supplies evidence about individual offers. The outbox decides which replies
 * can wait, be offered again, or survive a drop.
 */
import { ReplyTracker, type ReplyTrackerDeps, type ReplyVerdict, type TrackedReply } from "./reply-tracker.js";

/**
 * Bounds queued first offers from callers that can speak while the agent waits on permission.
 * The tool's hold-full message spells this number out.
 */
export const MAX_HELD_SAYS = 4;

/** How an initially held say was handed off or disposed of. */
export type HeldSayFate =
  | { readonly kind: "sent" }
  | { readonly kind: "kept" }
  | { readonly kind: "dropped"; readonly reason: "call-ended" | "re-bound" | "no-live-call" };

/** The reason for another delivery attempt determines its framing. */
export type ReofferReason = "unheard" | "cut" | "refused" | "dropped";
type ReleaseReason = "newer-reply" | "re-bound" | "conversation-ended";
type WaitingReason = "first" | ReofferReason | "next-call" | "standby-refusal";
type Outcome = ReplyVerdict["kind"] | "dropped";
type ReplyState =
  | { readonly kind: "waiting"; readonly reason: WaitingReason }
  | { readonly kind: "offered" }
  | { readonly kind: "done"; readonly outcome: Outcome };

/** One delivery record, reused across offers. Its timestamp orders even unsent replies. */
export interface OutboxReply {
  reply: TrackedReply;
  state: ReplyState;
  settled: ((fate: HeldSayFate) => void) | undefined;
}

/** Deliver and report using the current call and binding. */
interface OutboxDeps extends Omit<ReplyTrackerDeps, "onVerdict"> {
  readonly blocked: () => boolean;
  readonly send: (record: OutboxReply) => boolean;
  readonly reoffer: (record: OutboxReply, reason: ReofferReason) => void;
  readonly dropped: (record: OutboxReply, reason: Extract<HeldSayFate, { kind: "dropped" }>["reason"]) => void;
  readonly released: (reply: TrackedReply, reason: ReleaseReason) => void;
  readonly unheard: (reply: TrackedReply, why: "call-ended" | "re-bound" | "quiet" | "cut" | "append-rejected") => void;
  readonly observed: ReplyTrackerDeps["onVerdict"];
  readonly superseded: (reply: TrackedReply) => void;
  readonly cued: (reply: TrackedReply) => boolean;
}

/** Time of the first delivery attempt, or admission to the permission hold. */
export function firstOffered(reply: TrackedReply): number {
  return reply.firstOfferedAt ?? reply.offeredAt;
}

export class ReplyOutbox {
  readonly tracker: ReplyTracker;
  readonly #deps: OutboxDeps;
  readonly #offers = new Map<TrackedReply, OutboxReply>();
  #waiting: OutboxReply[] = [];
  /** Recovery candidates for the current drop. A nested teardown replaces this decision. */
  #endedByDrop: OutboxReply[] | null = null;
  /** Held callers awaiting the recovery decision, in admission order across nested teardowns. */
  readonly #awaitingDropFate = new Set<OutboxReply>();
  /** The most recent first append qualifies for recovery if rejected in standby. */
  latestAppendId: string | null = null;

  constructor(deps: OutboxDeps) {
    this.#deps = deps;
    this.tracker = new ReplyTracker({ ...deps, onVerdict: (verdict, id, matched) => {
      this.#verdict(verdict, id, matched);
    } });
  }

  get heldCount(): number {
    return this.#waiting.filter(({ state }) => state.kind === "waiting" && state.reason === "first").length;
  }

  /** The shell keeps ownership of its own refused reply while consent blocks this outbox. */
  get blocked(): boolean {
    return this.#deps.blocked();
  }

  /** A new say displaces any prior drop recovery, even when the call cannot accept it. */
  newerReply(): void {
    this.resetLatest();
    this.releaseKept("newer-reply");
    for (const record of this.#takeWaiting("dropped")) {
      record.state = { kind: "done", outcome: "dropped" };
      this.#deps.released(record.reply, "newer-reply");
    }
  }

  /** Admit a first offer, retaining the attribution and callback through a permission hold. */
  submit(text: string, requestId: string | null, requestWords: () => string, settled?: (fate: HeldSayFate) => void, reportUnconfirmed?: () => void): "held-for-permission" | "hold-full" | "sent" | "no-live-call" {
    if (this.blocked) {
      this.supersede(requestId, "held");
      if (this.heldCount >= MAX_HELD_SAYS) return "hold-full";
      // Supersession can change the binding before this reply enters the hold.
      const record = this.#firstOffer(text, requestId, requestWords(), reportUnconfirmed);
      record.reply = { ...record.reply, offeredAt: this.#deps.now() };
      record.settled = settled;
      this.#wait(record, "first");
      return "held-for-permission";
    }
    const record = this.#firstOffer(text, requestId, requestWords(), reportUnconfirmed);
    return this.#send(record) ? "sent" : "no-live-call";
  }

  /** Send a shell reply that already passed admission. The shell owns any transport refusal. */
  sendAdmitted(text: string, requestId: string, askedWith: string, reportUnconfirmed?: () => void): boolean {
    return this.#send(this.#firstOffer(text, requestId, askedWith, reportUnconfirmed));
  }

  /** Fix attribution and reporting for a new reply before its first delivery attempt. */
  #firstOffer(text: string, requestId: string | null, askedWith: string, reportUnconfirmed?: () => void): OutboxReply {
    const reply: TrackedReply = {
      text, requestId, askedWith, staleSince: null, quotedSince: "", reoffer: false, offeredAt: Number.NEGATIVE_INFINITY,
      ...(reportUnconfirmed === undefined ? {} : { reportUnconfirmed }),
    };
    return { reply, settled: undefined, state: { kind: "waiting", reason: "first" } };
  }

  /** A held say replaces unbegun offers. An immediate say settles matching before send,
   * and replaces queued retries only after the transport takes it. */
  supersede(requestId: string | null, stage: "held" | "sending" | "sent"): void {
    if (stage === "sending") {
      this.tracker.supersede(requestId);
      return;
    }
    if (stage === "held") this.tracker.supersedeUnbegun(requestId);
    if (requestId === null) return;
    const outdated = this.#drain((record, reason) => record.reply.requestId === requestId && (reason === "unheard" || reason === "refused" || reason === "dropped"));
    for (const record of outdated) record.state = { kind: "done", outcome: "superseded" };
    for (const record of outdated) this.#deps.superseded(record.reply);
  }

  /** Register the transport's accepted offer under the same delivery record. */
  offer(record: OutboxReply, reply: Omit<TrackedReply, "offeredAt">, options: Parameters<ReplyTracker["offer"]>[1]): void {
    const snapshot = this.tracker.offer(reply, options);
    record.reply = snapshot;
    record.state = { kind: "offered" };
    this.#offers.set(snapshot, record);
  }

  /** Release retries first, then first offers in arrival order. */
  unblock(): void {
    for (const record of this.#drain((_record, reason) => reason !== "first" && reason !== "next-call" && reason !== "standby-refusal")) {
      if (record.state.kind !== "waiting") continue;
      const { reason } = record.state;
      if (reason !== "first" && reason !== "next-call" && reason !== "standby-refusal") this.#retry(record, reason);
    }
    for (const record of this.#takeWaiting("first")) this.#send(record, true);
  }

  /** Once a new call is ready, its recovered reply uses the permission gate too. */
  ready(): void {
    for (const record of this.#takeWaiting("next-call")) this.#retryWhenFree(record, "dropped");
  }

  releaseKept(reason: ReleaseReason): void {
    for (const record of this.#takeWaiting("next-call")) {
      record.state = { kind: "done", outcome: "dropped" };
      this.#deps.released(record.reply, reason);
    }
  }

  /** Decide recovery from the standby refusal present at teardown, active offers, and held replies. */
  callEnded({ dropped }: { readonly dropped: boolean }, releasePermission: () => void, beforeKeep: () => void = () => undefined): { readonly kept: OutboxReply | null; readonly lost: readonly OutboxReply[]; readonly settleHeld: () => void } {
    const ended = this.#takeWaiting("standby-refusal");
    this.#endedByDrop = dropped ? [...ended] : null;
    try {
      this.tracker.callEnded((verdict, id, matched) => { this.#verdict(verdict, id, matched, ended); });
      releasePermission();
      // A standby rejection during settlement belongs to the standby slot, outside this snapshot.
      for (const record of this.#drain((_record, reason) => reason !== "first" && reason !== "next-call" && reason !== "standby-refusal")) {
        this.#ended(record, ended);
      }
      const first = this.#takeWaiting("first");
      if (dropped) {
        ended.push(...first);
        this.#endedByDrop?.push(...first);
        for (const record of first) this.#awaitingDropFate.add(record);
      }
      else for (const record of first) this.#drop(record, "call-ended");
      beforeKeep();
      this.latestAppendId = null;
      const latest = (this.#endedByDrop ?? []).reduce<OutboxReply | null>((last, record) =>
        last === null || firstOffered(record.reply) >= firstOffered(last.reply) ? record : last, null);
      const kept = latest !== null && (!latest.reply.reoffer || latest.reply.replacesRefusedOffer === true) ? latest : null;
      if (latest !== null) {
        for (const record of this.#takeWaiting("next-call")) record.state = { kind: "done", outcome: "dropped" };
      }
      if (kept !== null) this.#wait(kept, "next-call");
      const lost = ended.filter((record) => record !== kept);
      for (const record of lost) record.state = { kind: "done", outcome: "unheard" };
      return {
        kept,
        lost: dropped ? lost : [...lost, ...first],
        // The router publishes the keep notice before settling held callers in arrival order.
        settleHeld: () => { this.settleHeldAfterDrop(); },
      };
    } finally {
      this.#endedByDrop = null;
    }
  }

  /** Each teardown can finish pending settlements after publishing its recovery decision. */
  settleHeldAfterDrop(): void {
    for (const record of this.#awaitingDropFate) {
      this.#awaitingDropFate.delete(record);
      // A previous callback may have retired or consumed the recovery.
      if (record.state.kind === "waiting" && record.state.reason === "next-call" && this.#waiting.includes(record)) {
        this.#settle(record, { kind: "kept" });
      } else this.#drop(record, "call-ended");
    }
  }

  /** Reset matching at a binding or graceful-stop boundary. */
  clear(): void {
    this.tracker.clear();
    for (const record of this.#offers.values()) record.state = { kind: "done", outcome: "dropped" };
    this.#offers.clear();
  }

  /** Graceful stop retires retries while preserving first offers already held. */
  stopRetries(): void {
    for (const record of this.#drain((_record, reason) => reason !== "first" && reason !== "next-call" && reason !== "standby-refusal")) {
      record.state = { kind: "done", outcome: "dropped" };
    }
  }

  /** Binding changes discard permission-held replies with their existing dispositions. */
  dropHeld(): void {
    for (const record of this.#drain((_record, reason) => reason !== "first" && reason !== "next-call" && reason !== "standby-refusal")) {
      record.state = { kind: "done", outcome: "unheard" };
      this.#deps.unheard(record.reply, "re-bound");
    }
    for (const record of this.#takeWaiting("first")) this.#drop(record, "re-bound");
  }

  resetLatest(): void {
    this.latestAppendId = null;
    for (const record of this.#takeWaiting("standby-refusal")) record.state = { kind: "done", outcome: "dropped" };
  }

  #verdict(verdict: ReplyVerdict, id: string | null, matched: boolean, ended?: OutboxReply[]): void {
    const { reply } = verdict;
    const record = this.#offers.get(reply);
    this.#offers.delete(reply);
    this.#deps.observed(verdict, id, matched);
    if (record === undefined) return;
    record.state = { kind: "done", outcome: verdict.kind };
    if (verdict.kind !== "unheard") return;
    if (verdict.why === "call-ended") {
      this.#ended(record, ended);
    } else if (verdict.why === "append-rejected") {
      record.reply = { ...reply, rejectionCode: verdict.code };
      const cued = this.#deps.cued(reply);
      if (cued && !reply.reoffer && reply.originalAppendId === this.latestAppendId) {
        const refused = record.reply;
        // Settlement can synchronously recover this reply, so reserve its one report first.
        record.reply = { ...refused, failureReported: true };
        this.#wait(record, "standby-refusal");
        this.#deps.unheard(refused, verdict.why);
      } else if (cued || reply.reoffer) this.#deps.unheard(record.reply, verdict.why);
      else this.#retryWhenFree(record, "refused");
    } else if (reply.reoffer) this.#deps.unheard(reply, verdict.why);
    else this.#retryWhenFree(record, verdict.why === "cut" ? "cut" : "unheard");
  }

  #ended(record: OutboxReply, ended: OutboxReply[] | undefined): void {
    const reported = this.#deps.cued(record.reply);
    this.#deps.unheard(record.reply, "call-ended");
    if (reported) record.reply = { ...record.reply, failureReported: true };
    ended?.push(record);
    this.#endedByDrop?.push(record);
  }

  #retryWhenFree(record: OutboxReply, reason: ReofferReason): void {
    if (this.blocked) this.#wait(record, reason);
    else this.#retry(record, reason);
  }

  #retry(record: OutboxReply, reason: ReofferReason): void {
    record.state = { kind: "done", outcome: "unheard" };
    this.#deps.reoffer(record, reason);
  }

  #send(record: OutboxReply, held = false): boolean {
    if (this.#deps.send(record)) {
      this.#settle(record, { kind: "sent" });
      return true;
    }
    if (held) this.#drop(record, "no-live-call");
    else record.state = { kind: "done", outcome: "dropped" };
    return false;
  }

  #drop(record: OutboxReply, reason: Extract<HeldSayFate, { kind: "dropped" }>["reason"]): void {
    record.state = { kind: "done", outcome: "dropped" };
    this.#deps.dropped(record, reason);
    this.#settle(record, { kind: "dropped", reason });
  }

  #settle(record: OutboxReply, fate: HeldSayFate): void {
    const settled = record.settled;
    record.settled = undefined;
    settled?.(fate);
  }

  #wait(record: OutboxReply, reason: WaitingReason): void {
    record.state = { kind: "waiting", reason };
    this.#waiting.push(record);
  }

  #takeWaiting(reason: WaitingReason): OutboxReply[] {
    return this.#drain((_record, candidate) => candidate === reason);
  }

  #drain(take: (record: OutboxReply, reason: WaitingReason) => boolean): OutboxReply[] {
    const selected: OutboxReply[] = [];
    this.#waiting = this.#waiting.filter((record) => {
      if (record.state.kind !== "waiting" || !take(record, record.state.reason)) return true;
      selected.push(record);
      return false;
    });
    return selected;
  }
}
