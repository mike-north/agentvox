/**
 * The in-page half of the device-follow browser check (`device-follow.mjs` drives it).
 *
 * The real `VoiceClient` and device line run in a real Chrome, on a real `RTCPeerConnection`,
 * answered by a second local peer that stands in for GPT-Live (it answers the offer, sends a tone
 * as the model's voice, and opens the call with `session.started`). Chrome's fake devices cannot
 * be plugged in or out, so only `enumerateDevices` is scripted, to say which fake input is the
 * system default. Every capture, `replaceTrack` and statistic is the browser's own.
 *
 * What it proves: the call moves to the new default with no renegotiation; the sender's RTP keeps
 * flowing to the far side; the old capture ends; mute carries over; a default that cannot be
 * opened leaves the call live on its old track. What it does not prove: that the new device's
 * sound arrives. Chrome's fake inputs report an `audioLevel` of 0, so only packet flow is seen.
 *
 * @see https://w3c.github.io/webrtc-pc/#dom-rtcrtpsender-replacetrack
 * @see https://w3c.github.io/webrtc-stats/#dom-rtcinboundrtpstreamstats-bytesreceived
 */
import { CallAudioDevices } from "../../../src/web/call-audio-devices.js";
import type { MicrophoneSwitchProblem } from "../../../src/web/microphone-problem.js";
import { VoiceClient } from "../../../src/web/voice-client.js";

/** What the page observed, for the runner to judge. */
export interface DeviceFollowObservations {
  readonly inputs: readonly string[];
  readonly before: { readonly label: string; readonly line: string; readonly bytes: number; readonly sinkId: string };
  readonly moved: {
    readonly label: string | undefined;
    readonly oldTrack: MediaStreamTrackState;
    readonly line: string;
    readonly bytes: number;
    readonly level: number;
    readonly signaling: RTCSignalingState;
    readonly connection: RTCPeerConnectionState;
  };
  readonly mutedMove: { readonly label: string | undefined; readonly enabled: boolean | undefined; readonly oldTrack: MediaStreamTrackState };
  readonly failedMove: {
    readonly label: string | undefined;
    readonly sameTrack: boolean;
    readonly track: MediaStreamTrackState;
    readonly problem: MicrophoneSwitchProblem | null | undefined;
    readonly state: string;
  };
  readonly renegotiations: number;
  readonly errors: readonly string[];
}

declare global {
  interface Window {
    runDeviceFollowCheck?: () => Promise<DeviceFollowObservations>;
  }
}

/** Longest any one step may take in a real browser before the check gives up on it. */
const STEP_MS = 5_000;
/** How long audio is left to flow before its counters are read. */
const FLOW_MS = 1_500;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = performance.now() + STEP_MS;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

/** The far side's received audio: bytes, and the level of what those bytes decode to. */
async function inbound(peer: RTCPeerConnection): Promise<{ bytes: number; level: number }> {
  let bytes = 0;
  let level = 0;
  (await peer.getStats()).forEach((report: { type?: string; kind?: string; bytesReceived?: number; audioLevel?: number }) => {
    if (report.type !== "inbound-rtp" || report.kind !== "audio") return;
    bytes = report.bytesReceived ?? 0;
    level = report.audioLevel ?? 0;
  });
  return { bytes, level };
}

/** The stand-in for GPT-Live: answers the offer, speaks a tone and starts the session. */
async function answer(offer: string, peers: { far: RTCPeerConnection | null }): Promise<{ sdp: string }> {
  const far = new RTCPeerConnection();
  peers.far = far;
  const context = new AudioContext();
  const tone = context.createOscillator();
  const voice = context.createMediaStreamDestination();
  tone.connect(voice);
  tone.start();
  far.addEventListener("datachannel", (event) => {
    event.channel.addEventListener("open", () => {
      event.channel.send(JSON.stringify({ type: "session.started" }));
    });
  });
  await far.setRemoteDescription({ type: "offer", sdp: offer });
  const transceiver = far.getTransceivers()[0];
  const voiceTrack = voice.stream.getAudioTracks()[0];
  if (transceiver !== undefined && voiceTrack !== undefined) {
    await transceiver.sender.replaceTrack(voiceTrack);
    transceiver.direction = "sendrecv";
  }
  await far.setLocalDescription(await far.createAnswer());
  await until(() => far.iceGatheringState === "complete", "the stand-in's network candidates");
  const sdp = far.localDescription?.sdp;
  if (sdp === undefined) throw new Error("the stand-in produced no answer");
  return { sdp };
}

