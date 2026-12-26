/**
 * Browser side of the GPT-Live WebRTC connection.
 *
 * Owns the microphone, the `RTCPeerConnection`, and the `oai-events` data channel, following
 * OpenAI's recommended sequence: get the mic, add its track, create the data channel and register
 * listeners BEFORE creating the offer, wait for ICE gathering, trade the SDP through the injected
 * {@link SdpExchange} (the local bridge's `call.start` command, or the sealed mailbox when the page
 * was opened from a remote link; either way the API key stays on the laptop), apply the answer,
 * and treat the session as live only once `session.started` arrives. The SDP exchange starts the session,
 * so `session.start` is never sent. Ending sends `session.close` and keeps media alive until
 * `session.closed` so pending usage is finalized. A bridge-confirmed end releases local media
 * immediately instead: an independently ended sideband must not leave the microphone live.
 *
 * While a call is up the microphone follows the system's default input (see
 * `default-microphone.ts`): a new default is swapped into the connection's sender with
 * `replaceTrack`, which needs no renegotiation, and the mute state carries over. The client owns
 * a replacement capture while that swap is pending, so ending the call releases every capture
 * immediately even when the browser has not settled the sender operation.
 *
 * The model's audio plays through an element left on the empty sink, which the spec defines as
 * the user agent's default output. Moving such an element when the system default changes is
 * what user agents are expected to do, but the spec does not say so (it is still an open
 * question there). The sink is never set here all the same: an explicit device id would pin the
 * call to that device, and the empty sink is the only way to ask for "the default".
 *
 * The class reports through {@link VoiceClientEvents} and has no knowledge of page markup.
 *
 * @see https://developers.openai.com/api/docs/guides/voice-webrtc?api=live
 * @see https://developers.openai.com/api/docs/guides/live-conversations#control-microphone-input
 * @see https://w3c.github.io/webrtc-pc/#dom-rtcrtpsender-replacetrack
 * @see https://w3c.github.io/mediacapture-output/#dom-htmlmediaelement-sinkid (the empty sink is the
 *   user agent's default device)
 * @see https://github.com/w3c/mediacapture-output/issues/146 (following a default change: open)
 * @see https://github.com/w3c/mediacapture-output/issues/49 (an empty sink behaves as if the spec
 *   did not exist)
 */
import { errorMessage } from "../util/error-message.js";
import {
  callDropReason,
  type CallDropReason,
  type IceConnectionState,
  type PeerConnectionState,
} from "@agtvox/contracts";
import { DefaultMicrophoneFollower } from "./default-microphone.js";
import type { MicrophoneSwitchProblem } from "./microphone-problem.js";
import type { TranscriptRole } from "./transcript.js";
import type { SdpExchange } from "./transport.js";
import type { CallSelection, SdpExchangeAnswer } from "./transport-types.js";
import { parseVoiceChannelEvent, type VoiceChannelCommand } from "./voice-events.js";
import type { VoiceState } from "./voice-state.js";

export type { VoiceState } from "./voice-state.js";

