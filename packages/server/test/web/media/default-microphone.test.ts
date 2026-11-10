/**
 * The call follows the system's default microphone. Putting a headset in mid-call moves the call
 * to it, taking it out moves the call back, and a failed move keeps the device the call already
 * had and says so. The real voice client runs on a fake peer and fake devices; no microphone,
 * speaker or OpenAI connection is opened.
 *
 * Expected values come from the specs, not from the code:
 * - the default input is listed first, and Chrome lists a virtual "default" entry whose groupId
 *   and label follow the real default device;
 * - `replaceTrack` swaps what a sender carries with no renegotiation;
 * - `ended` fires on a track whose device went away.
 *
 * How the page words a failed move is tested with the rest of the view in `call-view.test.ts`.
 *
 * @see https://w3c.github.io/mediacapture-main/#dom-mediadevices-enumeratedevices
 * @see https://w3c.github.io/mediacapture-main/#event-mediadevices-devicechange
 * @see https://w3c.github.io/mediacapture-main/#event-mediastreamtrack-ended
 * @see https://w3c.github.io/webrtc-pc/#dom-rtcrtpsender-replacetrack
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { CallAudioDevices } from "../../../src/web/call-audio-devices.js";
import type { MicrophoneSwitchProblem } from "../../../src/web/microphone-problem.js";
import { VoiceClient } from "../../../src/web/voice-client.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A captured microphone track; `unplug` is the browser ending it because its device went away. */
class Track extends EventTarget {
  readonly kind = "audio";
  enabled = true;
  readyState: MediaStreamTrackState = "live";
  constructor(readonly label: string, readonly deviceId: string) {
    super();
  }
  stop(): void {
    // A page's own stop() fires no `ended` event.
    this.readyState = "ended";
  }
  unplug(): void {
    this.readyState = "ended";
    this.dispatchEvent(new Event("ended"));
  }
  getSettings(): MediaTrackSettings {
    return { deviceId: this.deviceId };
  }
}

/** A capture holding one track. */
class Stream extends EventTarget {
  constructor(readonly track: Track) {
    super();
  }
  getTracks(): Track[] {
    return [this.track];
  }
  getAudioTracks(): Track[] {
    return [this.track];
  }
}

function device(deviceId: string, label: string, groupId = `${deviceId}-group`): MediaDeviceInfo {
  return { kind: "audioinput", deviceId, label, groupId, toJSON: () => ({}) };
}

function speaker(deviceId: string, label: string): MediaDeviceInfo {
  return { kind: "audiooutput", deviceId, label, groupId: `${deviceId}-group`, toJSON: () => ({}) };
}

const SPEAKERS = speaker("speakers", "Laptop speakers");
const LAPTOP_MIC = device("laptop-mic", "Laptop microphone");
const HEADSET_MIC = device("headset-mic", "Headset microphone");

/**
 * The system's input devices, in the browser's order: the first input is the default. A capture
 * opens the device it names (or the default), unless the test makes the next capture fail.
 */
class Devices extends EventTarget {
  list: MediaDeviceInfo[] = [LAPTOP_MIC, SPEAKERS];
  readonly captures: MediaStreamConstraints[] = [];
  readonly opened: Track[] = [];
  /** Makes the next capture reject, or hold until the test resolves it. */
  next: "fail" | Promise<void> | null = null;
  enumerateDevices = vi.fn(() => Promise.resolve([...this.list]));
  async getUserMedia(constraints: MediaStreamConstraints): Promise<Stream> {
    this.captures.push(constraints);
    const gate = this.next;
    this.next = null;
    if (gate === "fail") throw new DOMException("Could not start audio source", "NotReadableError");
    if (gate !== null) await gate;
    const wanted = typeof constraints.audio === "object" ? constraints.audio.deviceId : undefined;
    const id = typeof wanted === "object" && !Array.isArray(wanted) ? String(wanted.exact) : undefined;
    const input = this.list.find((d) => d.kind === "audioinput" && (id === undefined || d.deviceId === id));
    if (input === undefined) throw new DOMException("Requested device not found", "NotFoundError");
    const track = new Track(input.label, input.deviceId);
    this.opened.push(track);
    return new Stream(track);
  }
  /** The system's devices changed, so the default may have. */
  change(list: MediaDeviceInfo[]): void {
    this.list = list;
    this.dispatchEvent(new Event("devicechange"));
  }
}

/** The sender carrying the microphone; replacing its track never renegotiates. */
class Sender {
  next: "fail" | null = null;
  constructor(public track: Track) {}
  replaceTrack(track: Track): Promise<void> {
    if (this.next === "fail") {
      this.next = null;
      return Promise.reject(new DOMException("The sender was closed", "InvalidStateError"));
    }
    this.track = track;
    return Promise.resolve();
  }
}

class Channel extends EventTarget {
  readonly readyState = "open";
  readonly sent: { type: string }[] = [];
  send(message: string): void {
    this.sent.push(JSON.parse(message) as { type: string });
  }
  close(): void {
    return;
  }
  message(type: string): void {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type }) }));
  }
}

