/**
 * Server-side handle on one OpenAI GPT-Live session.
 *
 * The browser carries audio over WebRTC directly to OpenAI; this server creates the session (the
 * SDP exchange, so the API key never reaches the page) and then attaches a trusted "sideband"
 * WebSocket to it. The sideband is the control plane: it delivers delegation requests and
 * transcripts to the server and accepts context appends, mute and close commands from it.
 * API diagnostics stay on that sideband so the bridge can redact them before notifying a page.
 *
 * {@link LiveVoiceSession} translates between the SDK's wire events and a small typed surface the
 * delegation router depends on, validating payloads before exposing them to that trusted
 * surface. The sideband connection is injected as a {@link SidebandLike} so the session logic is
 * testable without a network; {@link connectSideband} is the only code that touches the real SDK
 * socket.
 *
 * @see https://developers.openai.com/api/docs/guides/live-delegation
 * @see https://developers.openai.com/api/docs/guides/voice-server-controls?api=live
 * @see https://developers.openai.com/api/docs/guides/live-conversations
 */
import { optional } from "../util/optional.js";
import OpenAI from "openai";
import type {
  DelegationCreatedEvent,
  ErrorEvent,
  InputTranscriptDeltaEvent,
  LiveCreateParams,
  LiveCreateResponse,
  MediaSessionConfig,
  OutputTranscriptDeltaEvent,
  SessionClosedEvent,
  SessionStartedEvent,
} from "openai/resources/live/live";
import type {
  ConnectClientEvent,
  ConnectServerEvent,
} from "openai/resources/live/sideband/sideband";
import { SidebandWS } from "openai/resources/live/sideband/ws";
import type { VoiceCommand } from "@agtvox/contracts";
import { OpenAiCreateError, startFailureStatus } from "./start-failure.js";

/** How long {@link LiveVoiceSession.close} waits for `session.closed` before giving up. */
export const CLOSE_TIMEOUT_MS = 15_000;

/**
 * Most transcript deltas a staged session keeps before the bridge owns it. The bound keeps memory
 * finite if the provider floods the sideband during setup; delegations are outside it, because a
 * dropped delegation is a request the voice model believes it handed off and the agent never gets.
 */
export const STAGED_TRANSCRIPT_LIMIT = 1024;

/**
 * Conversation events a staged session did not deliver: transcript deltas beyond
 * {@link STAGED_TRANSCRIPT_LIMIT}, and, when the session ended before the bridge owned it, every
 * staged event it threw away.
 */
export interface StagedConversationDrop {
  readonly transcriptDeltas: number;
  readonly delegations: number;
}

/**
 * Delay before the model speaks an automatic acknowledgement of a delegation. Gives the router a
 * moment to append its own context (which cancels the automatic one) when it has something better.
 */
export const DEFAULT_ACKNOWLEDGEMENT_DELAY_MS = 800;

/**
 * Server events a browser data channel may receive: just enough to render captions and know the
 * session started or ended. Diagnostics, delegation, appends and usage stay on the trusted
 * sideband only.
 */
export const BROWSER_VISIBLE_SERVER_EVENTS: readonly string[] = [
  "session.started",
  "session.closed",
  "session.input_transcript.delta",
  "session.output_transcript.delta",
];

/**
 * The only commands the browser may send on its data channel: ending the conversation and
 * muting its own microphone. Everything that steers the model (appends, session updates) stays
 * on the trusted sideband. Without `session.close` here, the page's End button is silently
 * rejected and the session only dies when the peer connection drops.
 */
export const BROWSER_ALLOWED_CLIENT_EVENTS: readonly string[] = [
  "session.close",
  "session.input_audio.mute",
  "session.input_audio.unmute",
];

