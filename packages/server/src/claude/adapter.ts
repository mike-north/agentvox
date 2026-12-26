/**
 * The Claude Code adapter: the bridge's {@link AgentAdapter} for one bound Claude Code session,
 * and the only place that knows how Claude Code is reached and how it reports back.
 *
 * Responsible for:
 *  - Delivery policy and voice wording belong to this adapter; the router applies the resulting
 *    dispositions to its ledger. Delivery: A spoken request is wrapped in its envelope (`envelope.ts`) here and nowhere else,
 *    then offered to the session's own plugin (`request-handoff.ts`). A listing-bound session may
 *    instead use its inbox (`inbox.ts`) when no plugin polls. A self-reported session uses only
 *    its plugin so a changed session id is checked at submission. An offer can be withdrawn until
 *    claimed; a claim rejected for an id change can be offered once to its confirmed successor.
 *  - Translation. Hook payloads (already normalized to {@link ClaudeEvent} by `hooks-receiver.ts`),
 *    and the plugin's claim-leg reports become data-only {@link AgentEvent}s. `say` calls are
 *    session-filtered before a synchronous voice handoff reports their actual outcome. Claude
 *    Code's own names (hook kinds, notification types) stay here and in the event log.
 *  - Permission holds. A held PermissionRequest's callback is kept here by its id and released
 *    through {@link answerPermission}; nothing carrying a callback leaves the adapter. Claude Code
 *    does not close a held hook when the user answers its terminal dialog first, so a hold is also
 *    let go (and reported withdrawn) once Claude Code shows it no longer waits: the call it was
 *    for ran (a PostToolUse with the same call key), or the turn ended.
 *  - The session's description: who it is (adopting an id from the first hook when binding did
 *    not know it), whether it is still running, and whether its hooks have been heard.
 *  - Following the session. A Claude Code session can outlive its process: `claude --resume`
 *    runs the same session id in a new process with a new inbox socket. When the bound socket
 *    goes away, or a hook arrives from the bound session while its socket is lost or discovery is
 *    pending, the session is looked up again by id. Recovery evidence survives pending discovery;
 *    only that same session's new socket can be adopted, and newer positive presence is retained.
 *
 * Not responsible for what any of it means for the call: the delegation router decides that from
 * the events, and the composition root (`server.ts`) owns the HTTP routes and hands their input in.
 *
 * Invariants:
 *  - Only the bound session's traffic produces events; a hook, claim or report from any other
 *    session is ignored (the routes still acknowledge it, as they always have).
 *  - A request is never handed out after it was withdrawn or the adapter closed; a second offer
 *    requires the first claimant to report that it did not submit the request.
 *  - A held permission is answered at most once; closing answers every hold still open with no
 *    decision, so Claude Code's own terminal dialog decides it. A hold outlives neither the call
 *    it was for nor the turn it was asked in.
 *  - Nothing is emitted after {@link close}.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("The agent contract")
 * @see ../../../../docs/superpowers/specs/2026-11-02-idle-session-delivery.md (the claim leg)
 * @see https://code.claude.com/docs/en/hooks
 */
import { nativeTimer, unrefTimer, type CancelTimer } from "../util/timers.js";
import { truncate } from "../util/text.js";
import { optional } from "../util/optional.js";
import { randomUUID } from "node:crypto";
import { resolve as resolvePath } from "node:path";
import { SAY_NOT_BOUND_SESSION_OUTCOME } from "@agtvox/contracts";
import type {
  AgentDescription,
  AgentEvent,
  ContextFallbackReason,
  DelegatedRequest,
  ExchangeLine,
  PermissionDecision,
  RequestDelivered,
  RequestDropped,
  SayOutcome,
  SpokenRequest,
} from "@agtvox/contracts";
import { Listeners, type AgentAdapter, type AgentEventSource } from "../bridge/agent-adapter.js";
import type { SayCall } from "../http/api.js";
import type { EmitInput, EventKind, EventSink } from "../observability/events.js";
import type { BoundSession, InterruptCapability } from "./bound-session.js";
import { renderActSignal, renderContextRow, renderDelegationEnvelope } from "./envelope.js";
import type { ClaudeEvent } from "./events.js";
import { postToSession, type PostResult } from "./inbox.js";
import { sendEscape } from "./interrupt.js";
import { claudeDeliveryPolicy } from "./delivery-policy.js";
import { claudePhrasebook } from "./phrasebook.js";
import { RequestHandoff } from "./request-handoff.js";
import { watchSessionPresence } from "./session-presence.js";

/** The platform name this adapter describes itself with, as the bridge state shows it. */
export const CLAUDE_CODE_PLATFORM = "claude-code";

/** Claude Code's notification type for "waiting for the user's input": its turn is over. */
const IDLE_NOTIFICATION = "idle_prompt";
/** Claude Code's notification type for a permission prompt shown in its terminal. */
const PERMISSION_NOTIFICATION = "permission_prompt";

