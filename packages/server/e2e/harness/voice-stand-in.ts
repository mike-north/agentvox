/**
 * A scripted stand-in for GPT-Live, for the call test loop's Tier A.
 *
 * It plays both halves of what OpenAI does for one call:
 *  - **The media leg.** `createSession` answers the page's WebRTC offer with a real peer
 *    connection (werift, in this process), so the page's microphone track, its `oai-events` data
 *    channel and its wait for `session.started` all run as they do against OpenAI. Audio from the
 *    page's (fake) microphone is counted, never recognized.
 *  - **The sideband.** `connect` returns a {@link SidebandLike} the bridge drives exactly as it
 *    drives OpenAI's: the stand-in emits the events a scenario scripts (transcripts, delegations,
 *    the close) and records every command the bridge sends (commentary, thinking, instructions).
 *
 * Input and output transcripts reset the standby countdown, including during pending work.
 * A scripted user utterance wakes a paused call.
 *
 * What the model would decide (to delegate, what to say, when to speak a trigger phrase) is the
 * scenario's script; that is the line between Tier A and Tier B. Nothing here is reachable from
 * the shipped `vox`: the bridge only meets it through the `liveSessionDeps` seam the launcher
 * passes in.
 *
 * @see https://developers.openai.com/api/docs/guides/live-delegation
 * @see https://developers.openai.com/api/docs/guides/voice-webrtc?api=live
 */
import type { LiveCreateParams, LiveCreateResponse } from "openai/resources/live/live";
import type { ConnectClientEvent, ConnectServerEvent } from "openai/resources/live/sideband/sideband";
import type { LiveSessionDeps, SidebandEvents, SidebandLike } from "../../src/openai/live-session.js";
import { SUSTAINED_VOICED_PACKETS } from "./run-checks.js";
import { createPeer, type WeriftDataChannel, type WeriftPeerConnection } from "./werift.js";

/** One command the bridge sent the "model" on the sideband, as the stand-in recorded it. */
export interface RecordedCommand {
  /** Milliseconds since the stand-in was created. */
  readonly atMs: number;
  /** The wire type, e.g. `session.commentary.append`. */
  readonly type: string;
  /** The delegation the command was keyed to, when it had one. */
  readonly delegationId: string | null;
  /** The append's text, when the command carried one. */
  readonly content: string | null;
  /**
   * The command's own `event_id`, when it carried one: speech the model says for an append names
   * it as `client_event_id`, which is how the bridge attributes speech to a notice.
   */
  readonly eventId: string | null;
}

/** What the stand-in saw and did during one run; the scenario's evidence about the "model". */
export interface StandInRecord {
  /** Calls the bridge created, in order, by stand-in session id. */
  readonly sessions: string[];
  /** Every sideband command the bridge sent, in order. */
  readonly commands: RecordedCommand[];
  /**
   * RTP audio packets received from the page's microphone and their payload bytes, and how many
   * were voiced: Opus spends a few dozen bytes on a 20 ms frame of silence and well over
   * {@link VOICED_PAYLOAD_BYTES} on one of speech, so voiced packets show the request audio arrived.
   */
  readonly audio: {
    packets: number;
    bytes: number;
    voiced: number;
    firstPacketMs: number | null;
    firstVoicedMs: number | null;
    /** The payload sizes of the first {@link LEADING_PACKETS} packets, in arrival order. */
    leadingSizes: number[];
    /**
     * Where voiced packets fell (index in the stream and arrival time), from the first until the
     * first run of {@link SUSTAINED_VOICED_PACKETS} in a row, which is where sound starts; at most
     * {@link VOICED_RECORD_LIMIT}.
     */
    voicedAt: { index: number; ms: number; bytes: number }[];
  };
  /**
   * Everything the "model" received, as raw text: each call's creation request (its SDP left out),
   * every sideband command and every message the page sent on the data channel. A scenario-wide
   * check reads this for anything that must never reach the voice model, such as a reply token.
   */
  readonly received: string[];
  /** Event types the stand-in sent, in order (on the sideband, the data channel, or both). */
  readonly sent: string[];
  /**
   * Command types the bridge sent while the sideband was refusing ({@link VoiceStandIn.refuseAppends}),
   * in order: each is one the bridge handed a transport that could not take it, so it was lost.
   */
  readonly lostWhileRefusing: string[];
}

type Listener<Args extends readonly unknown[]> = (...args: Args) => void;