/** Everything needed to open a Live session for one browser peer. */
export interface CreateLiveSessionOptions {
  readonly apiKey: string;
  /**
   * OpenAI project id, sent as `OpenAI-Project`. Required in practice: without it the Live
   * endpoint refuses session creation with `403 Voice session access denied` even when the
   * key itself is scoped to the project.
   */
  readonly projectId?: string | null;
  /**
   * The OpenAI GPT-Live model used to create the session.
   *
   * @see https://developers.openai.com/api/docs/models
   */
  readonly model: string;
  /** Built-in voice name; fixed for the life of the session. */
  readonly voice: string;
  /** Frontend instructions; immutable after startup (see `prompt.ts`). */
  readonly instructions: string;
  /** The browser's WebRTC SDP offer. */
  readonly sdpOffer: string;
  /** See {@link DEFAULT_ACKNOWLEDGEMENT_DELAY_MS}. */
  readonly acknowledgementDelayMs?: number;
  /** Speech wakes inference, which returns to standby after this many transcript-idle seconds. */
  readonly standby?: { readonly idleTimeoutS: number; readonly vadThreshold?: number };
  /**
   * Told each time a create the provider rate-limited is about to be tried again, so the person
   * can see why the call is taking longer. Only rate limits are retried: the provider refused
   * the request before opening a session, so a retry cannot open a second billed one.
   */
  readonly onCreateRetry?: (retry: CreateRetry) => void;
}

/** Waits before each retry of a rate-limited create; its length bounds the retries. */
export const CREATE_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000];

/** One retry of a rate-limited create. */
export interface CreateRetry {
  /** 1 for the first retry. */
  readonly attempt: number;
  /** How many retries are allowed in all. */
  readonly of: number;
  readonly delayMs: number;
}

/**
 * Builds the startup configuration for a client-delegated media session whose browser data
 * channel is limited to the allowlists above. Standby is a creation-time setting.
 */
export function buildSessionConfig(
  opts: Pick<
    CreateLiveSessionOptions,
    "model" | "voice" | "instructions" | "acknowledgementDelayMs" | "standby"
  >,
): MediaSessionConfig {
  return {
    model: opts.model,
    instructions: opts.instructions,
    delegation: {
      type: "client",
      acknowledgement_delay_ms: opts.acknowledgementDelayMs ?? DEFAULT_ACKNOWLEDGEMENT_DELAY_MS,
    },
    audio: { output: { voice: opts.voice } },
    ...(opts.standby === undefined ? {} : {
      wake_policy: {
        type: "speech",
        ...(opts.standby.vadThreshold === undefined ? {} : { vad_threshold: opts.standby.vadThreshold }),
      },
      idle_timeout_s: opts.standby.idleTimeoutS,
    }),
    client: {
      data_channel: {
        allowed_client_events: [...BROWSER_ALLOWED_CLIENT_EVENTS],
        allowed_server_events: BROWSER_VISIBLE_SERVER_EVENTS.map((type) => ({ type })),
      },
    },
  };
}

/** Events a sideband connection produces, in the shape {@link LiveVoiceSession} consumes. */
export interface SidebandEvents {
  readonly open: [];
  /** Every decoded server event, including `error` events from the API. */
  readonly event: [ConnectServerEvent];
  /** Transport-level failure (socket error, undecodable frame); not an API `error` event. */
  readonly error: [Error];
  /** The socket closed; no further events will arrive. */
  readonly close: [SidebandClose];
}

/**
 * What a sideband WebSocket said when it closed: the close code and reason from the closing
 * handshake (code 1006 means the connection was lost with no handshake), and how many client
 * events were still unsent. Only the count of unsent events is kept, never their contents.
 *
 * @see https://www.rfc-editor.org/rfc/rfc6455#section-7.4
 */
export interface SidebandClose {
  readonly code: number;
  readonly reason: string;
  readonly unsent: number;
}

/** The slice of a sideband WebSocket the session needs; implemented by {@link connectSideband} and test fakes. */
export interface SidebandLike {
  /** True only while the transport can send now, without queuing for a future connection. */
  readonly isOpen: boolean;
  on<K extends keyof SidebandEvents>(
    event: K,
    listener: (...args: SidebandEvents[K]) => void,
  ): void;
  send(event: ConnectClientEvent): void;
  close(): void;
}

/** A failure surfaced on the session's `error` event. */
export type LiveSessionError =
  | {
      /** The Live API rejected a command or reported a session error. */
      readonly source: "server";
      readonly event: ErrorEvent;
    }
  | {
      /** The sideband transport failed or delivered a malformed known event. */
      readonly source: "transport";
      readonly error: Error;
    };

/**
 * Validates the Live delegation payload. For client delegations, a missing object type uses
 * the API's default discriminator.
 * @see https://developers.openai.com/api/reference/resources/live#delegation-created-event
 */