/** A negotiated peer; it counts offers so a test can show a device change made none. */
class Peer extends EventTarget {
  static current: Peer;
  readonly channel = new Channel();
  readonly iceGatheringState = "complete";
  readonly localDescription = { sdp: "v=0 offer" };
  readonly senders: Sender[] = [];
  offers = 0;
  constructor() {
    super();
    Peer.current = this;
  }
  addTrack(track: Track): Sender {
    const sender = new Sender(track);
    this.senders.push(sender);
    return sender;
  }
  createDataChannel(): Channel {
    return this.channel;
  }
  createOffer(): Promise<object> {
    this.offers += 1;
    return Promise.resolve({});
  }
  setLocalDescription(): Promise<void> {
    return Promise.resolve();
  }
  setRemoteDescription(): Promise<void> {
    return Promise.resolve();
  }
  close(): void {
    return;
  }
}

/** Lets every pending capture, swap and device read finish. */
async function settled(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

/** A live call on the real voice client, with the device line and the call view fed as the page feeds them. */
async function liveCall(devices = new Devices()) {
  vi.stubGlobal("RTCPeerConnection", Peer);
  vi.stubGlobal("navigator", { mediaDevices: devices });
  const line = { hidden: true, textContent: "" };
  const display = new CallAudioDevices(line, { sinkId: "" }, devices);
  const problems: (MicrophoneSwitchProblem | null)[] = [];
  const observed: string[] = [];
  const streams: (MediaStream | null)[] = [];
  const audio = { srcObject: null } as HTMLAudioElement;
  const voice = new VoiceClient(
    audio,
    {
      onState: (state) => {
        observed.push(state);
        display.setActive(state === "live" || state === "closing");
      },
      onDropped: (reason) => {
        observed.push(`drop:${reason}`);
      },
      onStreams: (microphone) => {
        streams.push(microphone);
        display.attach(microphone);
      },
      onMicrophoneProblem: (problem) => {
        problems.push(problem);
      },
      onError: (error) => {
        observed.push(`error:${error}`);
      },
      onMicrophone: () => undefined,
      onPeer: () => undefined,
      onAudioBlocked: () => undefined,
      onTranscript: () => undefined,
      onMuteChanged: () => undefined,
    },
    () => Promise.resolve({ sdp: "v=0 answer" }),
    "device-follow-test",
  );
  await voice.start();
  const peer = Peer.current;
  peer.channel.message("session.started");
  await settled();
  const sender = peer.senders[0];
  const first = devices.opened[0];
  if (sender === undefined || first === undefined) throw new Error("the call must carry its first microphone");
  return { voice, devices, peer, sender, first, line, problems, observed, streams };
}

describe("the call follows the system's default microphone", () => {
  it("moves to a headset that becomes the default, with no renegotiation, and releases the laptop microphone", async () => {
    const call = await liveCall();
    expect(call.line.textContent).toBe("🎙 Laptop microphone · 🔈 System default");

    call.devices.change([HEADSET_MIC, LAPTOP_MIC, SPEAKERS]);
    await settled();

    const headset = call.devices.opened[1];
    expect(headset?.label).toBe("Headset microphone");
    // The new default is opened by its id, with the same audio processing as the first capture.
    expect(call.devices.captures[1]).toEqual({
      audio: { echoCancellation: true, noiseSuppression: true, deviceId: { exact: "headset-mic" } },
    });
    expect(call.sender.track).toBe(headset);
    expect(call.first.readyState).toBe("ended");
    expect(call.peer.offers).toBe(1);
    expect(call.streams.at(-1)?.getAudioTracks()).toEqual([headset]);
    expect(call.line.textContent).toBe("🎙 Headset microphone · 🔈 System default");
    expect(call.problems).toEqual([null]);
    expect(call.observed).toEqual(["connecting", "live"]);

    // Taking the headset out moves the call back.
    call.devices.change([LAPTOP_MIC, SPEAKERS]);
    await settled();
    expect(call.sender.track.label).toBe("Laptop microphone");
    expect(headset?.readyState).toBe("ended");
    expect(call.line.textContent).toBe("🎙 Laptop microphone · 🔈 System default");
    call.voice.release();
  });

  it("follows Chrome's virtual default entry, whose id stays 'default' while its group changes", async () => {
    const devices = new Devices();
    devices.list = [device("default", "Default - Laptop microphone", "laptop"), device("laptop-mic", "Laptop microphone", "laptop"), SPEAKERS];
    const call = await liveCall(devices);
    devices.change([
      device("default", "Default - Headset microphone", "headset"),
      device("laptop-mic", "Laptop microphone", "laptop"),
      device("headset-mic", "Headset microphone", "headset"),
      SPEAKERS,
    ]);
    await settled();
    expect(devices.captures[1]).toEqual({
      audio: { echoCancellation: true, noiseSuppression: true, deviceId: { exact: "default" } },
    });
    expect(call.sender.track.label).toBe("Default - Headset microphone");
    call.voice.release();
  });

  it("leaves the call alone when the change does not move the default input", async () => {
    const call = await liveCall();
    call.devices.change([LAPTOP_MIC, HEADSET_MIC, SPEAKERS, speaker("tv", "TV")]);
    await settled();
    expect(call.devices.captures).toHaveLength(1);
    expect(call.sender.track).toBe(call.first);
    expect(call.first.readyState).toBe("live");
    expect(call.problems).toEqual([]);
    call.voice.release();
  });

  it("opens the new default once for a burst of device events", async () => {
    const call = await liveCall();
    // Chrome reports one headset as several events in a row.
    call.devices.change([HEADSET_MIC, LAPTOP_MIC, SPEAKERS]);
    call.devices.change([HEADSET_MIC, LAPTOP_MIC, SPEAKERS]);
    call.devices.change([HEADSET_MIC, LAPTOP_MIC, SPEAKERS]);
    call.devices.change([HEADSET_MIC, LAPTOP_MIC, SPEAKERS]);
    await settled();
    expect(call.devices.captures).toHaveLength(2);
    expect(call.sender.track.label).toBe("Headset microphone");
    call.voice.release();
  });

  it("keeps the microphone muted across the move", async () => {
    const call = await liveCall();
    call.voice.setMuted(true);
    call.devices.change([HEADSET_MIC, LAPTOP_MIC, SPEAKERS]);
    await settled();
    expect(call.sender.track.label).toBe("Headset microphone");
    expect(call.sender.track.enabled).toBe(false);
    // Unmuting acts on the device the call is on now.
    call.voice.setMuted(false);
    expect(call.sender.track.enabled).toBe(true);
    call.voice.release();
  });

  it("moves to the new default when the device in use goes away, without dropping the call", async () => {
    const devices = new Devices();
    devices.list = [HEADSET_MIC, LAPTOP_MIC, SPEAKERS];
    const call = await liveCall(devices);
    expect(call.first.label).toBe("Headset microphone");
    // The headset's battery dies: its track ends, and the laptop microphone is the default again.
    devices.list = [LAPTOP_MIC, SPEAKERS];
    call.first.unplug();
    await settled();
    expect(call.sender.track.label).toBe("Laptop microphone");
    expect(call.sender.track.readyState).toBe("live");
    expect(call.voice.state).toBe("live");
    expect(call.observed).toEqual(["connecting", "live"]);
    expect(call.line.textContent).toBe("🎙 Laptop microphone · 🔈 System default");
    call.voice.release();
  });

  it("keeps the previous microphone and says so when the new default cannot be opened", async () => {
    const call = await liveCall();
    call.devices.next = "fail";
    call.devices.change([HEADSET_MIC, LAPTOP_MIC, SPEAKERS]);
    await settled();
    expect(call.sender.track).toBe(call.first);
    expect(call.first.readyState).toBe("live");
    expect(call.problems).toEqual(["kept-previous"]);
    expect(call.voice.state).toBe("live");
    // A later change that does work clears the warning.
    call.devices.change([device("usb-mic", "USB microphone"), HEADSET_MIC, LAPTOP_MIC, SPEAKERS]);
    await settled();
    expect(call.sender.track.label).toBe("USB microphone");
    expect(call.first.readyState).toBe("ended");
    expect(call.problems).toEqual(["kept-previous", null]);
    call.voice.release();
  });

  it("keeps the previous microphone, and releases the new capture, when the sender refuses it", async () => {
    const call = await liveCall();
    call.sender.next = "fail";
    call.devices.change([HEADSET_MIC, LAPTOP_MIC, SPEAKERS]);
    await settled();
    expect(call.sender.track).toBe(call.first);
    expect(call.first.readyState).toBe("live");
    expect(call.devices.opened[1]?.readyState).toBe("ended");
    expect(call.problems).toEqual(["kept-previous"]);
    call.voice.release();
  });

  it("says the user cannot be heard when the device went away and nothing else opens, and keeps the call", async () => {
    const devices = new Devices();
    devices.list = [HEADSET_MIC, LAPTOP_MIC, SPEAKERS];
    const call = await liveCall(devices);
    devices.list = [LAPTOP_MIC, SPEAKERS];
    devices.next = "fail";
    call.first.unplug();
    await settled();
    expect(call.problems).toEqual(["lost"]);
    expect(call.voice.state).toBe("live");
    expect(call.observed).toEqual(["connecting", "live"]);
    call.voice.release();
    expect(call.problems.at(-1)).toBe(null);
  });

  it("releases a capture that finishes after the call ended, and never swaps it in", async () => {
    const call = await liveCall();
    let open = (): void => undefined;
    call.devices.next = new Promise<void>((resolve) => {
      open = resolve;
    });
    call.devices.change([HEADSET_MIC, LAPTOP_MIC, SPEAKERS]);
    await settled();
    call.voice.release();
    open();
    await settled();
    expect(call.devices.opened[1]?.readyState).toBe("ended");
    expect(call.sender.track).toBe(call.first);
    expect(call.problems).toEqual([null]);
    // The ended call no longer follows devices.
    call.devices.change([LAPTOP_MIC, SPEAKERS]);
    await settled();
    expect(call.devices.captures).toHaveLength(2);
  });
});
