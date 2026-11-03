/**
 * The delegation router is the brain of Agent Vox. It sits between three parties and owns
 * all cross-party state:
 *
 *  - GPT-Live (voice): emits delegations and transcripts; accepts thinking/commentary/instruction
 *    appends.
 *  - Claude Code (work): receives spoken requests (by whichever path the server has to the
 *    session; the router only hands them over); reports back through hooks (`tool_used`, `stop`,
 *    `permission_request`, `permission_withdrawn`, `notification`, `prompt_submitted`), its plugin
 *    (`request_received`, `request_dropped`), the `say` tool, and the server's view of the session
 *    (bound anew, or no longer reachable).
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
import type { DeliveryState, PermissionDecision, ServerStatus, SpokenRequest, UiEvent, VoiceCommand } from "@agtvox/contracts";
import type { ClaudeEvent } from "../claude/events.js";
import { renderDelegationEnvelope } from "../claude/envelope.js";

/** Everything the router needs from the outside world, injected so it is testable in isolation. */
export interface DelegationRouterDeps {
  /**
   * Hands a spoken request to the bound Claude Code session by whatever path reaches it (its
   * plugin's pull, or the inbox socket). Resolving means handed over, not taken up: the router
   * still waits for a `request_received` event. Rejects when no path accepts it.
   */
  readonly deliverRequest: (request: SpokenRequest) => Promise<void>;
  /**
   * Takes back a spoken request nothing confirmed, so a session that only now claims it does not
   * run a request the user has already been told was lost. Optional: a server whose paths cannot
   * take anything back omits it.
   */
  readonly withdrawRequest?: (requestId: string) => void;
  /**
   * Posts a plain user message into the bound Claude Code session, for texts that are not spoken
   * requests (the queued stop message). Rejects when it cannot.
   */
  readonly postToClaude: (text: string) => Promise<void>;
  /** Sends an append to the live voice session; returns false when no voice session is up. */
  readonly sendVoice: (command: VoiceCommand) => boolean;
  /** Attempts to interrupt Claude's current turn (Escape). Resolves true on success. */
  readonly interruptClaude: () => Promise<boolean>;
  /**
   * Ends the live call because the voice model spoke the hang-up phrase, by whichever path the
   * call is on (laptop page or phone). Claude's work in the terminal is left running.
   */
  readonly hangUp: () => Promise<void>;
  /** Pushes an event to the browser companion. */
  readonly ui: (event: UiEvent) => void;
  /** Called whenever router-owned status changed; the server re-broadcasts a merged snapshot. */
  readonly onStatusChanged?: () => void;
  readonly log?: (level: "info" | "warn" | "error", message: string) => void;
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
  readonly resolve: (decision: PermissionDecision) => void;
  readonly delegationId: string | null;
  readonly cancelTimer: () => void;
}