function hasDelegationFields(event: unknown): boolean {
  if (!isRecord(event) || !isRecord(event["delegation"])) return false;
  const delegation = event["delegation"];
  return (
    event["type"] === "session.delegation.created" &&
    typeof event["event_id"] === "string" &&
    typeof event["offset_ms"] === "number" &&
    Number.isFinite(event["offset_ms"]) &&
    (event["client_event_id"] === undefined || typeof event["client_event_id"] === "string") &&
    typeof delegation["id"] === "string" &&
    (delegation["target"] === "client" ||
      delegation["target"] === "responses" ||
      delegation["target"] === "decisions") &&
    (delegation["type"] === "delegation" ||
      (delegation["target"] === "client" && delegation["type"] === undefined)) &&
    (delegation["response_id"] === undefined || typeof delegation["response_id"] === "string")
  );
}

/** Validates the text and timeline fields consumed by the transcript and consent paths. */
function hasTranscriptFields(event: unknown): boolean {
  return isRecord(event) && typeof event["delta"] === "string" &&
    typeof event["start_ms"] === "number" && Number.isFinite(event["start_ms"]) &&
    typeof event["end_ms"] === "number" && Number.isFinite(event["end_ms"]);
}

/** Validates the fields logged and forwarded to surfaces when the service reports an error. */
function hasServerErrorFields(event: unknown): boolean {
  if (!isRecord(event)) return false;
  const error = event["error"];
  return isRecord(error) && typeof error["code"] === "string" && typeof error["message"] === "string" &&
    (event["client_event_id"] === undefined || typeof event["client_event_id"] === "string");
}

/** Whether an untrusted decoded JSON value has named fields that can be validated individually. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The most bytes of a WebSocket close reason the log keeps. The protocol already limits a close
 * frame's reason to 123 bytes (a control frame carries at most 125, two of them the code); the
 * log states the bound itself instead of relying on the socket library to enforce it.
 *
 * @see https://www.rfc-editor.org/rfc/rfc6455#section-5.5
 */
export const CLOSE_REASON_MAX_BYTES = 123;

/** `reason` cut to at most {@link CLOSE_REASON_MAX_BYTES} UTF-8 bytes, never mid-character. */
export function boundCloseReason(reason: string): string {
  const bytes = Buffer.from(reason, "utf8");
  if (bytes.length <= CLOSE_REASON_MAX_BYTES) return reason;
  // A cut inside a multi-byte character decodes to U+FFFD at the end; drop it.
  return bytes.subarray(0, CLOSE_REASON_MAX_BYTES).toString("utf8").replace(/\uFFFD+$/u, "");
}

/** Events emitted by {@link LiveVoiceSession}. */
export interface LiveSessionEvents {
  readonly sidebandOpen: [];
  readonly started: [SessionStartedEvent];
  readonly closeTimedOut: [];
  readonly appendAccepted: [string];
  readonly paused: [ConnectServerEvent.SessionPaused];
  readonly resumed: [ConnectServerEvent.SessionResumed];
  /** The voice model asked for backend work; the event carries no request text. */
  readonly delegation: [DelegationCreatedEvent];
  /** A fragment of the user's speech. Fragments do not delimit turns. */
  readonly inputTranscript: [InputTranscriptDeltaEvent];
  /** A fragment of the model's speech. */
  readonly outputTranscript: [OutputTranscriptDeltaEvent];
  /**
   * Staged conversation events were not delivered. Reported once per staging, when it ends
   * (promotion or the session finishing), and only when something was dropped.
   */
  readonly stagedConversationDropped: [StagedConversationDrop];
  /** Emitted only when a listener is attached; otherwise the failure is dropped, never thrown. */
  readonly error: [LiveSessionError];
  /** The session finished finalizing (any reason, including our own close request). */
  readonly closed: [SessionClosedEvent];
  /** The sideband socket went away. The Live session may still be running without control. */
  readonly disconnected: [SidebandClose];
}

/** One conversation event held while a session is staged. */
interface StagedEvent {
  readonly kind: "delegation" | "transcript";
  readonly deliver: () => void;
}

type Listener<Args extends readonly unknown[]> = (...args: Args) => void;

/** Only validated standby transitions may change permission routing and reply timing. */
function hasTransitionIds(event: { readonly event_id: unknown; readonly client_event_id?: unknown }): boolean {
  return typeof event.event_id === "string" && event.event_id.length > 0
    && (event.client_event_id === undefined || (typeof event.client_event_id === "string" && event.client_event_id.length > 0));
}

/**
 * Minimal type-safe emitter: listener signatures are derived from an event-to-arguments map.
 * Unlike `node:events`, emitting `error` with no listener is a no-op rather than a throw.
 */