/** The fake sideband: a {@link SidebandLike} whose server events the stand-in emits on cue. */
export class StandInSideband implements SidebandLike {
  readonly #listeners: { [K in keyof SidebandEvents]: Listener<SidebandEvents[K]>[] } = {
    open: [],
    event: [],
    error: [],
    close: [],
  };
  readonly #onSend: (event: ConnectClientEvent) => void;
  readonly #onLost: (event: ConnectClientEvent) => void;
  /** Set once the socket has closed for good. */
  closed = false;
  /**
   * Set while the socket is briefly not writable without having closed: the bridge sees it as
   * not open, so it refuses to append and retries, and a command sent anyway is lost.
   */
  refusing = false;

  constructor(onSend: (event: ConnectClientEvent) => void, onLost: (event: ConnectClientEvent) => void) {
    this.#onSend = onSend;
    this.#onLost = onLost;
  }

  /** What the bridge reads to decide whether an append would reach the model now. */
  get isOpen(): boolean {
    return !this.closed && !this.refusing;
  }

  on<K extends keyof SidebandEvents>(event: K, listener: (...args: SidebandEvents[K]) => void): void {
    this.#listeners[event].push(listener);
  }

  send(event: ConnectClientEvent): void {
    if (this.refusing && !this.closed) this.#onLost(event);
    if (!this.isOpen) return;
    this.#onSend(event);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const listener of this.#listeners.close) listener({ code: 1000, reason: "", unsent: 0 });
  }

  /** Delivers one server event to the bridge, as OpenAI's socket would. */
  emit(event: ConnectServerEvent): void {
    if (this.closed) return;
    for (const listener of this.#listeners.event) listener(event);
  }
}

/** One call the bridge created through the stand-in: its peer, channel and sideband. */
interface StandInCall {
  readonly id: string;
  readonly peer: WeriftPeerConnection;
  readonly sideband: StandInSideband;
  channel: WeriftDataChannel | null;
  /** Resolves when the page's data channel is open. */
  readonly channelOpen: Promise<void>;
  /** Milliseconds into the call, as GPT-Live's offsets count them. */
  readonly startedAt: number;
  readonly idleMs: number | null;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  paused: boolean;
}

/** Payload size above which an Opus packet carries sound rather than silence (see {@link StandInRecord.audio}). */
export const VOICED_PAYLOAD_BYTES = 60;

/** How many leading packets the record keeps the size of. */
export const LEADING_PACKETS = 50;

/**
 * A backstop on how many voiced packets the record keeps the place of. The record stops on its own
 * once it holds the start of sound, so stray loud packets in the leading silence (at most the
 * silence's 600 or so) never push the request's words out; this only bounds a stream that never
 * sustains sound at all: a minute of packets.
 */
export const VOICED_RECORD_LIMIT = 3000;

/** Whether `voicedAt` ends with {@link SUSTAINED_VOICED_PACKETS} packets in a row: it holds where sound starts. */
function holdsSoundStart(voicedAt: readonly { readonly index: number }[]): boolean {
  const last = voicedAt.at(-1);
  const first = voicedAt.at(-SUSTAINED_VOICED_PACKETS);
  return last !== undefined && first !== undefined && voicedAt.length >= SUSTAINED_VOICED_PACKETS && last.index - first.index === SUSTAINED_VOICED_PACKETS - 1;
}

/** The stand-in's microphone record; see {@link StandInRecord.audio}. */
export type AudioRecord = StandInRecord["audio"];

/** Notes one received microphone packet of `bytes` payload, arriving `ms` after the stand-in started. */
export function noteAudioPacket(audio: AudioRecord, bytes: number, ms: number): void {
  if (audio.leadingSizes.length < LEADING_PACKETS) audio.leadingSizes.push(bytes);
  audio.packets += 1;
  audio.bytes += bytes;
  audio.firstPacketMs ??= ms;
  if (bytes > VOICED_PAYLOAD_BYTES) {
    if (audio.voicedAt.length < VOICED_RECORD_LIMIT && !holdsSoundStart(audio.voicedAt)) audio.voicedAt.push({ index: audio.packets - 1, ms, bytes });
    audio.voiced += 1;
    audio.firstVoicedMs ??= ms;
  }
}

/**
 * When the user's words were spoken, on the call's timeline, for words said `atMs` into the call:
 * ending then and, unless `spokenForMs` says they took time, starting then too. Never backdated
 * past what the scenario says, since the bridge orders turns, cuts and replies by these stamps.
 */
export function userSpeechSpan(atMs: number, spokenForMs = 0): { start_ms: number; end_ms: number } {
  return { start_ms: Math.max(0, atMs - spokenForMs), end_ms: atMs };
}