const DEFAULT_TOOL_THROTTLE_MS = 5_000;
const DEFAULT_QUIET_FLUSH_MS = 700;
const DEFAULT_PERMISSION_HOLD_MS = 60_000;
const STOP_EXCERPT_CHARS = 300;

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
      this.#log("warn", `delegation ${id}: no spoken request text was captured; asking the voice to have it repeated`);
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
      this.#log("warn", `delegation ${id}: supersedes ${superseded}, which Claude never reported finishing`);
    }
    this.#activeDelegationId = id;
    this.#saidThisTurn = false;
    this.#statusChanged();
    // The window opens before the hand-over is awaited: the session may take the request up and
    // report it while the hand-over is still settling (the inbox post waits out a reply window).
    const startedAt = this.#now();
    this.#awaitDeliveryConfirmation(id, startedAt);
    try {
      await this.#deps.deliverRequest({ id, text: renderDelegationEnvelope(id, text, this.#userName) });
      this.#log(
        "info",
        `delegation ${id}: handed over in ${String(this.#now() - startedAt)} ms (${String(text.length)} chars) "${truncate(text, 80)}"; waiting for the session to confirm it`,
      );
      if (this.#activeDelegationId !== id) return; // already finished, or superseded meanwhile
      this.#voice({
        kind: "thinking",
        delegationId: id,
        content:
          "The request was handed to Claude Code, which is now working in the terminal. Acknowledge briefly and wait; results will arrive as commentary.",
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.#log("error", `delegation ${id}: post failed: ${message}`);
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
    this.#log("info", "resumed voice session briefed with the retained conversation");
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
      this.#log(
        "warn",
        `voice ended while delegation ${this.#activeDelegationId} was still open; Claude's result for it will not be spoken`,
      );
    }
    this.#activeDelegationId = null;
    const pending = this.#pendingDelivery;
    if (pending !== null) {
      this.#log(
        "info",
        `delegation ${pending.requestId}: the call ended ${this.#sinceHandover(pending)}, before the session confirmed it; left to run unfollowed`,
      );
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
    this.#lastSessionActivityAt = Number.NEGATIVE_INFINITY;
    const pending = this.#pendingDelivery;
    if (pending !== null) {
      this.#log(
        "warn",
        `delegation ${pending.requestId}: not confirmed ${this.#sinceHandover(pending)} when the bridge was re-bound; withdrawing it`,
      );
      this.#forgetDelivery();
      this.#deps.withdrawRequest?.(pending.requestId);
    }
    const active = this.#activeDelegationId;
    if (active !== null) {
      this.#log("info", `delegation ${active}: no longer followed after a re-bind`);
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
  onSessionUnreachable(): void {
    this.#sessionBusy = false;
    const pending = this.#pendingDelivery;
    if (pending !== null) {
      this.#withdrawUndelivered(
        pending.requestId,
        "its session is no longer running",
        `The request did not reach Claude Code: its session is no longer running. Tell ${this.#user().name} it was not received.`,
      );
    } else if (this.#activeDelegationId !== null) {
      const active = this.#activeDelegationId;
      this.#log("warn", `delegation ${active}: the session went away before its turn ended`);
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

  // ---------------------------------------------------------------- claude → router

  onClaudeEvent(event: ClaudeEvent): void {
    this.#lastSessionActivityAt = this.#now();
    switch (event.kind) {
      case "tool_used":
        this.#sessionBusy = true;
        this.#onToolUsed(event.summary);
        return;
      case "stop":
        this.#onStop(event.lastAssistantMessage);
        return;
      case "say":
        this.#onSay(event.text);
        return;
      case "permission_request":
        this.#onPermissionRequest(event);
        return;
      case "permission_withdrawn":
        this.#onPermissionWithdrawn(event.requestId);
        return;
      case "notification":
        this.#onNotification(event.notificationType, event.message);
        return;
      case "prompt_submitted":
        this.#sessionBusy = true;
        this.#log(
          "info",
          `prompt submitted in the session (${event.requestId === null ? "not a spoken request" : `request ${event.requestId}`})`,
        );
        if (event.requestId !== null) this.#onRequestReceived(event.requestId, "its UserPromptSubmit hook");
        return;
      case "request_received":
        this.#onRequestReceived(event.requestId, "its plugin");
        return;
      case "request_dropped":
        this.#onRequestDropped(event.requestId, event.reason);
        return;
    }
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
    return `${String(this.#now() - delivery.handedOverAt)} ms after handover`;
  }

  /** Stops waiting for a confirmation, whichever way the wait ended. */
  #forgetDelivery(): void {
    this.#pendingDelivery?.cancelTimer();
    this.#pendingDelivery = null;
  }

  /** `source` names who reported the request entered (its hook or its plugin), for the log. */
  #onRequestReceived(requestId: string, source: string): void {
    const pending = this.#pendingDelivery;
    if (pending?.requestId !== requestId) {
      // A second report for a request already confirmed is routine (hook and plugin both report).
      // One for a request the bridge stopped waiting on is not: it may be running after the user
      // was told it was lost.
      if (requestId !== this.#activeDelegationId) {
        this.#log("warn", `delegation ${requestId}: ${source} reports it entered, but the bridge was no longer waiting for it`);
      }
      return;
    }
    this.#forgetDelivery();
    this.#log("info", `delegation ${requestId}: entered the session ${this.#sinceHandover(pending)}, per ${source}`);
    // The request moved from delivered to taken-up (see requestsInFlight).
    this.#statusChanged();
  }

  #onRequestDropped(requestId: string, reason: string): void {
    const pending = this.#pendingDelivery;
    if (pending?.requestId !== requestId) {
      this.#log("warn", `delegation ${requestId}: the session's plugin dropped it (${reason}), but the bridge was no longer waiting for it`);
      return;
    }
    this.#forgetDelivery();
    this.#log("warn", `delegation ${requestId}: the session refused the request ${this.#sinceHandover(pending)}: ${reason}`);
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
        this.#log(
          "info",
          `delegation ${requestId}: not confirmed ${this.#sinceHandover(pending)}, but the session is mid-turn; waiting another ${String(windowMs)} ms`,
        );
        this.#awaitDeliveryConfirmation(requestId, pending.handedOverAt);
        return;
      }
      // A turn that reports nothing for this long has ended without a Stop.
      this.#log(
        "warn",
        `delegation ${requestId}: session silent for ${String(silentMs)} ms while counted busy; treating it as idle`,
      );
      this.#sessionBusy = false;
    }
    this.#withdrawUndelivered(
      requestId,
      `not confirmed ${this.#sinceHandover(pending)} and the session is idle`,
      `The request did not reach Claude Code: the session did not pick it up in time (it may be idle in a window that cannot be woken). Tell ${this.#user().name} it was not received and offer to try again.`,
    );
  }

  /**
   * Gives up on a request nothing confirmed: takes it back so a late claim cannot run it, and
   * ends its delegation with `content` for the voice model. `why` is for the log.
   */
  #withdrawUndelivered(requestId: string, why: string, content: string): void {
    if (this.#pendingDelivery?.requestId === requestId) this.#forgetDelivery();
    this.#log("warn", `delegation ${requestId}: ${why}; withdrawing it`);
    this.#deps.withdrawRequest?.(requestId);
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
    this.#log("info", `delegation ${this.#activeDelegationId}: Claude ${summary}`);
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
    this.#log(
      "info",
      requestsOwnTurn
        ? `${this.#delegationLabel()}: say "${truncate(text, 80)}"`
        : `delegation ${pending.requestId}: say from an earlier turn, before the request entered: "${truncate(text, 80)}"`,
    );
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
      this.#log(
        "info",
        `delegation ${pending.requestId}: a turn ended before the request entered; waiting for it to enter next`,
      );
      this.#saidThisTurn = false;
      this.#awaitDeliveryConfirmation(pending.requestId, pending.handedOverAt);
      return;
    }
    if (this.#activeDelegationId === null) {
      this.#log("info", "Claude finished a turn with no delegation open");
      return;
    }
    this.#log(
      "info",
      `delegation ${this.#activeDelegationId}: Claude finished (${this.#saidThisTurn ? "spoke a summary" : "said nothing"})`,
    );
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

  #onPermissionRequest(event: Extract<ClaudeEvent, { kind: "permission_request" }>): void {
    if (this.#pending !== null) {
      event.resolve({ behavior: "passthrough" });
      this.#log(
        "warn",
        `permission ${event.requestId}: another request is pending; falling through to terminal`,
      );
      return;
    }
    const announced = this.#voice({
      kind: "commentary",
      delegationId: this.#activeDelegationId,
      content: `Claude wants to ${event.description}. Ask ${this.#user().name} whether to allow it.`,
    });
    if (!announced) {
      // No voice session: nobody can say the phrase, so do not hold the terminal dialog's twin.
      event.resolve({ behavior: "passthrough" });
      this.#log("info", `permission ${event.requestId}: no voice session; falling through to terminal`);
      return;
    }
    const codeword = (this.#deps.pickCodeword ?? pickCodeword)(this.#lastCodeword);
    this.#lastCodeword = codeword;
    const holdMs = this.#deps.permissionHoldMs ?? DEFAULT_PERMISSION_HOLD_MS;
    const cancelTimer = this.#setTimer(() => {
      if (this.#pending?.requestId !== event.requestId) return;
      this.#pending = null;
      this.#statusChanged();
      this.#log("info", `permission ${event.requestId}: no voice verdict within ${String(holdMs)} ms; the terminal prompt takes over`);
      this.#permissionNowInTerminal(this.#activeDelegationId);
    }, holdMs);
    this.#pending = {
      requestId: event.requestId,
      toolName: event.toolName,
      description: event.description,
      resolve: event.resolve,
      codeword,
      delegationId: this.#activeDelegationId,
      cancelTimer,
    };
    this.#lastPermissionHandledAt = this.#now();
    this.#statusChanged();
    this.#log(
      "info",
      `permission ${event.requestId} (${this.#delegationLabel()}): Claude wants to ${event.description}; asking by voice for up to ${String(holdMs)} ms`,
    );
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
    this.#log("info", `permission ${requestId}: Claude Code stopped waiting for a voice answer`);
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
    pending.resolve({ behavior: "passthrough" });
    this.#pending = null;
    this.#statusChanged();
    const about = pending.delegationId === null ? "no delegation" : `delegation ${pending.delegationId}`;
    this.#log("info", `permission ${pending.requestId} (${about}): released to the terminal because ${why}`);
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

  #onNotification(type: string, message: string): void {
    this.#log("info", `${this.#delegationLabel()}: notification ${type}: ${truncate(message, 120)}`);
    if (type === "idle_prompt") {
      // Claude Code waits for the user's input: whatever turn was running is over, even one that
      // ended without a Stop (an interrupt in the terminal).
      this.#sessionBusy = false;
    }
    if (type === "permission_prompt") {
      // The PermissionRequest hook normally announces first; avoid a double announcement.
      if (this.#pending !== null || this.#now() - this.#lastPermissionHandledAt < 2_000) return;
      this.#voice({
        kind: "commentary",
        delegationId: this.#activeDelegationId,
        content: "Claude is waiting for a permission answer in the terminal.",
      });
      return;
    }
    this.#deps.ui({
      kind: "log",
      level: "info",
      message: `notification ${type}: ${truncate(message, 120)}`,
    });
  }

  // ---------------------------------------------------------------- triggers

  #handleAssistantSentence(sentence: string): void {
    const trigger = detectTrigger(
      sentence,
      this.#pending ? { codeword: this.#pending.codeword } : null,
    );
    if (trigger === null) return;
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
    this.#log("info", `voice agent said the hang-up phrase; ending the call in ${String(delayMs)} ms`);
    this.#cancelHangUp = this.#setTimer(() => {
      this.#deps.hangUp().catch((err: unknown) => {
        this.#log("warn", `hang-up failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }, delayMs);
  }

  #resolvePending(decision: PermissionDecision): void {
    const pending = this.#pending;
    if (pending === null) return;
    pending.cancelTimer();
    pending.resolve(decision);
    this.#pending = null;
    this.#statusChanged();
    this.#log("info", `permission ${pending.requestId}: ${decision.behavior} by voice`);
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
    this.#log("info", `${this.#delegationLabel()}: voice agent said the stop phrase; interrupting Claude`);
    let interrupted = false;
    try {
      interrupted = await this.#deps.interruptClaude();
    } catch (err) {
      this.#log("warn", `interrupt failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.#log("info", interrupted ? "Claude was interrupted with Escape" : "no Escape path; queueing a stop message instead");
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
        this.#deps.withdrawRequest?.(pending.requestId);
      }
      this.#statusChanged();
      return;
    }
    try {
      await this.#deps.postToClaude(queuedStopMessage(this.#userName));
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

  /** How the router's texts refer to the current call's user. */
  #user(): Addressee {
    return addressee(this.#userName);
  }

  /**
   * Sends an append to the voice model; false (and logged) when no voice session took it. The log
   * line names the kind and the delegation, and quotes the text only for commentary and thinking:
   * instructions are the bridge's own prompts, and a permission's carry its one-time codeword.
   */
  #voice(command: VoiceCommand): boolean {
    const about = command.delegationId === null ? "no delegation" : `delegation ${command.delegationId}`;
    const quoted = command.kind === "instructions" ? "" : `: "${truncate(command.content, 80)}"`;
    if (!this.#deps.sendVoice(command)) {
      this.#log("warn", `voice offline; dropped ${command.kind} (${about})${quoted}`);
      return false;
    }
    this.#log("info", `voice <- ${command.kind} (${about})${quoted}`);
    return true;
  }

  /** How log lines name the delegation in scope, so lines without one are still attributable. */
  #delegationLabel(): string {
    return this.#activeDelegationId === null ? "no delegation" : `delegation ${this.#activeDelegationId}`;
  }

  #statusChanged(): void {
    this.#deps.onStatusChanged?.();
  }

  #log(level: "info" | "warn" | "error", message: string): void {
    this.#deps.log?.(level, message);
  }

  #now(): number {
    return this.#deps.now?.() ?? Date.now();
  }

  #setTimer(fn: () => void, ms: number): () => void {
    return (this.#deps.setTimer ?? defaultSetTimer)(fn, ms);
  }
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