/** Callbacks through which the client reports to the page. */
export interface VoiceClientEvents {
  /** Unexpected media observation before idle; a phone reconciles it with final bridge state. */
  readonly onDropped?: (reason: CallDropReason) => void;
  /** Returns whether the page is keeping the call and replacing the peer. */
  readonly onReconnect?: (reason: "peer-failed" | "peer-disconnected") => boolean;
  readonly onState: (state: VoiceState) => void;
  readonly onTranscript: (role: TranscriptRole, delta: string, startMs: number, endMs: number) => void;
  /** The server acknowledged that microphone input is now muted (`true`) or live (`false`). */
  readonly onMuteChanged: (muted: boolean) => void;
  /** A human-readable problem; the client has already cleaned up if the problem was fatal. */
  readonly onError: (message: string, cause?: unknown) => void;
  /** The microphone was granted ("on"), refused ("denied"), or released ("off"). */
  readonly onMicrophone: (state: "on" | "off" | "denied") => void;
  /**
   * Health of the WebRTC path while a call is up: "unstable" while the browser tries to recover
   * a dropped connection (it may come back on its own), "ok" once it has.
   */
  readonly onPeer: (state: "ok" | "unstable") => void;
  /**
   * The peer connection or its ICE transport changed state, in the browser's own names; the page
   * forwards it to the bridge's event log so a dropped call shows both sides.
   */
  readonly onPeerTransition?: (states: { connection: PeerConnectionState; ice: IceConnectionState }) => void;
  /**
   * Why the call's microphone is not the system default, or null when it is (and at call end).
   * Reported only when following a device change failed; an ordinary call never hears of it.
   */
  readonly onMicrophoneProblem?: (problem: MicrophoneSwitchProblem | null) => void;
  /**
   * The audio streams of the call, for level metering; both null once the call is over. Reported
   * again with a new microphone stream when the call moves to another input device.
   */
  readonly onStreams: (microphone: MediaStream | null, output: MediaStream | null) => void;
  /** The browser refused to play the model's audio without a gesture; see {@link VoiceClient.resumeAudio}. */
  readonly onAudioBlocked: (blocked: boolean) => void;
}

/** The audio processing every capture of the call asks for, the first and any replacement. */
const MICROPHONE_CONSTRAINTS: MediaTrackConstraints = { echoCancellation: true, noiseSuppression: true };

/** Longest we wait for ICE candidate gathering before giving up. */
const ICE_GATHER_TIMEOUT_MS = 10_000;
/**
 * Longest we wait for `session.started` after applying the SDP answer; a call the bridge must
 * commit then waits as long as its transport says once its media acknowledgement has landed.
 */
const START_TIMEOUT_MS = 20_000;
/** Longest we wait for `session.closed` after sending `session.close`. */
const CLOSE_TIMEOUT_MS = 15_000;

/** Resolves once ICE gathering is complete, or rejects after {@link ICE_GATHER_TIMEOUT_MS}. */
function waitForIceGathering(connection: RTCPeerConnection): Promise<void> {
  if (connection.iceGatheringState === "complete") return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onChange = (): void => {
      if (connection.iceGatheringState !== "complete") return;
      clearTimeout(timer);
      connection.removeEventListener("icegatheringstatechange", onChange);
      resolve();
    };
    const timer = setTimeout(() => {
      connection.removeEventListener("icegatheringstatechange", onChange);
      reject(new Error("Timed out while gathering network candidates"));
    }, ICE_GATHER_TIMEOUT_MS);
    connection.addEventListener("icegatheringstatechange", onChange);
  });
}

/** One voice conversation at a time; reusable across conversations after it returns to idle. */
export class VoiceClient {
  readonly #audio: HTMLAudioElement;
  readonly #events: VoiceClientEvents;
  readonly #exchange: SdpExchange;
  readonly #clientId: string;
  #state: VoiceState = "idle";
  #peer: RTCPeerConnection | null = null;
  #channel: RTCDataChannel | null = null;
  #microphone: MediaStream | null = null;
  /** A replacement capture owned by this call while its sender swap is unsettled. */
  #pendingMicrophone: MediaStream | null = null;
  /** The sender carrying the microphone, whose track a device change replaces. */
  #sender: RTCRtpSender | null = null;
  /** The model's audio, kept so a microphone change can report both streams again. */
  #output: MediaStream | null = null;
  /** Whether the user muted the microphone, so a replacement track starts muted too. */
  #muted = false;
  /**
   * Whether the microphone is held silent until the bridge commits the call to this page (an
   * exchange answer with `claimCall`), so that only one voice model hears the user while a call
   * moves here. Like {@link #muted}, it applies to a replacement track too.
   */
  #inputHeld = false;
  #follower: DefaultMicrophoneFollower | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  /**
   * The connection attempt in flight, if any. Ending (or a newer start) aborts and replaces it, so
   * a stale attempt that settles later, e.g. a mailbox poll that gives up a minute on, can tell it
   * has been superseded and neither reports nor tears down the call that replaced it.
   */
  #attempt: AbortController | null = null;
  #commandCounter = 0;
  /** Whether this attempt's microphone was granted, so cleanup knows to report it released. */
  #microphoneGranted = false;
  #preserveCapture = false;
  #disconnectTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * @param exchange trades the offer for the answer (see `transport.ts`).
   * @param clientId names this page load in the offer, so the bridge knows which page owns the call.
   */
  constructor(audio: HTMLAudioElement, events: VoiceClientEvents, exchange: SdpExchange, clientId: string) {
    this.#audio = audio;
    this.#events = events;
    this.#exchange = exchange;
    this.#clientId = clientId;
  }