/** The seams the adapter reaches Claude Code through; each defaults to the real system. */
export interface ClaudeCodeAdapterDeps {
  /** The session this adapter is bound to, as binding resolved it. */
  readonly session: BoundSession;
  /** Reported sessions accept requests only through their own plugin. */
  readonly moduleReported?: boolean;
  /** Writes one user message, ending transport observation when the adapter's signal aborts. */
  readonly postToInbox?: (session: BoundSession, text: string, signal: AbortSignal) => Promise<PostResult>;
  /** Holds requests for the session's plugin to claim; a fresh one when omitted. */
  readonly handoff?: RequestHandoff;
  /** Sends Escape through the session's interrupt capability; true when it was sent. */
  readonly sendInterrupt?: (capability: InterruptCapability) => Promise<boolean>;
  /**
   * Watches whether the session at `socketPath` is still running, calling `onChange` with each
   * new answer (the first compared against reachable); returns a function that stops the watch.
   */
  readonly watchPresence?: (socketPath: string, onChange: (reachable: boolean) => void) => () => void;
  /**
   * Looks the session with this id up again: the session as it runs now, perhaps in a new process
   * with a new inbox socket, or null when it runs nowhere. Absent, a session that lost its socket
   * is never followed.
   */
  readonly relocate?: (sessionId: string) => Promise<BoundSession | null>;
  readonly now?: () => number;
  /** Where the adapter records what it did, with Claude Code's own names kept in the data. */
  readonly emit?: EventSink;
  /** The name the current call gives its user (null: none), for the request envelope. */
  readonly userName: () => string | null;
  /** The live call's reply token (null: no call is live), for the envelope's last line. Never logged. */
  readonly replyToken?: () => string | null;
  /**
   * The spoken request the session's activity belongs to right now (the current turn's most
   * recently taken-up request), if any, so a log entry the adapter records about that activity (a
   * `say` arriving, a notification) names the request it concerns.
   */
  readonly requestInScope?: () => string | null;
}

/** A row addressed to one session, with an identity unique across bindings. */
export interface ContextRow {
  readonly id: string;
  readonly text: string;
}

/** A claimed row remains pending until its receipt or deadline. */
interface PendingRow {
  readonly sessionId: string;
  readonly row: ContextRow;
  readonly resolve: (stored: boolean) => void;
  readonly cancelTimer: CancelTimer;
  claimed: boolean;
}

/** A plugin must have polled recently enough to accept a context row. */
const ATTACH_WINDOW_MS = 4_000;
/** A request falls back when a stored-row receipt has not arrived in time. */
const RECEIPT_TIMEOUT_MS = 3_000;

/** Holds context rows for a single adapter's bound session. */
export class ContextHandoff {
  readonly #timeoutMs: number;
  readonly #now: () => number;
  readonly #pending = new Map<string, PendingRow>();
  #attachment: { readonly sessionId: string; readonly at: number; readonly compatible: boolean } | null = null;
  #closed = false;

  constructor(options: { readonly timeoutMs?: number; readonly now?: () => number } = {}) {
    this.#timeoutMs = options.timeoutMs ?? RECEIPT_TIMEOUT_MS;
    this.#now = options.now ?? (() => Date.now());
  }

  /** Whether this session recently confirmed that every attached surface is compatible. */
  isCompatible(sessionId: string): boolean {
    const attached = this.#attachment;
    return !this.#closed && attached?.sessionId === sessionId && attached.compatible && this.#now() - attached.at <= ATTACH_WINDOW_MS;
  }