/** How long a stand-in wait lasts before it fails the scenario, unless the scenario says otherwise. */
export const DEFAULT_WAIT_MS = 60_000;

/** The scripted voice model. One per run; it serves every call the bridge creates in that run. */
export class VoiceStandIn {
  readonly record: StandInRecord = {
    sessions: [],
    commands: [],
    audio: { packets: 0, bytes: 0, voiced: 0, firstPacketMs: null, firstVoicedMs: null, leadingSizes: [], voicedAt: [] },
    sent: [],
    received: [],
    lostWhileRefusing: [],
  };
  readonly #createdAt = Date.now();
  readonly #calls = new Map<string, StandInCall>();
  #current: StandInCall | null = null;
  #eventCounter = 0;
  #delegationCounter = 0;
  readonly #waiters = new Set<() => void>();
  /** Set by {@link close}: no wait outlives the run, so a timed-out scenario stops waiting at once. */
  #closed = false;

  /** The seam the bridge is composed with in place of OpenAI's API. */
  readonly deps: LiveSessionDeps = {
    createSession: (params) => this.#create(params),
    connect: (sessionId) => {
      const call = this.#calls.get(sessionId);
      if (call === undefined) throw new Error(`stand-in: no session ${sessionId}`);
      return call.sideband;
    },
  };

  async #create(params: LiveCreateParams): Promise<LiveCreateResponse> {
    const offer = params.transport.sdp;
    this.record.received.push(JSON.stringify({ ...params, transport: { ...params.transport, sdp: "(left out)" } }));
    const id = `standin_${String(this.#calls.size + 1)}`;
    const peer = await createPeer();
    peer.onTrack.subscribe((track) => {
      track.onReceiveRtp.subscribe((rtp) => {
        noteAudioPacket(this.record.audio, rtp.payload.length, Date.now() - this.#createdAt);
        this.#wake();
      });
    });
    let markOpen: () => void = () => undefined;
    const channelOpen = new Promise<void>((resolve) => {
      markOpen = resolve;
    });
    const sideband = new StandInSideband((event) => {
      this.#recordCommand(event);
      if (event.type === "session.close") this.#closeCall(call, "close_requested");
      if (event.type === "session.commentary.append" || event.type === "session.thinking.append" ||
          event.type === "session.instructions.append") {
        const at = Date.now() - call.startedAt;
        const ack = {
          type: `${event.type}ed` as const,
          event_id: this.#eventId(),
          start_ms: at,
          end_ms: at,
          ...(typeof event.event_id === "string" ? { client_event_id: event.event_id } : {}),
        };
        // Acknowledge after the bridge has registered the command ID. A socket that stopped
        // taking writes can still deliver an acknowledgement for an append it accepted.
        queueMicrotask(() => {
          if (!call.sideband.closed) this.#both(call, ack, false);
        });
      }
    }, (event) => {
      this.record.lostWhileRefusing.push(event.type);
    });
    const idleS = params.session.idle_timeout_s;
    const call: StandInCall = {
      id, peer, sideband, channel: null, channelOpen, startedAt: Date.now(),
      idleMs: params.session.wake_policy?.type === "speech" && typeof idleS === "number" ? idleS * 1000 : null,
      idleTimer: undefined, paused: false,
    };
    peer.onDataChannel.subscribe((channel) => {
      call.channel = channel;
      const opened = (): void => {
        markOpen();
        this.#wake();
      };
      if (channel.readyState === "open") opened();
      channel.stateChanged.subscribe((state) => {
        if (state === "open") opened();
      });
      channel.onMessage.subscribe((data) => {
        this.#fromPage(call, typeof data === "string" ? data : new TextDecoder().decode(data));
      });
    });
    await peer.setRemoteDescription({ type: "offer", sdp: offer });
    await peer.setLocalDescription(await peer.createAnswer());
    const answer = peer.localDescription?.sdp;
    if (answer === undefined) throw new Error("stand-in: no SDP answer");
    this.#calls.set(id, call);
    this.#current = call;
    this.record.sessions.push(id);
    // The model is up once the page's channel opens: announce it on both legs, as GPT-Live does.
    void channelOpen.then(() => {
      this.#both(call, { type: "session.started", event_id: this.#eventId(), session: { id } } as unknown as ConnectServerEvent);
      this.#armIdle(call);
    });
    return { session: { id }, transport: { type: "webrtc", sdp: answer } };
  }