window.runDeviceFollowCheck = async (): Promise<DeviceFollowObservations> => {
  const media = navigator.mediaDevices;
  const listDevices = media.enumerateDevices.bind(media);
  // Permission first, so the device list carries ids and labels.
  (await media.getUserMedia({ audio: true })).getTracks().forEach((track) => {
    track.stop();
  });
  const real = await listDevices();
  const inputs = real.filter((d) => d.kind === "audioinput" && d.deviceId !== "default" && d.deviceId !== "communications");
  const [inputA, inputB] = inputs;
  if (inputA === undefined || inputB === undefined) throw new Error("Chrome's fake devices must offer two inputs");
  let order: MediaDeviceInfo[] = [inputA, inputB];
  const others = real.filter((d) => d.kind !== "audioinput");
  media.enumerateDevices = () => Promise.resolve([...order, ...others]);
  const makeDefault = (next: MediaDeviceInfo[]): void => {
    order = next;
    media.dispatchEvent(new Event("devicechange"));
  };

  const callers: RTCPeerConnection[] = [];
  const NativePeer = RTCPeerConnection;
  window.RTCPeerConnection = class extends NativePeer {
    constructor(config?: RTCConfiguration) {
      super(config);
      callers.push(this);
    }
  };
  const peers: { far: RTCPeerConnection | null } = { far: null };

  const audio = document.createElement("audio");
  const line = document.createElement("p");
  document.body.append(audio, line);
  const display = new CallAudioDevices(line, audio, media);
  const problems: (MicrophoneSwitchProblem | null)[] = [];
  const errors: string[] = [];
  let state = "idle";
  const voice = new VoiceClient(
    audio,
    {
      onState: (next) => {
        state = next;
        display.setActive(next === "live" || next === "closing");
      },
      onStreams: (microphone) => {
        display.attach(microphone);
      },
      onMicrophoneProblem: (problem) => {
        problems.push(problem);
      },
      onError: (message) => {
        errors.push(message);
      },
      onDropped: (reason) => {
        errors.push(`dropped: ${reason}`);
      },
      onMicrophone: () => undefined,
      onPeer: () => undefined,
      onAudioBlocked: () => undefined,
      onTranscript: () => undefined,
      onMuteChanged: () => undefined,
    },
    (sdp) => {
      window.RTCPeerConnection = NativePeer;
      return answer(sdp, peers);
    },
    "device-follow-check",
  );
  try {
    await voice.start();
    await until(() => state === "live", "the call to go live");
    const caller = callers[0];
    const far = peers.far;
    if (caller === undefined || far === null) throw new Error("the call has no peers");
    let renegotiations = 0;
    caller.addEventListener("negotiationneeded", () => {
      renegotiations += 1;
    });
    const sender = (): RTCRtpSender | undefined => caller.getSenders().find((s) => s.track?.kind === "audio");
    await sleep(FLOW_MS);
    const first = sender()?.track;
    if (first === undefined || first === null) throw new Error("the call carries no microphone");
    const before = { label: first.label, line: line.textContent, bytes: (await inbound(far)).bytes, sinkId: audio.sinkId };

    makeDefault([inputB, inputA]);
    await until(() => sender()?.track?.label === inputB.label, "the move to the new default");
    await sleep(FLOW_MS);
    const afterMove = await inbound(far);
    const moved = {
      label: sender()?.track?.label,
      oldTrack: first.readyState,
      line: line.textContent,
      bytes: afterMove.bytes,
      level: afterMove.level,
      signaling: caller.signalingState,
      connection: caller.connectionState,
    };

    voice.setMuted(true);
    const second = sender()?.track;
    makeDefault([inputA, inputB]);
    await until(() => sender()?.track?.label === inputA.label, "the muted move back");
    const mutedMove = { label: sender()?.track?.label, enabled: sender()?.track?.enabled, oldTrack: second?.readyState ?? "ended" };
    voice.setMuted(false);

    const third = sender()?.track;
    const unopenable = { kind: "audioinput", deviceId: "no-such-device", groupId: "none", label: "Unplugged headset", toJSON: () => ({}) } as MediaDeviceInfo;
    makeDefault([unopenable, inputA, inputB]);
    await until(() => problems.at(-1) === "kept-previous", "the failed move to be reported");
    const failedMove = {
      label: sender()?.track?.label,
      sameTrack: sender()?.track === third,
      track: third?.readyState ?? "ended",
      problem: problems.at(-1),
      state,
    };
    return { inputs: inputs.map((d) => d.label), before, moved, mutedMove, failedMove, renegotiations, errors };
  } finally {
    voice.release();
  }
};