class TypedEmitter<E extends { readonly [K in keyof E]: readonly unknown[] }> {
  #listeners: { [K in keyof E]?: Set<Listener<E[K]>> } = {};

  on<K extends keyof E>(event: K, listener: Listener<E[K]>): this {
    (this.#listeners[event] ??= new Set()).add(listener);
    return this;
  }

  off<K extends keyof E>(event: K, listener: Listener<E[K]>): this {
    this.#listeners[event]?.delete(listener);
    return this;
  }

  protected emit<K extends keyof E>(event: K, ...args: E[K]): void {
    for (const listener of [...(this.#listeners[event] ?? [])]) listener(...args);
  }
}

/** Dependencies of {@link LiveVoiceSession}; the sideband is injected for testability. */
export interface LiveVoiceSessionInit {
  readonly sessionId: string;
  /** SDP answer the browser must apply as its remote description. */
  readonly sdpAnswer: string;
  readonly sideband: SidebandLike;
  /** Overrides {@link CLOSE_TIMEOUT_MS}. */
  readonly closeTimeoutMs?: number;
  /** Reattaches to the same provider session solely to close media after losing its sideband. */
  readonly reattach?: () => SidebandLike;
}

/** The OpenAI key and project a Live session is created with. */
export interface LiveCredentials {
  readonly apiKey: string;
  readonly projectId: string | null;
}

/** Network seams of {@link LiveVoiceSession.create}, replaceable in tests. */
export interface LiveSessionDeps {
  /**
   * Creates the session. `credentials` are the ones the call is made with: OpenAI's own client was
   * built with them already, and a stand-in uses them to answer as OpenAI would (a refused key).
   */
  readonly createSession: (params: LiveCreateParams, credentials: LiveCredentials, signal?: AbortSignal) => PromiseLike<LiveCreateResponse>;
  readonly connect: (sessionId: string) => SidebandLike;
}

/**
 * One running Live session as seen by the server. Emits typed events for what the voice model and
 * user do, and accepts {@link VoiceCommand}s to steer the model. Owns the sideband connection for
 * its lifetime.
 */
export class LiveVoiceSession extends TypedEmitter<LiveSessionEvents> {
  /** Opaque Live session id (keep unchanged, including prefix). */
  readonly sessionId: string;
  /** SDP answer for the browser's peer connection. */
  readonly sdpAnswer: string;

  readonly #sideband: SidebandLike;
  readonly #closeTimeoutMs: number;
  readonly #reattach: (() => SidebandLike) | undefined;
  #commandCount = 0;
  #closePromise: Promise<void> | null = null;
  #resolveClose: (() => void) | null = null;
  #finished = false;
  #providerStarted = false;
  #stagedConversation: StagedEvent[] | null = null;
  #stagedTranscripts = 0;
  #droppedTranscripts = 0;

  /** Keeps early conversation input until bridge ownership and routing are ready. */
  stageConversation(): void {
    this.#stagedConversation = [];
    this.#stagedTranscripts = 0;
    this.#droppedTranscripts = 0;
  }

  /** Replays conversation events in their arrival order once the bridge owns the session. */
  promoteConversation(): void {
    const pending = this.#stagedConversation;
    if (pending === null) return;
    this.#stagedConversation = null;
    this.#reportStagedDrop(0);
    pending.forEach(({ deliver }) => { deliver(); });
  }

  #conversation(kind: StagedEvent["kind"], deliver: () => void): void {
    const staged = this.#stagedConversation;
    if (staged === null) {
      deliver();
      return;
    }
    if (kind === "transcript") {
      if (this.#stagedTranscripts >= STAGED_TRANSCRIPT_LIMIT) {
        this.#droppedTranscripts += 1;
        return;
      }
      this.#stagedTranscripts += 1;
    }
    staged.push({ kind, deliver });
  }

  /** Ends staging without delivering anything, reporting every staged event as dropped. */
  #discardStagedConversation(): void {
    const staged = this.#stagedConversation;
    if (staged === null) return;
    this.#stagedConversation = null;
    const delegations = staged.filter((event) => event.kind === "delegation").length;
    this.#droppedTranscripts += staged.length - delegations;
    this.#reportStagedDrop(delegations);
  }

  #reportStagedDrop(delegations: number): void {
    const transcriptDeltas = this.#droppedTranscripts;
    this.#droppedTranscripts = 0;
    if (transcriptDeltas > 0 || delegations > 0) this.emit("stagedConversationDropped", { transcriptDeltas, delegations });
  }
  /** Transport errors emitted synchronously by SDK send must count as refused handoffs. */
  #transportErrors = 0;

  constructor(init: LiveVoiceSessionInit) {
    super();
    this.sessionId = init.sessionId;
    this.sdpAnswer = init.sdpAnswer;
    this.#sideband = init.sideband;
    this.#closeTimeoutMs = init.closeTimeoutMs ?? CLOSE_TIMEOUT_MS;
    this.#reattach = init.reattach;
    this.#sideband.on("open", () => { this.emit("sidebandOpen"); });
    this.#sideband.on("event", (event) => {
      this.#handle(event);
    });
    this.#sideband.on("error", (error) => {
      if (this.#finished) return;
      this.#transportErrors += 1;
      this.emit("error", { source: "transport", error });
    });
    this.#sideband.on("close", (close) => {
      this.#finish();
      this.emit("disconnected", close);
    });
  }

  /** Whether the sideband or the service has already ended this session. */
  get finished(): boolean {
    return this.#finished;
  }

  /** The bridge can control the replacement before the phone receives its SDP answer. */
  get sidebandOpen(): boolean {
    return this.#canSendAppend();
  }

  /** The provider reported its session lifecycle start on the sideband. */
  get providerStarted(): boolean {
    return this.#providerStarted;
  }

  /** Waits for the control socket so the bridge can close an unsuccessful setup. */
  async waitForSideband(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.sidebandOpen) return;
    const event = "sidebandOpen";
    const closed = new Error("The phone voice session closed before it was ready.");
    if (this.finished) throw closed;
    return new Promise<void>((resolve, reject) => {
      const cleanup = (): void => {
        this.off(event, ready);
        this.off("closed", disconnect);
        this.off("disconnected", disconnect);
        signal.removeEventListener("abort", abort);
      };
      const ready = (): void => {
        cleanup();
        resolve();
      };
      const disconnect = (): void => {
        cleanup();
        reject(closed);
      };
      const abort = (): void => {
        cleanup();
        reject(new Error("Waiting for the phone voice session was cancelled.", { cause: signal.reason }));
      };
      this.on(event, ready);
      this.on("closed", disconnect);
      this.on("disconnected", disconnect);
      signal.addEventListener("abort", abort, { once: true });
    });
  }

  /**
   * Creates the Live session from the browser's SDP offer and attaches the sideband.
   * An OpenAI create failure is surfaced as an OpenAiCreateError.
   */
  static async create(
    opts: CreateLiveSessionOptions,
    deps?: LiveSessionDeps,
    signal?: AbortSignal,
  ): Promise<LiveVoiceSession> {
    const credentials: LiveCredentials = { apiKey: opts.apiKey, projectId: opts.projectId ?? null };
    const resolved = deps ?? openAiDeps(credentials.apiKey, credentials.projectId);
    const params: LiveCreateParams = {
      session: buildSessionConfig(opts),
      transport: { type: "webrtc", sdp: opts.sdpOffer },
    };
    let created: LiveCreateResponse;
    for (let attempt = 0; ; attempt += 1) {
      try {
        created = await resolved.createSession(params, credentials, signal);
        break;
      } catch (err) {
        const delayMs = CREATE_RETRY_DELAYS_MS[attempt];
        if (delayMs === undefined || startFailureStatus(err) !== 429 || new OpenAiCreateError(err).detail?.code === "insufficient_quota" || signal?.aborted === true) {
          throw new OpenAiCreateError(err);
        }
        opts.onCreateRetry?.({ attempt: attempt + 1, of: CREATE_RETRY_DELAYS_MS.length, delayMs });
        await abortableDelay(delayMs, signal);
        if (isAborted(signal)) throw new OpenAiCreateError(err);
      }
    }
    return new LiveVoiceSession({
      sessionId: created.session.id,
      sdpAnswer: created.transport.sdp,
      sideband: resolved.connect(created.session.id),
      reattach: () => resolved.connect(created.session.id),
    });
  }

  /** Best-effort close of the existing provider media after its original sideband is gone. */
  async closeDetachedMedia(): Promise<boolean> {
    if (this.#reattach === undefined) return false;
    let cleanup: LiveVoiceSession | null = null;
    try {
      cleanup = new LiveVoiceSession({
        sessionId: this.sessionId, sdpAnswer: "", sideband: this.#reattach(), closeTimeoutMs: 5000,
      });
      await cleanup.waitForSideband(AbortSignal.timeout(5000));
      let confirmed = false;
      cleanup.on("closed", () => { confirmed = true; });
      await cleanup.close();
      return confirmed;
    } catch {
      return false;
    } finally {
      if (cleanup !== null) cleanup.#finish();
    }
  }

  /**
   * Sends a context append to the model and returns the `event_id` (`vc_<n>`) it was tagged with,
   * so an `error` event's `client_event_id` can be matched to the command that caused it.
   */
  send(command: VoiceCommand): string {
    const eventId = this.#nextEventId();
    this.#sideband.send({
      type: APPEND_EVENT_TYPE[command.kind],
      delegation_id: command.delegationId,
      content: command.content,
      event_id: eventId,
    });
    return eventId;
  }

  /**
   * Hands an append to a live transport now, never the SDK's connecting queue. Closing sessions
   * cannot accept replies even while their socket is open. Success proves local handoff only:
   * the API supplies no acknowledgement that the user heard the resulting audio.
   */
  trySend(command: VoiceCommand): boolean {
    return this.tryAppend(command) !== null;
  }

  /** Returns the append's correlation ID on local handoff. */
  tryAppend(command: VoiceCommand): string | null {
    if (!this.#canSendAppend()) return null;
    const errorsBefore = this.#transportErrors;
    try {
      const id = this.send(command);
      // The SDK reports synchronous send failures through its error channel instead of throwing.
      return this.#transportErrors === errorsBefore && this.#canSendAppend() ? id : null;
    } catch {
      // A transport that failed during handoff must not turn a dropped reply into success.
      return null;
    }
  }

  /** Whether an append would be handed to the transport now; a refused append can be retried once it is. */
  get canAppend(): boolean {
    return this.#canSendAppend();
  }

  /** Re-read lifecycle and transport after send: synchronous callbacks can have closed either. */
  #canSendAppend(): boolean {
    return !this.#finished && this.#closePromise === null && this.#sideband.isOpen;
  }

  /** Stops sending the user's microphone audio to the model; the session stays open. */
  mute(): void {
    this.#sideband.send({ type: "session.input_audio.mute", event_id: this.#nextEventId() });
  }

  /** Resumes sending the user's microphone audio to the model. */
  unmute(): void {
    this.#sideband.send({ type: "session.input_audio.unmute", event_id: this.#nextEventId() });
  }

  /**
   * Asks the session to finish and resolves once `session.closed` arrives, the sideband drops, or
   * the close timeout elapses; then releases the sideband. Idempotent: concurrent and repeated
   * calls share one handshake.
   */
  close(): Promise<void> {
    if (this.#closePromise !== null) return this.#closePromise;
    this.#closePromise = new Promise<void>((resolve) => {
      if (this.#finished) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        this.emit("closeTimedOut");
        this.#finish();
      }, this.#closeTimeoutMs);
      this.#resolveClose = () => {
        clearTimeout(timer);
        resolve();
      };
      this.#sideband.send({ type: "session.close", event_id: this.#nextEventId() });
    });
    return this.#closePromise;
  }

  #nextEventId(): string {
    this.#commandCount += 1;
    return `vc_${String(this.#commandCount)}`;
  }

  /** Marks the session over, releases the sideband and unblocks a pending {@link close}. */
  #finish(): void {
    if (this.#finished) return;
    this.#finished = true;
    this.#discardStagedConversation();
    this.#sideband.close();
    this.#resolveClose?.();
  }

  /** Keep malformed payload values out of diagnostics, logs and surfaces. */
  #malformedEvent(type: ConnectServerEvent["type"]): void {
    this.emit("error", {
      source: "transport",
      error: new Error(`Invalid ${type} event from the Live sideband`),
    });
  }

  #handle(event: ConnectServerEvent): void {
    // Late close reasons still serve diagnostics. Other events belong to the retired call.
    if (this.#finished && event.type !== "session.closed") return;
    switch (event.type) {
      case "session.commentary.appended":
        if (typeof event.client_event_id === "string") this.emit("appendAccepted", event.client_event_id);
        break;
      case "session.started":
        this.#providerStarted = true;
        this.emit("started", event);
        break;
      case "session.paused":
        if (hasTransitionIds(event)) this.emit("paused", event);
        break;
      case "session.resumed":
        if (hasTransitionIds(event)) this.emit("resumed", event);
        break;
      case "session.delegation.created":
        if (!hasDelegationFields(event)) {
          this.#malformedEvent("session.delegation.created");
          break;
        }
        this.#conversation("delegation", () => {
          this.emit("delegation", { ...event, delegation: { ...event.delegation, type: "delegation" } });
        });
        break;
      case "session.input_transcript.delta":
        if (!hasTranscriptFields(event)) {
          this.#malformedEvent(event.type);
          break;
        }
        this.#conversation("transcript", () => { this.emit("inputTranscript", event); });
        break;
      case "session.output_transcript.delta":
        if (!hasTranscriptFields(event)) {
          this.#malformedEvent(event.type);
          break;
        }
        this.#conversation("transcript", () => { this.emit("outputTranscript", event); });
        break;
      case "session.closed":
        this.emit("closed", event);
        this.#finish();
        break;
      case "error":
        if (hasServerErrorFields(event)) this.emit("error", { source: "server", event });
        else this.#malformedEvent(event.type);
        break;
      default:
        break;
    }
  }
}

