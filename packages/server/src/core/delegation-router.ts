/**
 * The delegation router is the brain of Agent Vox. It sits between three parties and owns
 * all cross-party state:
 *
 *  - GPT-Live (voice): emits delegations and transcripts; accepts thinking/commentary/instruction
 *    appends.
 *  - The agent (work, today Claude Code): receives spoken requests through the bound session's
 *    {@link AgentAdapter}, which owns how they reach the session and the envelope they travel in
 *    (the router hands over only the request's id and words); reports back as data-only
 *    {@link AgentEvent}s (turns, tools, permission holds, idleness, notices, `say`, requests taken
 *    up or dropped, and changes to its description such as the session going away). The server
 *    tells the router when it binds a session anew. The router never names an agent platform's
 *    own events or envelope.
 *  - The browser companion (eyes): receives status and captions.
 *
 * Invariants:
 *  - The user's raw speech is never parsed for consent or cancellation. Only the voice model's own
 *    spoken trigger phrases (see `openai/prompt.ts` and `core/triggers.ts`) resolve a permission,
 *    stop Claude, or hang up the call.
 *  - A spoken request is never silently lost. Handing it over proves nothing (a session hosted by
 *    the desktop app may drop it unseen), so the router waits for the session to report the
 *    request entered (its UserPromptSubmit, or the plugin's `delivered` report; never a `say`,
 *    which may belong to an earlier turn): within a short window of idle time, and for as long as
 *    a turn it may be queued behind is still running. When nothing confirms it, the voice model is
 *    told so and the delegation ends.
 *  - A turn that ends before the request entered was not the request's turn: its Stop neither
 *    ends the delegation nor confirms it, and anything Claude said in it is not the request's
 *    answer.
 *  - Nothing the router holds outlives what it belongs to. The session counts as busy only until
 *    its turn visibly ends (Stop, an interrupt, an idle notification, a re-bind, the session
 *    going away, or a long silence); a re-bind or an unreachable session ends what was in flight
 *    there; a permission held for a voice verdict is released to the terminal once no voice can
 *    answer it or Claude Code stops waiting for one.
 *  - At most one permission request is pending at a time; a second one falls through to the
 *    terminal immediately, and so does one that arrives while no voice session is up.
 *  - Nothing Claude produces is spoken verbatim except what it passes to `say`.
 *  - Appends to the voice model are kept short (well under the 500-token cap).
 *  - Texts for the voice model and Claude name the user only by the name the current call
 *    carries (see `core/user-name.ts`), and say "the user" when it carries none.
 */
import type {
  DelegationCreatedEvent,
  InputTranscriptDeltaEvent,
  OutputTranscriptDeltaEvent,
} from "openai/resources/live/live";
import { buildRecap } from "./recap.js";
import { pickCodeword } from "./codewords.js";
import { SentenceSplitter, detectTrigger } from "./triggers.js";
import { TranscriptAssembler } from "./turns.js";
import { permissionInstructions } from "../openai/prompt.js";
import { addressee, type Addressee } from "./user-name.js";
import type { AgentEvent, DeliveryState, PermissionDecision, ServerStatus, SurfaceEventBody, VoiceCommand } from "@agtvox/contracts";
import type { AgentAdapter } from "../bridge/agent-adapter.js";
import type { CorrelationIds } from "@agtvox/contracts";
import type { EmitInput, EntrySource, EventKind, EventSink, UndeliveredReason } from "../observability/events.js";

/** Everything the router needs from the outside world, injected so it is testable in isolation. */
export interface DelegationRouterDeps {
  /**
   * The adapter for the bound agent session, or null while nothing is bound. Read at each use, so
   * a re-bind is followed. Through it the router posts spoken requests (handed over, not yet taken
   * up: the router still waits for the session to confirm), withdraws one nothing confirmed so a
   * late claim cannot run it, posts the queued stop message, interrupts a turn, and gives a held
   * permission its verdict.
   */
  readonly agent: () => AgentAdapter | null;
  /** Sends an append to the live voice session; returns false when no voice session is up. */
  readonly sendVoice: (command: VoiceCommand) => boolean;
  /**
   * Ends the live call because the voice model spoke the hang-up phrase, by whichever path the
   * call is on (laptop page or phone). Claude's work in the terminal is left running.
   */
  readonly hangUp: () => Promise<void>;
  /** Pushes a surface event (a caption or a log line) to every connected surface. */
  readonly ui: (event: SurfaceEventBody) => void;
  /** Called whenever router-owned status changed; the server re-broadcasts a merged snapshot. */
  readonly onStatusChanged?: () => void;
  /**
   * Where the router records what it decided and why, one typed event per decision, with the
   * request and permission ids in scope. The caller adds the ids the router does not know (the
   * bound session, the call).
   */
  readonly emit?: EventSink;
  /**
   * Whether events may quote spoken text: the user's request, what Claude had spoken and what the
   * voice model said. Defaults to true; false (`VOX_LOG_TRANSCRIPT=off`) records only lengths.
   */
  readonly logTranscript?: boolean;
  /** Minimum spacing between tool-progress thinking appends. */
  readonly toolProgressThrottleMs?: number;
  /** Silence after the last assistant delta before the sentence buffer is flushed. */
  readonly quietFlushMs?: number;
  /** How long a permission stays voice-answerable before the terminal prompt takes over. */
  readonly permissionHoldMs?: number;
  /**
   * How long the session may stay idle after a request was handed over (or after the turn it
   * was queued behind ended) without reporting it entered, before the router declares it lost.
   * Defaults to {@link DEFAULT_DELIVERY_CONFIRM_MS}.
   */
  readonly deliveryConfirmMs?: number;
  /**
   * How long a session counted as busy may report nothing at all before the router stops
   * trusting that its turn is still running. Defaults to {@link DEFAULT_BUSY_SILENCE_MS}.
   */
  readonly busySilenceMs?: number;
  /** Clock and timer hooks, injectable for deterministic tests. */
  readonly now?: () => number;
  readonly setTimer?: (fn: () => void, ms: number) => () => void;
  /** Codeword source, injectable so tests can predict the approval phrase. */
  readonly pickCodeword?: (avoid: string | null) => string;
}