  get state(): VoiceState {
    return this.#state;
  }

  /**
   * Begins a conversation from a user gesture (microphone permission, autoplay). The selection
   * belongs to this attempt even if the displayed binding changes during negotiation.
   */
  async start(selection?: CallSelection, continuing = false): Promise<void> {
    if (this.#state !== "idle") return;
    this.#preserveCapture = continuing;
    this.#inputHeld = continuing;
    this.#setState("connecting");
    const attempt = new AbortController();
    this.#attempt = attempt;
    try {
      const connection = new RTCPeerConnection();
      this.#peer = connection;
      let answerApplied = false;
      let providerStarted = false;
      let claiming = false;
      const readiness: { claimCall?: SdpExchangeAnswer["claimCall"] } = {};
      const maybeLive = (): void => {
        if (attempt !== this.#attempt || this.#state !== "connecting" || !answerApplied || !providerStarted || claiming) return;
        const { claimCall } = readiness;
        if (claimCall === undefined) {
          this.#clearTimer();
          this.#setState("live");
          return;
        }
        if (connection.connectionState !== "connected" || this.#channel?.readyState !== "open" ||
            this.#output?.getAudioTracks().some((track) => track.readyState === "live") !== true) return;
        claiming = true;
        // Once the bridge can see this media, it either commits the call here or closes this
        // session by its own setup deadline; giving up first could end a call the bridge has
        // just moved here. The page waits as long as the transport says the bridge may take.
        void claimCall((waitMs) => {
          if (attempt === this.#attempt) this.#armTimer(waitMs, "The voice session did not start in time.");
        }).then(() => {
          if (attempt !== this.#attempt) return;
          this.#clearTimer();
          this.#inputHeld = false;
          this.#applyMicrophoneEnabled();
          this.#setState("live");
        }, (err: unknown) => {
          if (attempt !== this.#attempt) return;
          this.#events.onError(errorMessage(err), err);
          this.#cleanup(this.#preserveCapture);
        });
      };
      connection.addEventListener("track", (event) => {
        if (connection !== this.#peer || event.track.kind !== "audio") return;
        const output = new MediaStream([event.track]);
        this.#output = output;
        this.#audio.srcObject = output;
        this.#events.onStreams(this.#microphone, output);
        this.resumeAudio();
        maybeLive();
      });
      const reportTransition = (): void => {
        if (connection !== this.#peer) return;
        this.#events.onPeerTransition?.({
          connection: connection.connectionState,
          ice: connection.iceConnectionState,
        });
      };
      connection.addEventListener("iceconnectionstatechange", reportTransition);
      connection.addEventListener("connectionstatechange", () => {
        if (connection !== this.#peer) return;
        reportTransition();
        switch (connection.connectionState) {
          case "failed":
            if (this.#state === "live" && this.#events.onReconnect?.("peer-failed") === true) break;
            if (this.#state !== "closing") this.#events.onDropped?.("connection-lost");
            this.#events.onError("The voice connection failed.");
            this.#cleanup(this.#preserveCapture);
            break;
          case "disconnected":
            this.#events.onPeer("unstable");
            this.#clearDisconnectTimer();
            this.#disconnectTimer = setTimeout(() => {
              if (this.#state === "live" && connection === this.#peer && connection.connectionState === "disconnected") {
                this.#events.onReconnect?.("peer-disconnected");
              }
            }, 5000);
            break;
          case "connected":
            this.#clearDisconnectTimer();
            this.#events.onPeer("ok");
            maybeLive();
            break;
          default:
            break;
        }
      });

      let microphone: MediaStream;
      try {
        microphone = this.#microphone?.getAudioTracks().some((track) => track.readyState === "live") === true
          ? this.#microphone
          : await navigator.mediaDevices.getUserMedia({ audio: MICROPHONE_CONSTRAINTS });
      } catch (err) {
        if (attempt === this.#attempt && err instanceof DOMException && err.name === "NotAllowedError") {
          this.#events.onMicrophone("denied");
          throw new Error("Microphone permission was refused.", { cause: err });
        }
        throw err;
      }
      if (attempt !== this.#attempt) {
        // Ended while the permission prompt was up: this microphone belongs to no call.
        microphone.getTracks().forEach((track) => {
          track.stop();
        });
        return;
      }
      this.#microphone = microphone;
      this.#microphoneGranted = true;
      this.#events.onMicrophone("on");
      this.#events.onStreams(microphone, null);
      for (const track of microphone.getAudioTracks()) {
        track.enabled = !this.#muted && !this.#inputHeld;
        const sender = connection.addTrack(track, microphone);
        if (this.#sender !== null) continue;
        this.#sender = sender;
        this.#followDefaultMicrophone(connection, track);
      }

      // The data channel and its listeners must exist before the offer is created.
      const channel = connection.createDataChannel("oai-events");
      this.#channel = channel;
      this.#listen(channel, () => {
        providerStarted = true;
        maybeLive();
      });
      channel.addEventListener("open", maybeLive);

      await connection.setLocalDescription(await connection.createOffer());
      await waitForIceGathering(connection);
      const sdp = connection.localDescription?.sdp;
      if (sdp === undefined || sdp === "") throw new Error("The browser produced no SDP offer.");

      const answer = await this.#exchange(sdp, this.#clientId, attempt.signal, selection);
      if (attempt !== this.#attempt) return; // ended while negotiating
      if (answer.claimCall !== undefined) {
        readiness.claimCall = answer.claimCall;
        // Before the answer is applied, so no audio has reached the voice model yet.
        this.#inputHeld = true;
        this.#applyMicrophoneEnabled();
      }
      await connection.setRemoteDescription({ type: "answer", sdp: answer.sdp });
      if (attempt !== this.#attempt) return;
      answerApplied = true;
      this.#armTimer(START_TIMEOUT_MS, "The voice session did not start in time.");
      maybeLive();
    } catch (err) {
      // An attempt that was ended or replaced has already been cleaned up; its failure (often
      // just the abort) is not news, and cleaning up again would tear down the newer call.
      if (attempt !== this.#attempt) return;
      this.#events.onError(errorMessage(err), err);
      this.#cleanup(this.#preserveCapture);
    }
  }

  /**
   * Starts (or retries) playing the model's audio. Called on every new output track and again
   * from the page's "tap to start audio" gesture when the browser blocked the first attempt.
   */
  resumeAudio(): void {
    if (this.#audio.srcObject === null) return;
    this.#audio.play().then(
      () => {
        this.#events.onAudioBlocked(false);
      },
      () => {
        this.#events.onAudioBlocked(true);
      },
    );
  }

  /**
   * Applies mute to the microphone, including a capture being opened or moved into the sender.
   * Once live, the device also tells the service and updates the UI without waiting for an ack.
   */
  setMuted(muted: boolean): void {
    if (this.#state !== "connecting" && this.#state !== "live") return;
    this.#muted = muted;
    this.#applyMicrophoneEnabled();
    if (this.#state !== "live") return;
    this.#send({ type: muted ? "session.input_audio.mute" : "session.input_audio.unmute" });
    this.#events.onMuteChanged(muted);
  }

  /** Releases capture immediately and returns a provider close scoped to this attempt. */
  stopCaptureForHangUp(): () => void {
    const attempt = this.#attempt;
    this.#stopCapture();
    return () => {
      if (attempt === this.#attempt) this.end();
    };
  }

  #stopCapture(): void {
    this.#follower?.stop();
    this.#follower = null;
    this.#sender = null;
    this.#microphone?.getTracks().forEach((track) => { track.stop(); });
    this.#pendingMicrophone?.getTracks().forEach((track) => { track.stop(); });
    this.#microphone = null;
    this.#pendingMicrophone = null;
  }

  /** Gracefully ends the conversation, or abandons a connection attempt that is still in flight. */
  end(): void {
    if (this.#state === "connecting" || this.#state === "idle") {
      this.#cleanup();
      return;
    }
    if (this.#state !== "live") return;
    this.#setState("closing");
    if (!this.#send({ type: "session.close" })) {
      this.#cleanup();
      return;
    }
    this.#armTimer(CLOSE_TIMEOUT_MS, "No final `session.closed` event; usage may be unconfirmed.");
  }

  /**
   * Releases this device's microphone and speaker after a confirmed bridge ending. The session
   * is already over there, so waiting for another close handshake would leave hidden media live.
   * Cleanup closes are intentional and never report another drop.
   */
  release(): void {
    if (this.#state !== "idle" || this.#microphone !== null) this.#cleanup();
  }

  /** Retires one peer while keeping its capture disabled for the replacement. */
  suspend(): void {
    this.#cleanup(true);
  }

  /** Starts moving this call's microphone to the system default input whenever that changes. */
  #followDefaultMicrophone(connection: RTCPeerConnection, track: MediaStreamTrack): void {
    const follower = new DefaultMicrophoneFollower(navigator.mediaDevices, MICROPHONE_CONSTRAINTS, {
      swap: (stream) => this.#swapMicrophone(connection, stream),
      onProblem: (problem) => {
        if (follower === this.#follower) this.#events.onMicrophoneProblem?.(problem);
      },
    });
    this.#follower = follower;
    follower.follow(track);
  }

  /**
   * Puts a new capture into the call in place of the current microphone. The old capture is
   * released only once the sender carries the new one, so a failed swap leaves the call as it was.
   */
  async #swapMicrophone(connection: RTCPeerConnection, stream: MediaStream): Promise<void> {
    const sender = this.#sender;
    const [track] = stream.getAudioTracks();
    if (connection !== this.#peer || sender === null || track === undefined) throw new Error("No call to move.");
    track.enabled = this.#microphoneEnabled();
    this.#pendingMicrophone = stream;
    try {
      await sender.replaceTrack(track);
    } catch (err) {
      // The follower releases a rejected stream; relinquish it only while this call still owns it.
      if (this.#pendingMicrophone === stream) this.#pendingMicrophone = null;
      throw err;
    }
    // Ended while the sender switched: cleanup already released the call, and the follower
    // releases this capture.
    if (connection !== this.#peer || sender !== this.#sender || this.#pendingMicrophone !== stream) {
      throw new Error("The call ended while moving.");
    }
    const previous = this.#microphone;
    this.#microphone = stream;
    this.#pendingMicrophone = null;
    // A mute pressed while the sender switched acted on the old track; this one must match it.
    track.enabled = this.#microphoneEnabled();
    previous?.getTracks().forEach((old) => {
      old.stop();
    });
    this.#events.onStreams(stream, this.#output);
  }

  /** Whether the microphone should carry sound: neither muted by the user nor held for a claim. */
  #microphoneEnabled(): boolean {
    return !this.#muted && !this.#inputHeld;
  }

  #applyMicrophoneEnabled(): void {
    const enabled = this.#microphoneEnabled();
    for (const stream of [this.#microphone, this.#pendingMicrophone]) {
      stream?.getAudioTracks().forEach((track) => {
        track.enabled = enabled;
      });
    }
  }

  #listen(channel: RTCDataChannel, onStarted: () => void): void {
    channel.addEventListener("message", (message: MessageEvent<unknown>) => {
      // A released channel can still have queued messages; they no longer belong to this call.
      if (channel !== this.#channel) return;
      const event = parseVoiceChannelEvent(message.data);
      if (event === null) return;
      switch (event.type) {
        case "session.started":
          onStarted();
          break;
        case "session.closed": {
          const reason = callDropReason(event.reason ?? "unknown");
          // A provider close can follow a lost bridge sideband. Only the page knows whether this
          // call has a continuity channel that can distinguish a drop from a confirmed ending.
          if (this.#state === "live" && this.#events.onReconnect?.("peer-failed") === true) break;
          if (reason !== null && this.#state !== "closing") this.#events.onDropped?.(reason);
          this.#cleanup(this.#preserveCapture && this.#state === "connecting");
          break;
        }
        case "session.input_transcript.delta":
          this.#events.onTranscript("user", event.delta, event.start_ms, event.end_ms);
          break;
        case "session.output_transcript.delta":
          this.#events.onTranscript("assistant", event.delta, event.start_ms, event.end_ms);
          break;
        case "session.input_audio.muted":
          this.#events.onMuteChanged(true);
          break;
        case "session.input_audio.unmuted":
          this.#events.onMuteChanged(false);
          break;
        case "error":
          this.#events.onError(event.error.message);
          break;
      }
    });
    channel.addEventListener("close", () => {
      if (channel !== this.#channel) return; // already cleaned up (normal close)
      if (this.#state === "live" && this.#events.onReconnect?.("peer-failed") === true) return;
      if (this.#state !== "closing") this.#events.onDropped?.("connection-lost");
      this.#events.onError("Disconnected from the voice session.");
      this.#cleanup(this.#preserveCapture);
    });
  }

  /** Sends a command on the data channel; returns false when the channel is not open. */
  #send(command: VoiceChannelCommand): boolean {
    const channel = this.#channel;
    if (channel?.readyState !== "open") return false;
    this.#commandCounter += 1;
    channel.send(JSON.stringify({ ...command, event_id: `ui_${String(this.#commandCounter)}` }));
    return true;
  }

  #armTimer(ms: number, message: string): void {
    this.#clearTimer();
    this.#timer = setTimeout(() => {
      this.#events.onError(message);
      this.#cleanup(this.#preserveCapture && this.#state === "connecting");
    }, ms);
  }

  #clearTimer(): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
  }

  #setState(state: VoiceState): void {
    this.#state = state;
    this.#events.onState(state);
  }

  #clearDisconnectTimer(): void {
    if (this.#disconnectTimer !== null) clearTimeout(this.#disconnectTimer);
    this.#disconnectTimer = null;
  }

  /** Returns to idle, keeping capture disabled only between peers of a continuing call. */
  #cleanup(keepCapture = false): void {
    this.#clearTimer();
    this.#clearDisconnectTimer();
    this.#attempt?.abort();
    this.#attempt = null;
    if (keepCapture) {
      this.#follower?.stop();
      this.#follower = null;
      this.#pendingMicrophone?.getTracks().forEach((track) => { track.stop(); });
      this.#pendingMicrophone = null;
      this.#inputHeld = true;
      this.#applyMicrophoneEnabled();
    } else {
      this.#stopCapture();
    }
    const channel = this.#channel;
    const peer = this.#peer;
    this.#channel = null;
    this.#peer = null;
    this.#pendingMicrophone = null;
    this.#sender = null;
    this.#output = null;
    if (!keepCapture) this.#muted = false;
    this.#inputHeld = keepCapture;
    channel?.close();
    peer?.close();
    this.#audio.srcObject = null;
    if (!keepCapture) this.#events.onMuteChanged(false);
    this.#events.onMicrophoneProblem?.(null);
    this.#events.onStreams(this.#microphone, null);
    this.#events.onAudioBlocked(false);
    this.#events.onPeer("ok");
    // A refusal stays visible after the attempt is cleaned up; only a released microphone resets.
    if (!keepCapture) {
      if (this.#microphoneGranted) this.#events.onMicrophone("off");
      this.#microphoneGranted = false;
    }
    this.#setState("idle");
  }
}