/** Wire event type for each kind of context append. */
const APPEND_EVENT_TYPE = {
  thinking: "session.thinking.append",
  commentary: "session.commentary.append",
  instructions: "session.instructions.append",
} as const satisfies Record<VoiceCommand["kind"], string>;

/**
 * Where the key, the project and the call's audio offer are sent. Always stated, because the SDK
 * otherwise takes `OPENAI_BASE_URL` from the environment, and whoever controls that variable
 * would receive them.
 */
export const OPENAI_BASE_URL = "https://api.openai.com/v1";

/**
 * Builds the OpenAI client for {@link OPENAI_BASE_URL}; `project` makes the SDK send the
 * `OpenAI-Project` header.
 */
export function createOpenAiClient(apiKey: string, projectId: string | null): OpenAI {
  return new OpenAI({
    apiKey,
    baseURL: OPENAI_BASE_URL,
    // SDK debug output can include request bodies and headers outside the event log.
    logLevel: "off",
    ...optional({ project: projectId }, true),
  });
}

/** Whether `signal` has aborted; a function so a check after an await is not narrowed away. */
function isAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true;
}

/** Resolves after `ms`, or as soon as `signal` aborts (the caller then sees the abort). */
function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** Production network seams backed by the OpenAI SDK. */
function openAiDeps(apiKey: string, projectId: string | null): LiveSessionDeps {
  const client = createOpenAiClient(apiKey, projectId);
  return {
    // The SDK's own retries are off: it would also retry 5xx and dropped connections, which can follow
    // a session the provider already opened. Rate limits are retried by `create`, visibly.
    createSession: (params, _credentials, signal) => client.live.create(params, { maxRetries: 0, signal }),
    connect: (sessionId) => connectSideband(client, sessionId),
  };
}