/**
 * Text Claude receives when the voice agent decided to stop it but no Escape path exists, naming
 * the call's user (`userName`, null when the call carries no name).
 */
export function queuedStopMessage(userName: string | null): string {
  return `[agentvox] ${addressee(userName).nameAtStart} asked you to stop. Stop what you are doing, leave the working tree in a safe state, and wait for instructions.`;
}

interface PendingPermission {
  readonly requestId: string;
  readonly codeword: string;
  readonly toolName: string;
  readonly description: string;
  readonly delegationId: string | null;
  readonly cancelTimer: () => void;
}

const DEFAULT_TOOL_THROTTLE_MS = 5_000;
const DEFAULT_QUIET_FLUSH_MS = 700;
const DEFAULT_PERMISSION_HOLD_MS = 60_000;
const STOP_EXCERPT_CHARS = 300;

/** Why a request or the stop message cannot reach the agent: no session is bound. */
const NO_SESSION_BOUND = "no Claude Code session is bound";

/**
 * Default idle time a handed-over request may go unconfirmed. Long enough for the session's
 * plugin to poll the bridge, claim the request and submit it (a second or two) and for the
 * UserPromptSubmit hook to report in; short enough that the user is not left waiting in silence
 * when the request went nowhere. While a turn runs the window is renewed instead of expiring: a
 * request queued behind that turn, or waiting for its next tool boundary, enters only then.
 */
export const DEFAULT_DELIVERY_CONFIRM_MS = 10_000;

/**
 * Default bound on how long a busy session may stay silent (no hook, plugin report or `say`)
 * while a request waits behind its turn. Busy normally ends with the turn's Stop, but Claude Code
 * sends no Stop for a turn the user interrupts in the terminal, and a Stop can be lost; without a
 * bound, the confirmation window would then renew for ever and the request never be reported
 * lost. Ten minutes is the longest a single Bash tool call may run, so a turn that is merely
 * working on one long step is not cut short.
 */
export const DEFAULT_BUSY_SILENCE_MS = 600_000;

/** A handed-over request the router is still waiting to hear entered the session. */
interface PendingDelivery {
  readonly requestId: string;
  /** Wall-clock time the request was handed over; kept across renewed windows, for the log. */
  readonly handedOverAt: number;
  readonly cancelTimer: () => void;
}

/**
 * Upper bound on how long the bridge waits for the hang-up phrase's audio to finish, measured
 * from the transcript's own timing. GPT-Live has no output-done or transcript-done event, but
 * each output transcript fragment carries the session-timeline end of the audio it transcribes;
 * mapped onto the wall clock (approximately: the session epoch is taken when the SDP exchange
 * completes) that says how much of the phrase is still to play. The bound keeps an epoch error
 * from ever stretching the hang-up past a short, sub-second wait.
 */
export const HANG_UP_MAX_SPEECH_WAIT_MS = 600;

/**
 * Fixed allowance added after the phrase's audio ends, for the WebRTC jitter buffer and the
 * network path to the listener's speaker, so closing the session does not clip the phrase.
 */
export const HANG_UP_PLAYOUT_TAIL_MS = 300;

function defaultSetTimer(fn: () => void, ms: number): () => void {
  const handle = setTimeout(fn, ms);
  return () => {
    clearTimeout(handle);
  };
}

export class DelegationRouter {
  readonly #deps: DelegationRouterDeps;
  readonly #assembler = new TranscriptAssembler();
  readonly #splitter = new SentenceSplitter();
  #activeDelegationId: string | null = null;
  #saidThisTurn = false;
  #pending: PendingPermission | null = null;
  #lastCodeword: string | null = null;
  #lastToolThinkingAt = Number.NEGATIVE_INFINITY;
  #cancelQuietTimer: (() => void) | null = null;
  #lastPermissionHandledAt = Number.NEGATIVE_INFINITY;
  /** Absolute end of the newest output transcript fragment: when the model's audio so far ends. */
  #lastOutputEndMs = Number.NEGATIVE_INFINITY;
  /** Cancels the scheduled hang-up; non-null from the hang-up phrase until the call ends. */
  #cancelHangUp: (() => void) | null = null;
  /** The request handed over most recently and not yet confirmed as entered; null otherwise. */
  #pendingDelivery: PendingDelivery | null = null;
  /**
   * Whether the bound session is in a turn, as its hooks report: from a submitted prompt or a
   * finished tool until its Stop. False until the session shows activity.
   */
  #sessionBusy = false;
  /** When the bound session last reported anything (a hook, its plugin, a `say`). */
  #lastSessionActivityAt = Number.NEGATIVE_INFINITY;
  /**
   * Whether the bound session was reachable when its adapter last described it. A bind starts
   * reachable (binding has just found the session), so only a change to unreachable ends what was
   * in flight there.
   */
  #sessionReachable = true;
  /**
   * User name the latest call carries (null: none). Kept after the call ends, since Claude's
   * work for that call may still finish and be reported in its words.
   */
  #userName: string | null = null;

  constructor(deps: DelegationRouterDeps) {
    this.#deps = deps;
  }