  /** Offers a row only to a recently observed compatible plugin. */
  offer(sessionId: string, id: string, text: string): Promise<boolean> {
    if (this.#pending.has(id) || !this.isCompatible(sessionId)) return Promise.resolve(false);
    return new Promise((resolve) => {
      const cancelTimer = nativeTimer(() => { this.#settle(id, false); }, this.#timeoutMs);
      this.#pending.set(id, { sessionId, row: { id, text }, resolve, cancelTimer, claimed: false });
    });
  }

  /** Records compatibility and gives this session its oldest unclaimed row. */
  claim(sessionId: string, compatible: boolean): ContextRow | null {
    if (this.#closed) return null;
    this.#attachment = { sessionId, at: this.#now(), compatible };
    if (!compatible) {
      for (const [id, pending] of this.#pending) if (pending.sessionId === sessionId && !pending.claimed) this.#settle(id, false);
      return null;
    }
    for (const pending of this.#pending.values()) {
      if (pending.sessionId === sessionId && !pending.claimed) {
        pending.claimed = true;
        return pending.row;
      }
    }
    return null;
  }

  /** Accepts a receipt only for a row this session actually claimed. */
  ack(sessionId: string, id: string, stored: boolean): boolean {
    const pending = this.#pending.get(id);
    if (this.#closed || pending?.sessionId !== sessionId || !pending.claimed) return false;
    this.#settle(id, stored);
    return true;
  }

  /** Invalidates every pending and in-flight row at the binding boundary. */
  close(): void {
    this.#closed = true;
    this.#attachment = null;
    for (const id of this.#pending.keys()) this.#settle(id, false);
  }

  #settle(id: string, stored: boolean): void {
    const pending = this.#pending.get(id);
    if (pending === undefined) return;
    pending.cancelTimer();
    this.#pending.delete(id);
    pending.resolve(stored);
  }
}

export class ClaudeCodeAdapter implements AgentAdapter {
  readonly #deps: ClaudeCodeAdapterDeps;
  readonly #handoff: RequestHandoff;
  /** Context claims and receipts belong only to this adapter's binding. */
  #context = new ContextHandoff();
  /** Acknowledged rows for this binding, so the plugin can verify them before submitting. */
  readonly #storedContext = new Map<number, ContextRow>();
  readonly #listeners = new Listeners<AgentEvent>();
  /** The bound session, with its id adopted from the first hook when binding did not know it. */
  #session: BoundSession;
  #reachable = true;
  /** Whether a hook from the bound session has arrived since binding. */
  #activitySeen = false;
  #closed = false;
  /** Every in-flight inbox connection belongs to this binding and ends when it closes. */
  readonly #inboxPosts = new AbortController();
  /** When each request still held for the plugin was offered, so the log can say how long a claim took. */
  readonly #offeredAt = new Map<string, number>();
  /**
   * Held PermissionRequest responses by permission id, each answerable once, with the call key of
   * the tool call each is for.
   */
  readonly #holds = new Map<string, {
    readonly resolve: (decision: PermissionDecision) => void;
    readonly callKey: string;
    readonly sessionId: string;
  }>();
  /** Tool keys stay in memory only, to associate a terminal outcome with its permission. */
  readonly #terminalPermissions = new Map<string, string>();
  /** Stops watching the inbox socket the session is reached through now. */
  #stopPresence: () => void;
  /** The lookup in flight that may move the session to a new socket; one at a time. */
  #relocating: Promise<void> | null = null;
  /**
   * Latest evidence from the current socket watch. Published reachability stays optimistic during
   * discovery, so it cannot also stand for whether that socket has reported a loss or recovery.
   */
  #socketReachable = true;
  /** A bound hook or socket loss heard during lookup requires another lookup after it settles. */
  #followAgain = false;
  /** The plugin is the authority for delivery after a session has reported itself. */
  #claimRequired: boolean;
  #confirmed = true;
  /** Invalidates asynchronous adoption whenever a newer report or retirement arrives. */
  #sessionGeneration = 0;
  #confirmationRequested: number | null = null;
  readonly #offers = new Map<string, { request: DelegatedRequest; claimedBy: string | null; claimGeneration: number | null; mismatch: boolean; reoffered: boolean }>();
  /** Plain messages need a confirmed submission before their caller can say they were queued. */
  readonly #messages = new Map<string, { resolve: () => void; reject: (error: Error) => void; cancelTimer: CancelTimer }>();

  constructor(deps: ClaudeCodeAdapterDeps) {
    this.#deps = deps;
    this.#claimRequired = deps.moduleReported === true;
    this.#session = deps.session;
    this.#handoff = deps.handoff ?? new RequestHandoff({ now: () => this.#now() });
    this.#stopPresence = this.#watchPresence(deps.session.socketPath);
  }

  /** The bound session as the adapter knows it now; its id may have been adopted since binding. */
  get session(): BoundSession {
    return this.#session;
  }

  get events(): AgentEventSource {
    return this.#listeners;
  }

  describe(): AgentDescription {
    const session = this.#session;
    return {
      platform: CLAUDE_CODE_PLATFORM,
      session: {
        id: session.sessionId,
        label: session.label,
        cwd: session.cwd,
        reachable: this.#reachable,
        activitySeen: this.#activitySeen,
      },
      capabilities: { interrupt: session.interrupt.kind !== "none", permissionsByVoice: true },
    };
  }

  readonly phrases = claudePhrasebook;
  readonly deliveryPolicy = claudeDeliveryPolicy({
    claimRequired: () => this.#claimRequired,
    withdraw: (id) => this.withdraw(id),
    pending: () => new Set([...this.#offeredAt.keys(), ...this.#offers.keys()]),
    retire: (id) => {
      const withdrawn = this.#handoff.withdraw(id) || this.#offers.get(id)?.mismatch === true;
      this.#offers.delete(id);
      this.#offeredAt.delete(id);
      return withdrawn;
    },
  });
  readonly context = (sequence: number, exchange: readonly ExchangeLine[]): Promise<boolean> =>
    this.postContext(sequence, exchange);

  // ---------------------------------------------------------------- the bridge asks

  /** Offers a context row to this session's compatible plugin. */
  postContext(sequence: number, exchange: readonly ExchangeLine[]): Promise<boolean> {
    const sessionId = this.#session.sessionId;
    if (this.#closed || !this.#confirmed || sessionId === null) return Promise.resolve(false);
    const row = { id: randomUUID(), text: renderContextRow(sequence, exchange, this.#deps.userName()) };
    return this.#context.offer(sessionId, row.id, row.text).then((stored) => {
      if (!stored || this.#closed || !this.#confirmed || this.#session.sessionId !== sessionId) return false;
      this.#storedContext.set(sequence, row);
      while (this.#storedContext.size > 4_000) {
        const oldest = this.#storedContext.keys().next().value;
        if (oldest === undefined) break;
        this.#storedContext.delete(oldest);
      }
      return true;
    });
  }

  async post(request: DelegatedRequest): Promise<void> {
    if (this.#closed) throw new Error("the Claude Code adapter is closed");
    const sessionId = this.#session.sessionId;
    const pluginAttached = sessionId !== null && this.#handoff.isAttached(sessionId);
    const rows = request.context?.required.flatMap((sequence) => {
      const row = this.#storedContext.get(sequence);
      return row === undefined ? [] : [row];
    }) ?? [];
    const canSignal = pluginAttached && this.#context.isCompatible(sessionId) && rows.length === request.context?.required.length && rows.length > 0;
    if (request.context !== undefined && !canSignal) {
      this.#emit({ level: "debug", src: "bridge", kind: "request.context-fallback", msg: "request carries conversation because context delivery is unavailable", ids: { request: request.id }, data: { reason: "plugin" } });
    }
    const fallback = renderDelegationEnvelope(request.id, request.exchange, this.#deps.userName(), this.#deps.replyToken?.() ?? null, request.continues);
    const envelope: SpokenRequest = {
      id: request.id,
      text: request.context === undefined || !canSignal
        ? fallback
        : renderActSignal(request.id, request.context.first, request.context.last, this.#deps.userName(), this.#deps.replyToken?.() ?? null, request.continues),
      ...(canSignal ? { context: { rows, fallback } } : {}),
    };
    if (sessionId !== null && (this.#claimRequired || pluginAttached)) {
      if (this.#claimRequired) this.#offers.set(request.id, { request, claimedBy: null, claimGeneration: null, mismatch: false, reoffered: false });
      this.#handoff.offer(envelope);
      this.#offeredAt.set(request.id, this.#now());
      const waiting = this.#handoff.pendingCount;
      this.#emit({
        level: "info",
        src: "bridge",
        kind: "request.offered",
        msg: `offered to the session's plugin (${String(waiting)} waiting to be claimed)`,
        ids: { request: request.id },
        data: { waiting },
      });
      return;
    }
    await this.#postToInbox(envelope.text, { request: request.id });
    this.#emit({
      level: "info",
      src: "bridge",
      kind: "request.posted",
      msg: "posted to the inbox socket (no plugin polling)",
      ids: { request: request.id },
      data: {},
    });
  }

  async postMessage(text: string): Promise<void> {
    if (this.#closed) throw new Error("the Claude Code adapter is closed");
    if (this.#claimRequired) {
      const id = `message-${randomUUID()}`;
      return new Promise<void>((resolve, reject) => {
        const cancelTimer = unrefTimer(() => { this.#finishMessage(id, "The stop message was not confirmed in time."); }, 10_000);
        this.#messages.set(id, { resolve, reject, cancelTimer });
        this.#handoff.offer({ id, text });
      });
    }
    await this.#postToInbox(text, null);
  }

  withdraw(requestId: string): boolean {
    const offeredAt = this.#offeredAt.get(requestId);
    const offer = this.#offers.get(requestId);
    // A mismatch is a claim the host explicitly handed back without submitting it.
    const withdrawn = this.#handoff.withdraw(requestId) || offer?.mismatch === true;
    if (!withdrawn) return false;
    this.#offeredAt.delete(requestId);
    this.#offers.delete(requestId);
    const unclaimedMs = offeredAt === undefined ? null : this.#now() - offeredAt;
    this.#emit({
      level: "info",
      src: "bridge",
      kind: "request.withdrawn",
      msg: `withdrawn before any claim${unclaimedMs === null ? "" : ` after ${String(unclaimedMs)} ms unclaimed`}`,
      ids: { request: requestId },
      data: { unclaimedMs },
    });
    return true;
  }

  /** Forget recovery rights once the router has ended delivery; host-owned prompts may still run. */
  stopFollowing(requestId: string): void {
    this.#handoff.withdraw(requestId);
    this.#offers.delete(requestId);
    this.#offeredAt.delete(requestId);
  }

  interrupt(): Promise<boolean> {
    if (this.#closed) return Promise.resolve(false);
    return (this.#deps.sendInterrupt ?? sendEscape)(this.#session.interrupt);
  }

  answerPermission(id: string, decision: PermissionDecision): boolean {
    const hold = this.#holds.get(id);
    if (hold === undefined) return false;
    this.#holds.delete(id);
    if (decision.behavior !== "passthrough") this.#terminalPermissions.delete(id);
    hold.resolve(decision);
    return true;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#inboxPosts.abort(new Error("The session closed before the inbox post finished."));
    this.#stopPresence();
    this.#listeners.clear();
    for (const id of this.#messages.keys()) this.#finishMessage(id, "The session closed before the message was confirmed.");
    this.#offers.clear();
    this.#offeredAt.clear();
    this.#handoff.clear();
    this.#context.close();
    this.#storedContext.clear();
    for (const id of [...this.#holds.keys()]) this.answerPermission(id, { behavior: "passthrough" });
    this.#terminalPermissions.clear();
  }

  /** A fresh private report may reconfirm the same conversation after a resume. */
  sessionReported(): void {
    this.#confirmationRequested = ++this.#sessionGeneration;
    this.#followSession();
  }

  /** A clearing session cannot claim again until its replacement identifies itself. */
  retireSession(): void {
    this.#sessionGeneration += 1;
    this.#confirmationRequested = null;
    this.#confirmed = false;
    this.#invalidateContext();
    for (const id of this.#messages.keys()) this.#finishMessage(id, "The session changed before the message was confirmed.");
  }

  /** Follow a clear on the same process, retaining only requests not proven submitted. */
  followClearedSession(session: BoundSession): void {
    this.#sessionGeneration += 1;
    this.#confirmationRequested = null;
    this.#invalidateContext();
    for (const id of this.#messages.keys()) this.#finishMessage(id, "The session changed before the message was confirmed.");
    // The successor's hooks cannot settle permission records from the retired conversation.
    if (this.#session.sessionId !== session.sessionId) {
      for (const id of this.#holds.keys()) this.#releaseHold(id);
      this.#terminalPermissions.clear();
    }
    this.#session = session;
    this.#claimRequired = true;
    this.#confirmed = true;
    this.#socketReachable = true;
    this.#activitySeen = false;
    for (const [id, offer] of this.#offers) {
      if (offer.claimedBy === null || offer.mismatch) this.#reoffer(id, offer);
    }
    this.#changed();
  }

  /** Context receipts describe one conversation and cannot follow it through a clear. */
  #invalidateContext(): void {
    this.#context.close();
    this.#context = new ContextHandoff();
    this.#storedContext.clear();
  }

  #reoffer(id: string, offer: { request: DelegatedRequest; claimedBy: string | null; claimGeneration: number | null; mismatch: boolean; reoffered: boolean }): void {
    if (offer.reoffered && offer.mismatch) return;
    const freshAttempt = offer.mismatch;
    if (freshAttempt) offer.reoffered = true;
    offer.mismatch = false;
    offer.claimedBy = null;
    offer.claimGeneration = null;
    if (freshAttempt) this.#offeredAt.set(id, this.#now());
    this.#handoff.offer({ id, text: renderDelegationEnvelope(id, offer.request.exchange, this.#deps.userName(), this.#deps.replyToken?.() ?? null, offer.request.continues) });
    if (freshAttempt) {
      this.#emit({ level: "info", src: "bridge", kind: "request.reoffered", msg: "the previous claim was not submitted; offered anew", ids: { request: id }, data: {} });
      this.#publish({ kind: "request.reoffered", requestId: id });
    }
  }

  /** A mismatch proves the old claim was never submitted and can be offered once to the new id. */
  sessionChanged(report: RequestDropped): boolean {
    if (this.#messages.has(report.requestId)) {
      this.#finishMessage(report.requestId, "The session changed before the message was confirmed.");
      return true;
    }
    const offer = this.#offers.get(report.requestId);
    if (offer?.claimedBy !== report.sessionId || offer.reoffered) return false;
    offer.mismatch = true;
    if (this.#confirmed && this.#confirmationRequested === null && (this.#session.sessionId !== report.sessionId || offer.claimGeneration !== this.#sessionGeneration)) this.#reoffer(report.requestId, offer);
    else this.#confirmed = false;
    return true;
  }

  /** Settle a plain message once, withdrawing any offer that has not been claimed. */
  #finishMessage(id: string, error: string | null): void {
    const message = this.#messages.get(id);
    if (message === undefined) return;
    this.#messages.delete(id);
    message.cancelTimer();
    this.#handoff.withdraw(id);
    if (error === null) message.resolve();
    else message.reject(new Error(error));
  }

  // ---------------------------------------------------------------- Claude Code reports

  /** Only the bound session can claim its context. */
  claimContext(sessionId: string, compatible: boolean): ContextRow | null {
    if (!this.#isBoundStrict(sessionId)) return null;
    return this.#context.claim(sessionId, compatible);
  }

  /** Only a claimed row in this binding can be acknowledged. */
  contextReceipt(sessionId: string, id: string, stored: boolean): boolean {
    return this.#isBoundStrict(sessionId) && this.#context.ack(sessionId, id, stored);
  }

  /** Reports a full request selected by the bound plugin after context verification. */
  contextFallback(sessionId: string, requestId: string, reason: ContextFallbackReason): boolean {
    if (!this.#isBoundStrict(sessionId)) return false;
    this.#emit({ level: "debug", src: "bridge", kind: "request.context-fallback", msg: `session used the full request: ${reason}`, ids: { request: requestId }, data: { reason } });
    return true;
  }

  /**
   * Whether a hook from `sessionId` (reporting working directory `cwd`, null when absent) comes
   * from the bound session. Hooks fire in every session where the plugin is enabled; only the
   * bound one counts. When binding did not learn the session's id (the `/voice` launch path when
   * the `claude agents` lookup failed), the first session to report in from exactly the bound
   * working directory is adopted, not one nested inside it, since other sessions commonly run in
   * worktrees inside the repository. With no bound directory either, the first session is adopted.
   */
  isBoundSession(sessionId: string, cwd: string | null): boolean {
    if (this.#closed || !this.#confirmed) return false;
    const session = this.#session;
    if (session.sessionId === null) {
      if (session.cwd !== null && (cwd === null || resolvePath(cwd) !== resolvePath(session.cwd))) return false;
      this.#session = { ...session, sessionId };
      this.#emit({
        level: "info",
        src: "bridge",
        kind: "session.adopted",
        msg: `adopted session id ${sessionId} from first hook`,
        ids: { session: sessionId },
        data: {},
      });
      this.#activitySeen = true;
      this.#changed();
    }
    const matches = this.#session.sessionId === sessionId;
    // A matching hook is newer recovery evidence, even when discovery has not published the loss
    // yet or this very hook supplied the previously unknown session id.
    if (matches && (!this.#socketReachable || !this.#reachable || this.#relocating !== null)) this.#followSession();
    if (matches && !this.#activitySeen) {
      this.#activitySeen = true;
      this.#emit({
        level: "info",
        src: "bridge",
        kind: "session.first-hook",
        msg: `first hook from the bound session ${sessionId}`,
        ids: { session: sessionId },
        data: {},
      });
      this.#changed();
    }
    return matches;
  }

  /** Translates current-session hooks and settles withdrawals for previously accepted holds. */
  acceptHookEvent(event: ClaudeEvent): void {
    if (this.#closed) return;
    // A withdrawal settles an already accepted hold, even after its session stops being current.
    if (event.kind === "permission_withdrawn") {
      if (this.#holds.get(event.requestId)?.sessionId !== event.sessionId) return;
      this.#holds.delete(event.requestId);
      this.#publish({ kind: "permission.withdrawn", id: event.requestId,
        ...(event.terminalPrompt === true ? { terminalPrompt: true } : {}) });
      return;
    }
    if (!this.#confirmed || event.sessionId !== this.#session.sessionId) return;
    switch (event.kind) {
      case "stop":
        // Nothing asked in the turn still waits for an answer once it is over.
        for (const id of [...this.#holds.keys()]) this.#releaseHold(id);
        for (const id of this.#terminalPermissions.keys()) this.#terminalOutcome(id, "not-run");
        this.#publish({ kind: "turn.finished", finalText: event.lastAssistantMessage });
        return;
      case "tool_used": {
        // The call ran, so its permission was answered in the terminal: stop waiting for a voice.
        const held = [...this.#holds].find(([, hold]) => hold.callKey === event.callKey);
        if (held !== undefined) this.#releaseHold(held[0]);
        const terminal = event.bySubagent ? undefined : [...this.#terminalPermissions].find(([, key]) => key === event.callKey);
        if (terminal !== undefined) this.#terminalOutcome(terminal[0], "approved");
        this.#publish({ kind: "tool.used", toolName: event.toolName, summary: event.summary, bySubagent: event.bySubagent });
        return;
      }
      case "prompt_submitted":
        if (event.requestId !== null) this.#offers.delete(event.requestId);
        this.#publish({ kind: "turn.started", requestId: event.requestId,
          ...(event.userPrompt === undefined ? {} : { userPrompt: event.userPrompt }),
          ...(event.userCommand === undefined ? {} : { userCommand: event.userCommand }) });
        return;
      case "permission_request":
        // Held before it is announced, so a listener may answer it while it is being emitted.
        this.#terminalPermissions.set(event.requestId, event.callKey);
        this.#emit({ level: "debug", src: "hooks", kind: "permission.observed", msg: "session permission observed", ids: { permission: event.requestId }, data: {} });
        this.#holds.set(event.requestId, { resolve: event.resolve, callKey: event.callKey, sessionId: event.sessionId });
        this.#publish({
          kind: "permission.requested",
          id: event.requestId,
          toolName: event.toolName,
          description: event.description,
        });
        return;
      case "notification":
        this.#onNotification(event.notificationType, event.message);
        return;
      case "request_received":
        this.#offers.delete(event.requestId);
        this.#publish({ kind: "request.taken-up", requestId: event.requestId });
        return;
      case "request_dropped":
        this.#publish({ kind: "request.dropped", requestId: event.requestId, reason: event.reason });
        return;
    }
  }

  /**
   * The session's plugin polls for its next request. Hands the bound session the oldest request
   * waiting, or null; a session that is not the bound one (or any session while the bound id is
   * unknown: a claimer must prove it is the bound session, never be adopted) gets null and takes
   * nothing. Logs the plugin attaching (its first poll after a gap) and each claim with how long
   * the request waited; polls that find nothing are not logged, since the plugin polls every second.
   */
  claim(sessionId: string): SpokenRequest | null {
    if (this.#closed || !this.#confirmed || this.#session.sessionId !== sessionId) return null;
    const wasAttached = this.#handoff.isAttached(sessionId);
    const request = this.#handoff.claim(sessionId);
    if (!wasAttached) {
      this.#emit({
        level: "info",
        src: "bridge",
        kind: "request.plugin-attached",
        msg: `the plugin in session ${sessionId} is polling for spoken requests`,
        ids: { session: sessionId },
        data: {},
      });
    }
    if (request !== null) {
      const offer = this.#offers.get(request.id);
      if (offer !== undefined) { offer.claimedBy = sessionId; offer.claimGeneration = this.#sessionGeneration; }
      const offeredAt = this.#offeredAt.get(request.id);
      this.#offeredAt.delete(request.id);
      const waitedMs = offeredAt === undefined ? null : this.#now() - offeredAt;
      this.#emit({
        level: "info",
        src: "bridge",
        kind: "request.claimed",
        msg: `claimed by the session's plugin${waitedMs === null ? "" : ` ${String(waitedMs)} ms after it was offered`}`,
        ids: { request: request.id, session: sessionId },
        data: { waitedMs },
      });
    }
    return request;
  }

  /**
   * The plugin reports a claimed request entered the session as a user turn. False when the
   * report is not from the bound session (a stale plugin), which the route refuses.
   */
  delivered(report: RequestDelivered): boolean {
    if (!this.#isBoundStrict(report.sessionId)) return false;
    if (this.#messages.has(report.requestId)) { this.#finishMessage(report.requestId, null); return true; }
    this.#offers.delete(report.requestId);
    this.acceptHookEvent({ kind: "request_received", sessionId: report.sessionId, requestId: report.requestId });
    return true;
  }

  /** The plugin reports the session refused a claimed request; false as for {@link delivered}. */
  dropped(report: RequestDropped): boolean {
    if (!this.#isBoundStrict(report.sessionId)) return false;
    if (this.#messages.has(report.requestId)) { this.#finishMessage(report.requestId, "The session refused the stop message."); return true; }
    this.#offers.delete(report.requestId);
    this.acceptHookEvent({
      kind: "request_dropped",
      sessionId: report.sessionId,
      requestId: report.requestId,
      reason: report.reason,
    });
    return true;
  }

  /**
   * Filters a `say` by session, then reports what the router's handoff did with it (`deliver`):
   * spoken now, held behind a permission question, refused, or not taken by any live call.
   * Session identity alone never proves the text was sent. A call naming any other session is
   * not spoken. One naming no session (`vox say` run where Claude Code set no session id) is
   * eligible, as is any call while the bound id is still unknown: there is nothing to compare
   * against, and a `say` carries no working directory to adopt an id by, so it never adopts one.
   */
  acceptSay(call: SayCall, deliver: () => SayOutcome): SayOutcome {
    const boundId = this.#session.sessionId;
    const speaksForBound = !this.#closed && this.#confirmed && (call.sessionId === null || boundId === null || boundId === call.sessionId);
    const outcome: SayOutcome = speaksForBound ? deliver() : SAY_NOT_BOUND_SESSION_OUTCOME;
    this.#emit(sayReceivedEvent(call, outcome, speaksForBound ? (this.#deps.requestInScope?.() ?? null) : null));
    return outcome;
  }

  // ---------------------------------------------------------------- helpers

  /**
   * Lets go of hold `id`, which Claude Code no longer waits on: its hook is answered with no
   * decision (Claude Code has moved on and ignores it) and the hold is reported withdrawn.
   */
  #releaseHold(id: string): void {
    if (!this.answerPermission(id, { behavior: "passthrough" })) return;
    this.#publish({ kind: "permission.withdrawn", id });
  }

  /** Records the available terminal evidence without persisting the tool key or input. */
  #terminalOutcome(id: string, outcome: "approved" | "not-run"): void {
    this.#terminalPermissions.delete(id);
    this.#emit({ level: "debug", src: "hooks", kind: "permission.terminal-outcome", msg: "terminal permission outcome observed", ids: { permission: id }, data: { outcome } });
  }

  #onNotification(type: string, message: string): void {
    const request = this.#deps.requestInScope?.() ?? null;
    this.#emit({
      level: "info",
      src: "bridge",
      kind: "agent.notification",
      msg: `notification ${type}: ${truncate(message, 120)}`,
      ids: optional({ request }, true),
      data: { type },
    });
    if (type === IDLE_NOTIFICATION) this.#publish({ kind: "agent.idle", reason: message });
    else if (type === PERMISSION_NOTIFICATION) this.#publish({ kind: "agent.notice", category: "permission", message });
    else this.#publish({ kind: "agent.notice", category: "other", message });
  }

  #watchPresence(socketPath: string): () => void {
    const watch = this.#deps.watchPresence ?? ((path, onChange) => watchSessionPresence(path, onChange));
    return watch(socketPath, (reachable) => {
      this.#onPresence(reachable);
    });
  }

  #onPresence(reachable: boolean): void {
    if (this.#closed) return;
    this.#socketReachable = reachable;
    if (reachable) {
      // The watched socket itself recovered; no queued discovery is needed to find it.
      this.#followAgain = false;
      this.#setReachable(true);
    } else this.#followSession();
  }

  /**
   * Looks the session up again by id and, when it runs in a new process, reaches it there;
   * otherwise records it unreachable unless the watched socket has since recovered. Signals
   * received during discovery coalesce into one follow-up lookup, never concurrent discovery.
   */
  #followSession(): void {
    if (this.#closed) return;
    if (this.#relocating !== null) {
      this.#followAgain = true;
      return;
    }
    if (this.#session.sessionId === null || this.#deps.relocate === undefined) {
      // Without a follow path, socket loss ends reachability even while a conversation is unconfirmed.
      this.#setReachable(false);
      return;
    }
    const generation = this.#sessionGeneration;
    this.#relocating = this.#relocate(generation)
      .then((moved) => {
        // Retirement alone leaves a successor uncertain. Settled discovery plus a missing
        // socket establishes loss even while the old conversation awaits a successor report.
        const lost = moved === false || moved === "absent";
        if (generation === this.#sessionGeneration && lost && (this.#confirmed || moved === "absent") && !this.#socketReachable) this.#setReachable(false);
      })
      .finally(() => {
        this.#relocating = null;
        if (this.#followAgain) {
          this.#followAgain = false;
          this.#followSession();
        }
      });
  }

  /**
   * True after adoption or reconfirmation; `absent` only after a successful lookup found no
   * conversation. False also covers failed discovery, which cannot prove a retired queue lost.
   */
  async #relocate(generation: number): Promise<boolean | "absent"> {
    const { sessionId, socketPath } = this.#session;
    const lookUp = this.#deps.relocate;
    if (sessionId === null || lookUp === undefined) return false;
    let found: BoundSession | null;
    try {
      found = await lookUp(sessionId);
    } catch {
      return false;
    }
    if (this.#closed || this.#sessionGeneration !== generation || this.#session.sessionId !== sessionId) return false;
    if (found === null) return "absent";
    if (found.sessionId !== sessionId) return false;
    const reconfirmed = this.#confirmationRequested === generation && !this.#confirmed;
    if (this.#confirmationRequested === generation) {
      this.#confirmationRequested = null;
      this.#confirmed = true;
      for (const [id, offer] of this.#offers) if (offer.mismatch) this.#reoffer(id, offer);
    }
    if (found.socketPath === socketPath) {
      // A fresh report can refresh the credential without changing the conversation's inbox.
      this.#session = { ...this.#session, token: found.token, interrupt: found.interrupt };
      if (reconfirmed) { this.#setReachable(true); this.#changed(); }
      return reconfirmed;
    }
    this.#stopPresence();
    this.#session = { ...this.#session, socketPath: found.socketPath, token: found.token, interrupt: found.interrupt };
    // A new watch starts optimistic, just like the initial bind. Its first negative observation
    // must still survive discovery settlement, because later probes report transitions only.
    this.#socketReachable = true;
    this.#stopPresence = this.#watchPresence(found.socketPath);
    const { label } = this.#session;
    this.#emit({
      level: "info",
      src: "bridge",
      kind: "session.relocated",
      msg: `session ${label} is running in a new Claude Code process; reaching it there`,
      data: { label },
    });
    this.#setReachable(true);
    this.#changed();
    return true;
  }

  #setReachable(reachable: boolean): void {
    if (this.#closed || this.#reachable === reachable) return;
    this.#reachable = reachable;
    if (!reachable) {
      // Once loss is published, a returned old claim must not silently resurrect a told outcome.
      for (const [id, offer] of this.#offers) if (offer.claimedBy !== null && !offer.mismatch) this.stopFollowing(id);
    }
    const { label } = this.#session;
    this.#emit({
      level: reachable ? "info" : "warn",
      src: "bridge",
      kind: "session.reachability",
      msg: `session ${label} is ${reachable ? "reachable again" : "no longer reachable"}`,
      data: { label, reachable },
    });
    this.#changed();
  }

  /**
   * Posts `text` to the session's inbox socket and records what the socket took. Accepted means
   * the socket took the bytes, not that the session acted on them; `ids` names the spoken request
   * the text carries, or is null for a plain message.
   */
  async #postToInbox(text: string, ids: { readonly request: string } | null): Promise<void> {
    const session = this.#session;
    const signal = this.#inboxPosts.signal;
    const { connectMs, totalMs, replyBytes } = await (this.#deps.postToInbox?.(session, text, signal) ?? postToSession(session, text, { signal }));
    const bytes = Buffer.byteLength(text);
    this.#emit({
      level: "info",
      src: "inbox",
      kind: "inbox.post.done",
      msg: `${session.socketPath} accepted ${ids === null ? "message" : "request"} (${String(bytes)} bytes) in ${String(totalMs)} ms, connected in ${String(connectMs)} ms (${String(replyBytes)} reply bytes)`,
      ...optional({ ids }, true),
      data: { what: ids === null ? "message" : "request", bytes, connectMs, totalMs, replyBytes },
    });
  }

  /** True only when `sessionId` is the bound session's known id; never adopts one. */
  #isBoundStrict(sessionId: string): boolean {
    return !this.#closed && this.#confirmed && this.#session.sessionId === sessionId;
  }

  #changed(): void {
    this.#publish({ kind: "agent.changed", description: this.describe() });
  }

  #publish(event: AgentEvent): void {
    if (this.#closed) return;
    this.#listeners.emit(event);
  }

  #emit<K extends EventKind>(event: EmitInput<K>): void {
    this.#deps.emit?.(event);
  }

  #now(): number {
    return this.#deps.now?.() ?? Date.now();
  }
}

/**
 * The log entry for a `say` call arriving at the bridge: whether it was spoken, the request it is
 * spoken against (`request`, null for none) and the session that sent it. Shared with the
 * composition root, which records the same entry for a `say` that arrives while nothing is bound.
 */
export function sayReceivedEvent(call: SayCall, outcome: SayOutcome, request: string | null): EmitInput<"tool.say.received"> {
  if (outcome === SAY_NOT_BOUND_SESSION_OUTCOME) {
    return {
      level: "info",
      src: "tool",
      kind: "tool.say.received",
      msg: `say from session ${call.sessionId ?? "(none)"} ignored: not the bound session`,
      ...optional({ ids: call.sessionId === null ? undefined : { session: call.sessionId } }),
      data: { chars: call.text.length, outcome },
    };
  }
  return {
    level: "info",
    src: "tool",
    kind: "tool.say.received",
    msg: `say received (${String(call.text.length)} chars)`,
    ids: {
      ...optional({ request, session: call.sessionId }, true),
    },
    data: { chars: call.text.length, outcome },
  };
}