/** Listener registry for the adapter returned by {@link connectSideband}. */
class SidebandAdapter extends TypedEmitter<SidebandEvents> implements SidebandLike {
  readonly #ws: SidebandWS;

  constructor(ws: SidebandWS) {
    super();
    this.#ws = ws;
    ws.socket.once("open", () => { this.emit("open"); });
    ws.on("event", (event) => {
      this.emit("event", event);
    });
    ws.on("error", (error) => {
      // API `error` events are already delivered through "event"; the SDK repeats them here
      // wrapped with the original attached. Forward only genuine transport failures.
      if (error.error === undefined) this.emit("error", error);
    });
    ws.on("close", (code, reason, unsent) => {
      this.emit("close", { code, reason, unsent: unsent.length });
    });
  }

  /** WebSocket OPEN: SDK sends in CONNECTING would queue and can be lost before opening. */
  get isOpen(): boolean {
    return this.#ws.socket.readyState === 1;
  }

  send(event: ConnectClientEvent): void {
    this.#ws.send(event);
  }

  close(): void {
    this.#ws.close();
  }
}

/**
 * Attaches the SDK's sideband WebSocket to an existing Live session. The only place that
 * touches the real socket; everything else goes through {@link SidebandLike}.
 */
export function connectSideband(client: OpenAI, sessionId: string): SidebandLike {
  return new SidebandAdapter(new SidebandWS(client, { session_id: sessionId }));
}