  /**
   * The spoken requests in flight, oldest first, each with how far its delivery has got: what
   * the bridge state's `agent.requests` shows. With one request tracked at a time this holds at
   * most one entry: the active request, `delivered` while its confirmation window is open and
   * `taken-up` once the session confirmed it entered.
   */
  requestsInFlight(): readonly { id: string; delivery: DeliveryState }[] {
    const id = this.#activeDelegationId;
    if (id === null) return [];
    return [{ id, delivery: this.#pendingDelivery?.requestId === id ? "delivered" : "taken-up" }];
  }

  /**
   * The name the latest call gives its user (null: none). Kept after the call ends, since Claude's
   * work for that call may still finish; the adapter addresses spoken requests with it.
   */
  callUserName(): string | null {
    return this.#userName;
  }

  /** Router-owned slice of {@link ServerStatus}. The server merges in connection state. */
  status(): Pick<ServerStatus, "activeDelegationId" | "pendingPermission"> {
    return {
      activeDelegationId: this.#activeDelegationId,
      pendingPermission: this.#pending
        ? {
            requestId: this.#pending.requestId,
            toolName: this.#pending.toolName,
            description: this.#pending.description,
          }
        : null,
    };
  }

  // ---------------------------------------------------------------- voice → router

  onInputTranscript(delta: InputTranscriptDeltaEvent): void {
    this.#assembler.feedInput(delta);
    this.#deps.ui({ kind: "caption", role: "user", text: delta.delta, final: false });
  }

  onOutputTranscript(delta: OutputTranscriptDeltaEvent): void {
    this.#assembler.feedOutput(delta);
    this.#deps.ui({ kind: "caption", role: "assistant", text: delta.delta, final: false });
    this.#lastOutputEndMs = Math.max(this.#lastOutputEndMs, this.#assembler.absoluteMs(delta.end_ms));
    for (const sentence of this.#splitter.push(delta.delta)) this.#handleAssistantSentence(sentence);
    // The hang-up phrase is the model's last words, so no whitespace follows it to complete the
    // sentence; waiting for the quiet flush would add that whole silence to the hang-up. A
    // terminated "Hanging up." cannot plausibly be the start of a longer token, so act on it now.
    const terminated = this.#splitter.peekTerminated();
    if (terminated !== null && detectTrigger(terminated, null)?.kind === "hangUp") {
      this.#splitter.flush();
      this.#handleAssistantSentence(terminated);
    }
    this.#cancelQuietTimer?.();
    this.#cancelQuietTimer = this.#setTimer(() => {
      const tail = this.#splitter.flush();
      if (tail !== null) this.#handleAssistantSentence(tail);
    }, this.#deps.quietFlushMs ?? DEFAULT_QUIET_FLUSH_MS);
  }

  /** A new client delegation: hand the spoken request to Claude Code. */
  async onDelegation(event: DelegationCreatedEvent): Promise<void> {
    if (event.delegation.target !== "client") return;
    const text = this.#assembler.requestTextSince(
      this.#assembler.lastDelegationAtMs,
      this.#assembler.absoluteMs(event.offset_ms),
    );
    this.#assembler.markDelegation(event.offset_ms);
    const id = event.delegation.id;
    if (text.trim() === "") {
      // Nothing is handed over, so nothing becomes active: a delegation already under way stays
      // the one Claude's progress is reported against.
      this.#emit({
        level: "warn",
        kind: "request.no-text",
        msg: "no spoken request text was captured; asking the voice to have it repeated",
        ids: { request: id },
        data: {},
      });
      this.#voice({
        kind: "thinking",
        delegationId: id,
        content:
          `No spoken request text was captured; ask ${this.#user().name} to repeat what they want Claude to do.`,
      });
      return;
    }
    const superseded = this.#activeDelegationId;
    if (superseded !== null && superseded !== id) {
      this.#emit({
        level: "warn",
        kind: "request.overlapped",
        msg: `arrived while ${superseded} was still open, which Claude never reported finishing`,
        ids: { request: id },
        data: { previous: superseded },
      });
    }
    this.#activeDelegationId = id;
    this.#saidThisTurn = false;
    this.#statusChanged();
    // The window opens before the hand-over is awaited: the session may take the request up and
    // report it while the hand-over is still settling (the inbox post waits out a reply window).
    const startedAt = this.#now();
    this.#awaitDeliveryConfirmation(id, startedAt);
    try {
      const agent = this.#deps.agent();
      if (agent === null) throw new Error(NO_SESSION_BOUND);
      await agent.post({ id, text });
      const handoverMs = this.#now() - startedAt;
      this.#emit({
        level: "info",
        kind: "request.handed-over",
        msg: `handed over in ${String(handoverMs)} ms (${String(text.length)} chars)${this.#quote(text, 80)}; waiting for the session to confirm it`,
        ids: { request: id },
        data: { chars: text.length },
        durMs: handoverMs,
      });
      if (this.#activeDelegationId !== id) return; // already finished, or superseded meanwhile
      this.#voice({
        kind: "thinking",
        delegationId: id,
        content:
          "The request was handed to Claude Code, which is now working in the terminal. Acknowledge briefly and wait; results will arrive as commentary.",
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.#emit({
        level: "error",
        kind: "request.post-failed",
        msg: `post failed: ${message}`,
        ids: { request: id },
        data: { error: message },
      });
      if (this.#pendingDelivery?.requestId === id) this.#forgetDelivery();
      if (this.#activeDelegationId === id) {
        this.#activeDelegationId = null;
        this.#statusChanged();
      }
      this.#voice({
        kind: "commentary",
        delegationId: id,
        content: `The request could not reach Claude Code: ${truncate(message, 160)}. Tell ${this.#user().name}.`,
      });
    }
  }

  /**
   * A voice session started; `epochMs` is the wall-clock time of its 0 ms offset, and
   * `userName` the name the call carries (null: none), used from now on wherever the router
   * refers to the user. Transcript kept from an earlier session stays available, so a request
   * interrupted by a dropped call is still assembled from the speech after the last delegation.
   */
  onVoiceStarted(epochMs: number, userName: string | null): void {
    this.#userName = userName;
    this.#assembler.beginSession(epochMs);
  }

  /**
   * The voice session is accepting appends (`session.started` arrived). If the bridge still
   * holds conversation state, hand it to the session as silent background so the user is not
   * greeted by a blank slate. Nothing is spoken about it: the voice just greets and carries
   * the context into whatever the user says next.
   */
  onVoiceReady(): void {
    const recap = buildRecap({
      turns: this.#assembler.turns(),
      assistantTail: this.#assembler.recentAssistantText(400),
      activeDelegationId: this.#activeDelegationId,
    });
    if (recap === null) return;
    this.#voice({ kind: "instructions", delegationId: this.#activeDelegationId, content: recap });
    this.#emit({
      level: "info",
      kind: "conversation.resumed",
      msg: "resumed voice session briefed with the retained conversation",
      ids: this.#requestIds(),
      data: {},
    });
  }

  /**
   * The voice session ended; drop voice-specific state but keep the transcript (see
   * {@link onVoiceStarted}). Use {@link endConversation} to forget the latter. A permission held
   * for a voice verdict goes to the terminal, since nobody is left to say the phrase. A request
   * still waiting to be taken up is left to run: hanging up leaves Claude working, and the user
   * spoke it before they hung up.
   */
  onVoiceEnded(): void {
    this.#cancelQuietTimer?.();
    this.#cancelQuietTimer = null;
    this.#cancelHangUp?.();
    this.#cancelHangUp = null;
    this.#lastOutputEndMs = Number.NEGATIVE_INFINITY;
    if (this.#activeDelegationId !== null) {
      this.#emit({
        level: "warn",
        kind: "request.voice-ended",
        msg: "voice ended while the request was still open; Claude's result for it will not be spoken",
        ids: { request: this.#activeDelegationId },
        data: {},
      });
    }
    this.#activeDelegationId = null;
    const pending = this.#pendingDelivery;
    if (pending !== null) {
      this.#emit({
        level: "info",
        kind: "request.unfollowed",
        msg: `the call ended ${this.#sinceHandover(pending)}, before the session confirmed it; left to run unfollowed`,
        ids: { request: pending.requestId },
        data: { why: "call-ended", sinceHandoverMs: this.#msSinceHandover(pending) },
      });
    }
    this.#forgetDelivery();
    this.#releasePermissionToTerminal("the call ended");
    this.#splitter.flush();
    this.#statusChanged();
  }

  // ---------------------------------------------------------------- server → router

  /**
   * The bridge was bound to a session (possibly another one, possibly the same one again). What
   * the router knew about the previous binding no longer holds: its busy state is not the new
   * session's, a request waiting to be taken up there is withdrawn and the delegation following
   * it ends (the voice model is told), and a permission held for it goes to that session's
   * terminal.
   */
  onSessionBound(): void {
    this.#sessionBusy = false;
    this.#sessionReachable = true;
    this.#lastSessionActivityAt = Number.NEGATIVE_INFINITY;
    const pending = this.#pendingDelivery;
    if (pending !== null) {
      this.#emit({
        level: "warn",
        kind: "request.undelivered",
        msg: `not confirmed ${this.#sinceHandover(pending)} when the bridge was re-bound; withdrawing it`,
        ids: { request: pending.requestId },
        data: { reason: "re-bound", sinceHandoverMs: this.#msSinceHandover(pending) },
      });
      this.#forgetDelivery();
      this.#deps.agent()?.withdraw(pending.requestId);
    }
    const active = this.#activeDelegationId;
    if (active !== null) {
      this.#emit({
        level: "info",
        kind: "request.unfollowed",
        msg: "no longer followed after a re-bind",
        ids: { request: active },
        data: { why: "re-bound", sinceHandoverMs: null },
      });
      this.#endDelegationUndelivered(
        active,
        `Agent Vox was re-attached to a Claude Code session, so it no longer follows the request in progress; it may not have run. Tell ${this.#user().name} and offer to send it again.`,
      );
    }
    const released = this.#releasePermissionToTerminal("the bridge was re-bound");
    if (released !== null) this.#permissionNowInTerminal(released.delegationId);
  }

  /**
   * The bound session is no longer reachable (its process exited or its inbox socket is gone).
   * Its turn is over, and no confirmation or Stop will come from it: a request waiting to be
   * taken up is withdrawn and reported lost at once, and a delegation whose request was running
   * there ends.
   */
  #onSessionUnreachable(): void {
    this.#sessionBusy = false;
    const pending = this.#pendingDelivery;
    if (pending !== null) {
      this.#withdrawUndelivered(
        pending,
        "session-gone",
        "its session is no longer running",
        `The request did not reach Claude Code: its session is no longer running. Tell ${this.#user().name} it was not received.`,
      );
    } else if (this.#activeDelegationId !== null) {
      const active = this.#activeDelegationId;
      this.#emit({
        level: "warn",
        kind: "request.session-gone",
        msg: "the session went away before its turn ended",
        ids: { request: active },
        data: {},
      });
      this.#endDelegationUndelivered(
        active,
        `Claude Code's session is no longer running, so the request may not have finished. Tell ${this.#user().name}.`,
      );
    }
    const released = this.#releasePermissionToTerminal("the session is no longer reachable");
    if (released !== null) this.#permissionNowInTerminal(released.delegationId);
  }

  /**
   * The user ended the conversation (as opposed to hanging up): nothing said so far should
   * feed the next session's first delegation.
   */
  endConversation(): void {
    this.#assembler.clear();
  }

  // ---------------------------------------------------------------- agent → router

  onAgentEvent(event: AgentEvent): void {
    if (event.kind === "agent.changed") {
      // A change of description is the bridge's view of the session, not activity in it.
      this.#onAgentChanged(event.description.session.reachable);
      return;
    }
    this.#lastSessionActivityAt = this.#now();
    switch (event.kind) {
      case "tool.used":
        this.#sessionBusy = true;
        this.#onToolUsed(event.summary);
        return;
      case "turn.finished":
        this.#onStop(event.finalText);
        return;
      case "say":
        this.#onSay(event.text);
        return;
      case "permission.requested":
        this.#onPermissionRequest(event);
        return;
      case "permission.withdrawn":
        this.#onPermissionWithdrawn(event.id);
        return;
      case "agent.idle":
        // The agent waits for the user's input: whatever turn was running is over, even one that
        // ended without a Stop (an interrupt in the terminal).
        this.#sessionBusy = false;
        this.#logNotice(event.reason);
        return;
      case "agent.notice":
        this.#onNotice(event.category, event.message);
        return;
      case "turn.started":
        this.#sessionBusy = true;
        this.#emit({
          level: "info",
          kind: "session.prompt-submitted",
          msg: `prompt submitted in the session (${event.requestId === null ? "not a spoken request" : `request ${event.requestId}`})`,
          ids: this.#requestIds(event.requestId),
          data: { spoken: event.requestId !== null },
        });
        if (event.requestId !== null) this.#onRequestReceived(event.requestId, "hook");
        return;
      case "request.taken-up":
        this.#onRequestReceived(event.requestId, "plugin");
        return;
      case "request.dropped":
        this.#onRequestDropped(event.requestId, event.reason);
        return;
    }
  }

  /** The adapter re-described the session; a change to unreachable ends what was in flight there. */
  #onAgentChanged(reachable: boolean): void {
    const wasReachable = this.#sessionReachable;
    this.#sessionReachable = reachable;
    if (wasReachable && !reachable) this.#onSessionUnreachable();
  }

  // ---------------------------------------------------------------- delivery confirmation

  /**
   * Starts (or restarts) the window in which the session must report `requestId` entered as a
   * turn; `handedOverAt` is when its hand-over began (kept when a window is renewed). A different
   * request still waiting is no longer followed, but is not withdrawn: the user still wants it,
   * and it may yet run.
   */
  #awaitDeliveryConfirmation(requestId: string, handedOverAt: number): void {
    this.#forgetDelivery();
    const windowMs = this.#deps.deliveryConfirmMs ?? DEFAULT_DELIVERY_CONFIRM_MS;
    const cancelTimer = this.#setTimer(() => {
      this.#onDeliveryUnconfirmed(requestId, windowMs);
    }, windowMs);
    this.#pendingDelivery = { requestId, handedOverAt, cancelTimer };
  }

  /** How long ago `delivery` was handed over, worded for the log. */
  #sinceHandover(delivery: PendingDelivery): string {
    return `${String(this.#msSinceHandover(delivery))} ms after handover`;
  }

  /** How long ago `delivery` was handed over, in milliseconds. */
  #msSinceHandover(delivery: PendingDelivery): number {
    return this.#now() - delivery.handedOverAt;
  }

  /** Stops waiting for a confirmation, whichever way the wait ended. */
  #forgetDelivery(): void {
    this.#pendingDelivery?.cancelTimer();
    this.#pendingDelivery = null;
  }

  /** `via` names who reported the request entered: its UserPromptSubmit hook or its plugin. */
  #onRequestReceived(requestId: string, via: EntrySource): void {
    const source = via === "hook" ? "its UserPromptSubmit hook" : "its plugin";
    const pending = this.#pendingDelivery;
    if (pending?.requestId !== requestId) {
      // A second report for a request already confirmed is routine (hook and plugin both report).
      // One for a request the bridge stopped waiting on is not: it may be running after the user
      // was told it was lost.
      if (requestId !== this.#activeDelegationId) {
        this.#emit({
          level: "warn",
          kind: "request.entered-late",
          msg: `${source} reports it entered, but the bridge was no longer waiting for it`,
          ids: { request: requestId },
          data: { via },
        });
      }
      return;
    }
    this.#forgetDelivery();
    this.#emit({
      level: "info",
      kind: "request.entered",
      msg: `entered the session ${this.#sinceHandover(pending)}, per ${source}`,
      ids: { request: requestId },
      data: { via, sinceHandoverMs: this.#msSinceHandover(pending) },
    });
    // The request moved from delivered to taken-up (see requestsInFlight).
    this.#statusChanged();
  }

  #onRequestDropped(requestId: string, reason: string): void {
    const pending = this.#pendingDelivery;
    if (pending?.requestId !== requestId) {
      this.#emit({
        level: "warn",
        kind: "request.refused-late",
        msg: `the session's plugin dropped it (${reason}), but the bridge was no longer waiting for it`,
        ids: { request: requestId },
        data: { reason },
      });
      return;
    }
    this.#forgetDelivery();
    this.#emit({
      level: "warn",
      kind: "request.refused",
      msg: `the session refused the request ${this.#sinceHandover(pending)}: ${reason}`,
      ids: { request: requestId },
      data: { reason, sinceHandoverMs: this.#msSinceHandover(pending) },
    });
    this.#endDelegationUndelivered(
      requestId,
      `The request did not reach Claude Code: its session refused it (${truncate(reason, 120)}). Tell ${this.#user().name} and offer to try again.`,
    );
  }

  #onDeliveryUnconfirmed(requestId: string, windowMs: number): void {
    const pending = this.#pendingDelivery;
    if (pending?.requestId !== requestId) return;
    if (this.#sessionBusy) {
      const silentMs = this.#now() - this.#lastSessionActivityAt;
      if (silentMs < (this.#deps.busySilenceMs ?? DEFAULT_BUSY_SILENCE_MS)) {
        // Still in a turn: the request may be queued behind it or wait for its next tool boundary.
        this.#emit({
          level: "info",
          kind: "request.confirm-extended",
          msg: `not confirmed ${this.#sinceHandover(pending)}, but the session is mid-turn; waiting another ${String(windowMs)} ms`,
          ids: { request: requestId },
          data: { sinceHandoverMs: this.#msSinceHandover(pending), windowMs },
        });
        this.#awaitDeliveryConfirmation(requestId, pending.handedOverAt);
        return;
      }
      // A turn that reports nothing for this long has ended without a Stop.
      this.#emit({
        level: "warn",
        kind: "session.presumed-idle",
        msg: `session silent for ${String(silentMs)} ms while counted busy; treating it as idle`,
        ids: { request: requestId },
        data: { silentMs },
      });
      this.#sessionBusy = false;
    }
    this.#withdrawUndelivered(
      pending,
      "idle",
      `not confirmed ${this.#sinceHandover(pending)} and the session is idle`,
      `The request did not reach Claude Code: the session did not pick it up in time (it may be idle in a window that cannot be woken). Tell ${this.#user().name} it was not received and offer to try again.`,
    );
  }

  /**
   * Gives up on the request `pending` waits for, which nothing confirmed: takes it back so a late
   * claim cannot run it, and ends its delegation with `content` for the voice model. `reason`
   * classifies the loss and `why` words it, both for the log.
   */
  #withdrawUndelivered(pending: PendingDelivery, reason: UndeliveredReason, why: string, content: string): void {
    const { requestId } = pending;
    if (this.#pendingDelivery?.requestId === requestId) this.#forgetDelivery();
    this.#emit({
      level: "warn",
      kind: "request.undelivered",
      msg: `${why}; withdrawing it`,
      ids: { request: requestId },
      data: { reason, sinceHandoverMs: this.#msSinceHandover(pending) },
    });
    this.#deps.agent()?.withdraw(requestId);
    this.#endDelegationUndelivered(requestId, content);
  }

  /** Ends the delegation for a request that never ran, telling the voice model why. */
  #endDelegationUndelivered(requestId: string, content: string): void {
    if (this.#activeDelegationId === requestId) {
      this.#activeDelegationId = null;
      this.#saidThisTurn = false;
      this.#statusChanged();
    }
    this.#voice({ kind: "commentary", delegationId: requestId, content });
  }

  #onToolUsed(summary: string): void {
    if (this.#activeDelegationId === null) return;
    this.#emit({
      level: "info",
      kind: "request.tool-used",
      msg: `Claude ${summary}`,
      ids: { request: this.#activeDelegationId },
      data: { summary },
    });
    const now = this.#now();
    const throttle = this.#deps.toolProgressThrottleMs ?? DEFAULT_TOOL_THROTTLE_MS;
    if (now - this.#lastToolThinkingAt < throttle) return;
    this.#lastToolThinkingAt = now;
    this.#voice({
      kind: "thinking",
      delegationId: this.#activeDelegationId,
      content: `Claude ${summary}.`,
    });
  }

  /**
   * Claude spoke. Before the pending request entered, the turn running is an earlier one (a
   * request's UserPromptSubmit precedes anything Claude says in its turn), so the words are that
   * turn's: spoken, but neither proof the request arrived nor its answer.
   */
  #onSay(text: string): void {
    const pending = this.#pendingDelivery;
    const requestsOwnTurn = pending === null;
    if (requestsOwnTurn) this.#saidThisTurn = true;
    this.#emit({
      level: "info",
      kind: "request.said",
      msg: requestsOwnTurn
        ? `say${this.#quote(text, 80)}`
        : `say from an earlier turn, before the request entered${this.#quote(text, 80, ":")}`,
      ids: requestsOwnTurn ? this.#requestIds() : { request: pending.requestId },
      data: { chars: text.length, earlierTurn: !requestsOwnTurn },
    });
    this.#voice({
      kind: "commentary",
      delegationId: requestsOwnTurn ? this.#activeDelegationId : null,
      content: text,
    });
    this.#deps.ui({ kind: "log", level: "info", message: `say: ${text}` });
  }

  #onStop(lastAssistantMessage: string): void {
    this.#sessionBusy = false;
    const pending = this.#pendingDelivery;
    if (pending !== null) {
      // The request has not entered yet, so this turn was not its turn. A request queued behind
      // it enters now; give it a fresh idle window rather than ending the delegation.
      this.#emit({
        level: "info",
        kind: "request.queued-behind-turn",
        msg: "a turn ended before the request entered; waiting for it to enter next",
        ids: { request: pending.requestId },
        data: {},
      });
      this.#saidThisTurn = false;
      this.#awaitDeliveryConfirmation(pending.requestId, pending.handedOverAt);
      return;
    }
    if (this.#activeDelegationId === null) {
      this.#emit({ level: "info", kind: "session.turn-ended", msg: "Claude finished a turn with no delegation open", data: {} });
      return;
    }
    this.#emit({
      level: "info",
      kind: "request.turn-ended",
      msg: `Claude finished (${this.#saidThisTurn ? "spoke a summary" : "said nothing"})`,
      ids: { request: this.#activeDelegationId },
      data: { summary: this.#saidThisTurn ? "spoken" : "silent" },
    });
    if (!this.#saidThisTurn) {
      const excerpt = truncate(lastAssistantMessage.replace(/\s+/g, " ").trim(), STOP_EXCERPT_CHARS);
      this.#voice({
        kind: "thinking",
        delegationId: this.#activeDelegationId,
        content: `Claude finished the delegated work without a spoken summary. The full answer is in the terminal. It begins: "${excerpt}". Tell ${this.#user().name} it is done and offer to summarize if asked.`,
      });
    }
    this.#activeDelegationId = null;
    this.#saidThisTurn = false;
    this.#statusChanged();
  }

  #onPermissionRequest(event: Extract<AgentEvent, { kind: "permission.requested" }>): void {
    if (this.#pending !== null) {
      this.#answerPermission(event.id, { behavior: "passthrough" });
      this.#emit({
        level: "warn",
        kind: "permission.fell-through",
        msg: "another request is pending; falling through to terminal",
        ids: { permission: event.id, ...this.#requestIds() },
        data: { reason: "another-pending" },
      });
      return;
    }
    const announced = this.#voice({
      kind: "commentary",
      delegationId: this.#activeDelegationId,
      content: `Claude wants to ${event.description}. Ask ${this.#user().name} whether to allow it.`,
    });
    if (!announced) {
      // No voice session: nobody can say the phrase, so do not hold the terminal dialog's twin.
      this.#answerPermission(event.id, { behavior: "passthrough" });
      this.#emit({
        level: "info",
        kind: "permission.fell-through",
        msg: "no voice session; falling through to terminal",
        ids: { permission: event.id, ...this.#requestIds() },
        data: { reason: "no-voice" },
      });
      return;
    }
    const codeword = (this.#deps.pickCodeword ?? pickCodeword)(this.#lastCodeword);
    this.#lastCodeword = codeword;
    const holdMs = this.#deps.permissionHoldMs ?? DEFAULT_PERMISSION_HOLD_MS;
    // On expiry the agent's own hold (the hook response's timeout) answers it; the router only
    // stops offering the phrases.
    const cancelTimer = this.#setTimer(() => {
      if (this.#pending?.requestId !== event.id) return;
      this.#pending = null;
      this.#statusChanged();
      this.#emit({
        level: "info",
        kind: "permission.expired",
        msg: `no voice verdict within ${String(holdMs)} ms; the terminal prompt takes over`,
        ids: { permission: event.id, ...this.#requestIds() },
        data: { holdMs },
      });
      this.#permissionNowInTerminal(this.#activeDelegationId);
    }, holdMs);
    this.#pending = {
      requestId: event.id,
      toolName: event.toolName,
      description: event.description,
      codeword,
      delegationId: this.#activeDelegationId,
      cancelTimer,
    };
    this.#lastPermissionHandledAt = this.#now();
    this.#statusChanged();
    this.#emit({
      level: "info",
      kind: "permission.held",
      msg: `Claude wants to ${event.description}; asking by voice for up to ${String(holdMs)} ms`,
      ids: { permission: event.id, ...this.#requestIds() },
      data: { tool: event.toolName, holdMs },
    });
    this.#voice({
      kind: "instructions",
      delegationId: this.#activeDelegationId,
      content: permissionInstructions(codeword, event.toolName, event.description),
    });
  }

  /**
   * Claude Code stopped waiting for a voice verdict on `requestId` (answered in the terminal, hook
   * timed out, or the session ended). The pending permission is dropped and the voice model told
   * to stop offering the phrases.
   */
  #onPermissionWithdrawn(requestId: string): void {
    const pending = this.#pending;
    if (pending?.requestId !== requestId) return;
    pending.cancelTimer();
    this.#pending = null;
    this.#statusChanged();
    this.#emit({
      level: "info",
      kind: "permission.withdrawn",
      msg: "Claude Code stopped waiting for a voice answer",
      ids: { permission: requestId, ...this.#requestIds(pending.delegationId) },
      data: {},
    });
    this.#voice({
      kind: "instructions",
      delegationId: pending.delegationId,
      content:
        "Claude Code stopped waiting for a spoken answer to the permission request: it was answered in the terminal or is no longer needed. Do not say the approval or denial phrase any more.",
    });
  }

  /**
   * Answers a held permission with no decision, so Claude Code's own terminal dialog decides it;
   * returns what was released, or null when nothing was pending. `why` is for the log.
   */
  #releasePermissionToTerminal(why: string): PendingPermission | null {
    const pending = this.#pending;
    if (pending === null) return null;
    pending.cancelTimer();
    this.#answerPermission(pending.requestId, { behavior: "passthrough" });
    this.#pending = null;
    this.#statusChanged();
    this.#emit({
      level: "info",
      kind: "permission.released",
      msg: `released to the terminal because ${why}`,
      ids: { permission: pending.requestId, ...this.#requestIds(pending.delegationId) },
      data: { why },
    });
    return pending;
  }

  /** Tells the voice model a permission it was offering is now the terminal's to answer. */
  #permissionNowInTerminal(delegationId: string | null): void {
    this.#voice({
      kind: "instructions",
      delegationId,
      content: `The permission prompt is now shown in Claude's terminal; ${this.#user().name} can answer it there. Do not say the approval or denial phrase any more.`,
    });
  }

  /**
   * Something the agent wants the user to know. A permission prompt shown in the terminal is
   * announced by voice, unless the permission request itself was just announced; anything else is
   * shown on the surfaces' log.
   */
  #onNotice(category: "permission" | "other", message: string): void {
    if (category === "permission") {
      // The permission request normally announces first; avoid a double announcement.
      if (this.#pending !== null || this.#now() - this.#lastPermissionHandledAt < 2_000) return;
      this.#voice({
        kind: "commentary",
        delegationId: this.#activeDelegationId,
        content: "Claude is waiting for a permission answer in the terminal.",
      });
      return;
    }
    this.#logNotice(message);
  }

  /** Shows an agent notice on the surfaces' log. */
  #logNotice(message: string): void {
    this.#deps.ui({ kind: "log", level: "info", message: `notification: ${truncate(message, 120)}` });
  }

  // ---------------------------------------------------------------- triggers

  #handleAssistantSentence(sentence: string): void {
    // The pending permission's codeword is a one-time consent token: it never reaches the log,
    // even inside the sentence that speaks it.
    const said = this.#pending === null ? sentence : maskWord(sentence, this.#pending.codeword, "[codeword]");
    this.#emit({
      level: "info",
      kind: "voice.said",
      msg: `voice model said${this.#quote(said, 160)}${this.#logTranscript() ? "" : ` (${String(sentence.length)} chars)`}`,
      ids: this.#requestIds(),
      data: this.#logTranscript() ? { text: said } : { chars: sentence.length },
    });
    const trigger = detectTrigger(
      sentence,
      this.#pending ? { codeword: this.#pending.codeword } : null,
    );
    if (trigger === null) return;
    this.#emit({
      level: "info",
      kind: "voice.trigger",
      msg: `voice model spoke the ${trigger.kind} trigger`,
      ids: this.#pending === null ? this.#requestIds() : { permission: this.#pending.requestId, ...this.#requestIds() },
      data: { trigger: trigger.kind },
    });
    switch (trigger.kind) {
      case "approve":
        this.#resolvePending({ behavior: "allow" });
        return;
      case "deny":
        this.#resolvePending({ behavior: "deny", message: `${this.#user().nameAtStart} declined this action by voice.` });
        return;
      case "stop":
        void this.#stopClaude();
        return;
      case "hangUp":
        this.#scheduleHangUp();
        return;
    }
  }

  /**
   * Ends the call once the hang-up phrase has played: after whatever of its audio is still due
   * (bounded by {@link HANG_UP_MAX_SPEECH_WAIT_MS}) plus {@link HANG_UP_PLAYOUT_TAIL_MS}. A
   * repeated phrase while one is scheduled is ignored; the call ending cancels it.
   */
  #scheduleHangUp(): void {
    if (this.#cancelHangUp !== null) return;
    const speechLeftMs = Math.min(
      Math.max(this.#lastOutputEndMs - this.#now(), 0),
      HANG_UP_MAX_SPEECH_WAIT_MS,
    );
    const delayMs = Math.round(speechLeftMs) + HANG_UP_PLAYOUT_TAIL_MS;
    this.#emit({
      level: "info",
      kind: "hangup.scheduled",
      msg: `voice agent said the hang-up phrase; ending the call in ${String(delayMs)} ms`,
      ids: this.#requestIds(),
      data: { delayMs },
    });
    this.#cancelHangUp = this.#setTimer(() => {
      this.#deps.hangUp().catch((err: unknown) => {
        const error = err instanceof Error ? err.message : String(err);
        this.#emit({ level: "warn", kind: "hangup.failed", msg: `hang-up failed: ${error}`, data: { error } });
      });
    }, delayMs);
  }

  #resolvePending(decision: PermissionDecision): void {
    const pending = this.#pending;
    if (pending === null) return;
    pending.cancelTimer();
    this.#answerPermission(pending.requestId, decision);
    this.#pending = null;
    this.#statusChanged();
    this.#emit({
      level: "info",
      kind: "permission.resolved",
      msg: `${decision.behavior} by voice`,
      ids: { permission: pending.requestId, ...this.#requestIds(pending.delegationId) },
      data: { behavior: decision.behavior === "allow" ? "allow" : "deny" },
    });
    this.#voice({
      kind: "thinking",
      delegationId: pending.delegationId,
      content:
        decision.behavior === "allow"
          ? "Permission granted; Claude is continuing."
          : "Permission denied; Claude will work around it or stop.",
    });
  }

  async #stopClaude(): Promise<void> {
    const delegationId = this.#activeDelegationId;
    this.#emit({
      level: "info",
      kind: "interrupt.requested",
      msg: "voice agent said the stop phrase; interrupting Claude",
      ids: this.#requestIds(delegationId),
      data: {},
    });
    let interrupted = false;
    try {
      interrupted = (await this.#deps.agent()?.interrupt()) ?? false;
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.#emit({ level: "warn", kind: "interrupt.failed", msg: `interrupt failed: ${error}`, ids: this.#requestIds(delegationId), data: { error } });
    }
    this.#emit({
      level: "info",
      kind: "interrupt.sent",
      msg: interrupted ? "Claude was interrupted with Escape" : "no Escape path; queueing a stop message instead",
      ids: this.#requestIds(delegationId),
      data: { via: interrupted ? "escape" : "queued-message" },
    });
    if (interrupted) {
      this.#voice({
        kind: "thinking",
        delegationId,
        content: "Claude was interrupted and is now idle, waiting for instructions.",
      });
      // Claude Code sends no Stop for an interrupted turn, so the turn ends here.
      this.#sessionBusy = false;
      this.#activeDelegationId = null;
      this.#saidThisTurn = false;
      const pending = this.#pendingDelivery;
      if (pending !== null) {
        // The user asked Claude to stop: a request not yet taken up must not start afterwards.
        this.#forgetDelivery();
        this.#deps.agent()?.withdraw(pending.requestId);
      }
      this.#statusChanged();
      return;
    }
    try {
      const agent = this.#deps.agent();
      if (agent === null) throw new Error(NO_SESSION_BOUND);
      await agent.postMessage(queuedStopMessage(this.#userName));
      this.#voice({
        kind: "thinking",
        delegationId,
        content:
          "Claude could not be interrupted immediately; a stop message is queued and it will stop at its next tool boundary.",
      });
    } catch (err) {
      this.#voice({
        kind: "commentary",
        delegationId,
        content: `Stopping Claude failed: ${truncate(err instanceof Error ? err.message : String(err), 120)}.`,
      });
    }
  }

  // ---------------------------------------------------------------- helpers

  /**
   * Gives the agent's held permission `id` its verdict. Whether a hold was still there to answer
   * changes nothing here: one released by a re-bind or withdrawn meanwhile needs no answer.
   */
  #answerPermission(id: string, decision: PermissionDecision): void {
    this.#deps.agent()?.answerPermission(id, decision);
  }

  /** How the router's texts refer to the current call's user. */
  #user(): Addressee {
    return addressee(this.#userName);
  }

  /**
   * Sends an append to the voice model; false (and recorded) when no voice session took it. The
   * event carries the kind and the request it concerns, and its message quotes the text only for
   * commentary and thinking: instructions are the bridge's own prompts, and a permission's carry
   * its one-time codeword.
   */
  #voice(command: VoiceCommand): boolean {
    const quoted = command.kind === "instructions" ? "" : this.#quote(command.content, 80, ":");
    const ids = this.#requestIds(command.delegationId);
    const data = { kind: command.kind, chars: command.content.length };
    if (!this.#deps.sendVoice(command)) {
      this.#emit({ level: "warn", kind: "voice.command.dropped", msg: `voice offline; dropped ${command.kind}${quoted}`, ids, data });
      return false;
    }
    this.#emit({ level: "info", kind: "voice.command.sent", msg: `voice <- ${command.kind}${quoted}`, ids, data });
    return true;
  }

  /** The `request` id for `requestId` (the open delegation by default), or none. */
  #requestIds(requestId: string | null = this.#activeDelegationId): CorrelationIds {
    return requestId === null ? {} : { request: requestId };
  }

  #statusChanged(): void {
    this.#deps.onStatusChanged?.();
  }

  #emit<K extends EventKind>(event: Omit<EmitInput<K>, "src">): void {
    this.#deps.emit?.({ ...event, src: "router" });
  }

  #logTranscript(): boolean {
    return this.#deps.logTranscript ?? true;
  }

  /**
   * Spoken text as an event message may show it: ` "<text>"` (cut to `max`, after `lead` when
   * given) while the transcript is logged, and nothing when it is off.
   */
  #quote(text: string, max: number, lead = ""): string {
    return this.#logTranscript() ? `${lead} "${truncate(text, max)}"` : "";
  }

  #now(): number {
    return this.#deps.now?.() ?? Date.now();
  }

  #setTimer(fn: () => void, ms: number): () => void {
    return (this.#deps.setTimer ?? defaultSetTimer)(fn, ms);
  }
}

/** `text` with every whole-word, case-insensitive occurrence of `word` replaced by `mask`. */
function maskWord(text: string, word: string, mask: string): string {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(`\\b${escaped}\\b`, "giu"), mask);
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