  /** The page's own commands on the data channel: only ending and muting are allowed there. */
  #fromPage(call: StandInCall, raw: string): void {
    this.record.received.push(raw);
    let type: unknown;
    try {
      type = (JSON.parse(raw) as { type?: unknown }).type;
    } catch {
      return;
    }
    if (type === "session.close") this.#closeCall(call, "close_requested");
  }

  #recordCommand(event: ConnectClientEvent): void {
    this.record.received.push(JSON.stringify(event));
    const fields = event as { delegation_id?: unknown; content?: unknown; event_id?: unknown };
    this.record.commands.push({
      atMs: Date.now() - this.#createdAt,
      type: event.type,
      delegationId: typeof fields.delegation_id === "string" ? fields.delegation_id : null,
      content: typeof fields.content === "string" ? fields.content : null,
      eventId: typeof fields.event_id === "string" ? fields.event_id : null,
    });
    this.#wake();
  }

  /** Standby follows transcript silence, including when an unfinished request has no transcript. */
  #armIdle(call: StandInCall): void {
    clearTimeout(call.idleTimer);
    if (call.idleMs === null || call.paused || call.sideband.closed) return;
    call.idleTimer = setTimeout(() => {
      call.paused = true;
      this.#both(call, { type: "session.paused", event_id: this.#eventId() });
    }, call.idleMs);
  }

  #closeCall(call: StandInCall, reason: "close_requested" | "remote_hangup"): void {
    if (call.sideband.closed) return;
    clearTimeout(call.idleTimer);
    this.#both(call, {
      type: "session.closed",
      event_id: this.#eventId(),
      reason,
      session: { id: call.id },
      usage: {},
    } as unknown as ConnectServerEvent);
    call.sideband.close();
    void call.peer.close();
    if (this.#current === call) this.#current = null;
  }

  #eventId(): string {
    this.#eventCounter += 1;
    return `standin_ev_${String(this.#eventCounter)}`;
  }

  /** Sends one event to the bridge (sideband) and, when it is browser-visible, to the page. */
  #both(call: StandInCall, event: ConnectServerEvent, page = true): void {
    if (event.type === "session.input_transcript.delta" && call.paused) {
      call.paused = false;
      this.#both(call, { type: "session.resumed", event_id: this.#eventId() });
    }
    if (event.type === "session.input_transcript.delta" || event.type === "session.output_transcript.delta") this.#armIdle(call);
    this.record.sent.push(event.type);
    call.sideband.emit(event);
    if (page && call.channel?.readyState === "open") call.channel.send(JSON.stringify(event));
  }

  #wake(): void {
    for (const waiter of [...this.#waiters]) waiter();
  }

  /**
   * Resolves once `check` returns a value other than undefined, re-checking whenever the stand-in
   * records something; rejects with `what` after `timeoutMs`.
   */
  waitFor<T>(what: string, check: () => T | undefined, timeoutMs = DEFAULT_WAIT_MS): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const attempt = (): void => {
        if (this.#closed) {
          this.#waiters.delete(attempt);
          clearInterval(poll);
          clearTimeout(timer);
          reject(new Error(`stand-in: closed while waiting for ${what}`));
          return;
        }
        const value = check();
        if (value === undefined) return;
        this.#waiters.delete(attempt);
        clearInterval(poll);
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => {
        this.#waiters.delete(attempt);
        clearInterval(poll);
        reject(new Error(`stand-in: timed out after ${String(timeoutMs)} ms waiting for ${what}`));
      }, timeoutMs);
      // Some conditions (a call opening) change without a recorded event; poll them too.
      const poll = setInterval(attempt, 100);
      this.#waiters.add(attempt);
      attempt();
    });
  }

  /** The call currently up, or a failure naming what the scenario expected. */
  #live(): StandInCall {
    if (this.#current === null) throw new Error("stand-in: no call is up");
    return this.#current;
  }

  /** Waits for a call whose page channel is open and which has sent `session.started`. */
  async waitForCall(timeoutMs = DEFAULT_WAIT_MS): Promise<string> {
    const call = await this.waitFor("a call to start", () => (this.#current?.channel?.readyState === "open" ? this.#current : undefined), timeoutMs);
    await call.channelOpen;
    return call.id;
  }

  /** Waits until at least `packets` voiced audio packets (the request's speech) have arrived. */
  waitForSpeech(packets: number, timeoutMs = DEFAULT_WAIT_MS): Promise<number> {
    return this.waitFor(`${String(packets)} voiced microphone packets`, () => (this.record.audio.voiced >= packets ? this.record.audio.voiced : undefined), timeoutMs);
  }

  /** Milliseconds into the current call: the session timeline GPT-Live's offsets count on. */
  nowMs(): number {
    return Date.now() - this.#live().startedAt;
  }

  /**
   * One fragment of the user's speech at an explicit place on the session timeline, sent now.
   * GPT-Live sends a fragment only once it has transcribed that audio, so a fragment's interval
   * can lie before the moment it arrives, and after events sent earlier: "Transcript events
   * arrive for intervals that contain text, and delivery can be uneven" (Live conversations
   * guide, "Transcript deltas"). Scenarios use this to script a late final word.
   *
   * @see https://developers.openai.com/api/docs/guides/live-conversations
   */
  userFragment(text: string, startMs: number, endMs: number): void {
    const call = this.#live();
    this.#both(call, { type: "session.input_transcript.delta", event_id: this.#eventId(), delta: text, start_ms: startMs, end_ms: endMs });
  }

  /**
   * One fragment of the voice model's own speech at an explicit place on the session timeline.
   * `answering` names the append (its `event_id`, {@link RecordedCommand.eventId}) the model is
   * speaking, as GPT-Live attributes output transcript to the client event that caused it.
   */
  voiceFragment(text: string, startMs: number, endMs: number, answering?: string): void {
    const call = this.#live();
    this.#both(call, {
      type: "session.output_transcript.delta",
      event_id: this.#eventId(),
      delta: text,
      start_ms: startMs,
      end_ms: endMs,
      ...(answering === undefined ? {} : { client_event_id: answering }),
    });
  }

  /**
   * Makes the current call's sideband refuse (or take again) what the bridge sends, without
   * closing it: the bridge sees a transport that is briefly not writable, as when GPT-Live's
   * socket is not open for sending, and must hold what it owes the call until it is.
   */
  refuseAppends(refusing: boolean): void {
    this.#live().sideband.refusing = refusing;
  }

  /**
   * The user's words, as GPT-Live transcribes them: one input transcript delta. The bridge places
   * each fragment on the call's timeline by its `start_ms` (which turn it belongs to, whether it
   * came before or after a cut or a reply), so the stamp must say when the words were spoken. The
   * stand-in has no audio of these words to time, so it stamps them as spoken at the instant the
   * scenario says them, ending then. A scenario that means them to have taken time passes
   * `spokenForMs`, and must say them no sooner than that long after where it means the speech to
   * begin: the span never reaches back before the call started.
   */
  userSays(text: string, opts: { readonly spokenForMs?: number } = {}): void {
    const call = this.#live();
    const at = Date.now() - call.startedAt;
    this.#both(call, {
      type: "session.input_transcript.delta",
      event_id: this.#eventId(),
      delta: text,
      ...userSpeechSpan(at, opts.spokenForMs),
    });
  }

  /** The voice model's own words, as an output transcript delta (it sends no audio). */
  voiceSays(text: string): void {
    const call = this.#live();
    const at = Date.now() - call.startedAt;
    this.#both(call, {
      type: "session.output_transcript.delta",
      event_id: this.#eventId(),
      delta: text,
      start_ms: at,
      end_ms: at + 1000,
    });
  }

  /**
   * The model hands the request to the client (Claude), returning the delegation id. The
   * delegation sits at `offsetMs` on the session timeline (now, unless given): GPT-Live may place
   * it inside the user's last word, before that word's transcript fragment exists.
   */
  delegate(offsetMs?: number): string {
    const call = this.#live();
    this.#delegationCounter += 1;
    const id = `standin_dlg_${String(this.#delegationCounter)}`;
    this.#both(
      call,
      {
        type: "session.delegation.created",
        event_id: this.#eventId(),
        offset_ms: offsetMs ?? Date.now() - call.startedAt,
        delegation: { id, target: "client" },
      } as ConnectServerEvent,
      false,
    );
    return id;
  }

  /** Waits for a command matching `match`, returning it. */
  waitForCommand(what: string, match: (command: RecordedCommand) => boolean, timeoutMs = DEFAULT_WAIT_MS): Promise<RecordedCommand> {
    return this.waitFor(what, () => this.record.commands.find(match), timeoutMs);
  }

  /** Ends the current call from the model's side, as a remote hang-up. */
  hangUp(): void {
    if (this.#current !== null) this.#closeCall(this.#current, "remote_hangup");
  }

  /** Closes every peer connection the stand-in opened, and ends every wait still pending. */
  async close(): Promise<void> {
    this.#closed = true;
    this.#wake();
    for (const call of this.#calls.values()) {
      clearTimeout(call.idleTimer);
      call.sideband.close();
      await call.peer.close().catch(() => undefined);
    }
  }
}
