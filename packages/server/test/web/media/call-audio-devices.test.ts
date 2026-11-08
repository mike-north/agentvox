/**
 * Approved call-device display outcomes: names belong only to a permission-granted live call,
 * and output identity is reported only for an explicit browser sink, never an inferred OS route.
 * Fake browser events exercise privacy lifetime and asynchronous device-list races without media.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { CallAudioDevices } from "../../../src/web/call-audio-devices.js";
import { VoiceClient } from "../../../src/web/voice-client.js";

afterEach(() => { vi.unstubAllGlobals(); });

/** Browser event source that makes retained observers visible to teardown assertions. */
class Events extends EventTarget {
  readonly listeners = new Set<EventListenerOrEventListenerObject>();
  override addEventListener(type: string, listener: EventListenerOrEventListenerObject | null): void {
    super.addEventListener(type, listener);
    if (listener !== null) this.listeners.add(listener);
  }
  override removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null): void {
    super.removeEventListener(type, listener);
    if (listener !== null) this.listeners.delete(listener);
  }
}

/** A live microphone whose identity and lifetime can change independently of enumeration. */
class Track extends Events {
  label = "Desk microphone";
  readyState: MediaStreamTrackState = "live";
  stop(): void { this.readyState = "ended"; }
  getSettings(): MediaTrackSettings { return { deviceId: "mic-1" }; }
}

/** Permission-granted stream; add/remove events stand in for browser track replacement. */
class Stream extends Events {
  tracks = [new Track()];
  getTracks(): Track[] { return this.tracks; }
  getAudioTracks(): Track[] { return this.tracks; }
}

/** Enumeration exposes only device identity, never real user hardware. */
function device(kind: MediaDeviceKind, deviceId: string, label: string): MediaDeviceInfo {
  return { kind, deviceId, label, groupId: "fake", toJSON: () => ({}) };
}

/** The real presenter writes to this inert text surface, with no HTML parser or transport. */
function fixture(sinkId: string | undefined = "speaker-1") {
  const devices = new Events();
  const enumerateDevices = vi.fn(() => Promise.resolve([
    device("audioinput", "mic-1", "Settings microphone"),
    device("audiooutput", "speaker-1", "Desk speakers"),
  ]));
  const media = Object.assign(devices, { enumerateDevices });
  const audio: { sinkId?: string } = { sinkId };
  const line = { hidden: true, textContent: "" };
  const stream = new Stream();
  const display = new CallAudioDevices(line, audio, media);
  return { devices, enumerateDevices, audio, line, stream, display };
}

/** Flushes the presenter's one enumeration continuation, without timing or real devices. */
async function settled(): Promise<void> { await Promise.resolve(); await Promise.resolve(); }

describe("call audio device names", () => {
  it("does not enumerate or show names before a live call, even after microphone permission", () => {
    const f = fixture();
    f.display.attach(f.stream);
    expect(f.line.hidden).toBe(true);
    expect(f.line.textContent).toBe("");
    expect(f.enumerateDevices).not.toHaveBeenCalled();
    expect(f.devices.listeners.size).toBe(0);
  });

  it("shows the actual live track and explicit sink, treating labels as plain text", async () => {
    const f = fixture();
    const track = f.stream.tracks[0];
    if (track === undefined) throw new Error("fixture microphone missing");
    track.label = "<b>Private microphone</b>";
    f.display.attach(f.stream);
    f.display.setActive(true);
    await settled();
    expect(f.line.hidden).toBe(false);
    expect(f.line.textContent).toBe("🎙 <b>Private microphone</b> · 🔈 Desk speakers");
    f.display.setActive(false);
  });

  it.each(["", "default", undefined, "missing"])("uses System default for unresolved output %s", async (sink) => {
    const f = fixture(sink);
    if (sink === undefined) delete f.audio.sinkId;
    f.display.attach(f.stream);
    f.display.setActive(true);
    await settled();
    expect(f.line.textContent).toBe("🎙 Desk microphone · 🔈 System default");
    f.display.setActive(false);
  });

  it("resolves an unlabeled microphone only by its live track settings, never the first input", async () => {
    const f = fixture();
    const track = f.stream.tracks[0];
    if (track === undefined) throw new Error("fixture microphone missing");
    track.label = "";
    f.display.attach(f.stream);
    f.display.setActive(true);
    await settled();
    expect(f.line.textContent).toBe("🎙 Settings microphone · 🔈 Desk speakers");
    track.readyState = "ended";
    track.dispatchEvent(new Event("ended"));
    await settled();
    expect(f.line.textContent).toBe("🎙 Unknown microphone · 🔈 Desk speakers");
    f.display.setActive(false);
  });

  it("updates on devicechange and track replacement and detaches the old track", async () => {
    const f = fixture();
    f.display.attach(f.stream);
    f.display.setActive(true);
    await settled();
    f.enumerateDevices.mockResolvedValue([device("audiooutput", "speaker-1", "Headphones")]);
    f.devices.dispatchEvent(new Event("devicechange"));
    await settled();
    expect(f.line.textContent).toBe("🎙 Desk microphone · 🔈 Headphones");
    const previous = f.stream.tracks[0];
    const next = new Track();
    next.label = "Headset microphone";
    f.stream.tracks = [next];
    f.stream.dispatchEvent(new Event("addtrack"));
    await settled();
    expect(f.line.textContent).toBe("🎙 Headset microphone · 🔈 Headphones");
    expect(previous?.listeners.size).toBe(0);
    f.stream.tracks = [];
    f.stream.dispatchEvent(new Event("removetrack"));
    await settled();
    expect(f.line.textContent).toBe("🎙 Unknown microphone · 🔈 Headphones");
    expect(next.listeners.size).toBe(0);
    f.display.setActive(false);
  });

  it("keeps truthful fallbacks on enumeration rejection, missing labels and unsupported enumeration", async () => {
    const f = fixture();
    f.enumerateDevices.mockRejectedValue(new Error("permission changed"));
    f.display.attach(f.stream);
    f.display.setActive(true);
    await settled();
    expect(f.line.textContent).toBe("🎙 Desk microphone · 🔈 System default");
    f.enumerateDevices.mockResolvedValue([device("audiooutput", "speaker-1", "")]);
    f.devices.dispatchEvent(new Event("devicechange"));
    await settled();
    expect(f.line.textContent).toBe("🎙 Desk microphone · 🔈 System default");
    f.display.setActive(false);
    const display = new CallAudioDevices(f.line, {}, undefined);
    display.attach(f.stream);
    display.setActive(true);
    expect(f.line.textContent).toBe("🎙 Desk microphone · 🔈 System default");
    display.setActive(false);
  });

  it("clears names and every listener at call end; late enumeration cannot restore them", async () => {
    const f = fixture();
    let resolve = (_: MediaDeviceInfo[]): void => undefined;
    f.enumerateDevices.mockReturnValue(new Promise((done) => { resolve = done; }));
    f.display.attach(f.stream);
    f.display.setActive(true);
    expect(f.devices.listeners.size).toBeGreaterThan(0);
    expect(f.stream.listeners.size).toBeGreaterThan(0);
    f.display.setActive(false);
    expect(f.line.hidden).toBe(true);
    expect(f.line.textContent).toBe("");
    expect(f.devices.listeners.size).toBe(0);
    expect(f.stream.listeners.size).toBe(0);
    expect(f.stream.tracks[0]?.listeners.size).toBe(0);
    resolve([device("audiooutput", "speaker-1", "Private old speaker")]);
    await settled();
    expect(f.line.textContent).toBe("");
    f.devices.dispatchEvent(new Event("devicechange"));
    expect(f.enumerateDevices).toHaveBeenCalledOnce();
  });

  it("ignores an older enumeration after a device change or replacement call", async () => {
    const f = fixture();
    let resolve = (_: MediaDeviceInfo[]): void => undefined;
    f.enumerateDevices.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    f.display.attach(f.stream);
    f.display.setActive(true);
    f.display.setActive(false);
    const next = new Stream();
    f.display.attach(next);
    f.display.setActive(true);
    await settled();
    f.enumerateDevices.mockResolvedValue([device("audiooutput", "speaker-1", "New speaker")]);
    f.devices.dispatchEvent(new Event("devicechange"));
    await settled();
    resolve([device("audiooutput", "speaker-1", "Old private speaker")]);
    await settled();
    expect(f.line.textContent).toBe("🎙 Desk microphone · 🔈 New speaker");
    f.display.attach(null);
    expect(f.line.hidden).toBe(true);
    expect(f.line.textContent).toBe("");
    expect(f.devices.listeners.size).toBe(0);
    expect(next.listeners.size).toBe(0);
  });
});

/** A service-controlled fake channel exercises the real media client's call lifetime callbacks. */
class Channel extends EventTarget {
  readonly readyState = "open";
  send(): void { /* No network transport exists in this browser fixture. */ }
  close(): void { this.dispatchEvent(new Event("close")); }
  message(type: string): void {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type }) }));
  }
}

/** Only negotiation and lifecycle exist here; no physical media or OpenAI connection is created. */
class Peer extends EventTarget {
  static current: Peer;
  readonly channel = new Channel();
  readonly iceGatheringState = "complete";
  readonly localDescription = { sdp: "v=0 fake-offer" };
  constructor() { super(); Peer.current = this; }
  addTrack(): void { return; }
  createDataChannel(): Channel { return this.channel; }
  createOffer(): Promise<object> { return Promise.resolve({}); }
  setLocalDescription(): Promise<void> { return Promise.resolve(); }
  setRemoteDescription(): Promise<void> { return Promise.resolve(); }
  close(): void { return; }
}

it("follows the real VoiceClient stream/state boundary from permission through release", async () => {
  const f = fixture();
  const events: string[] = [];
  vi.stubGlobal("RTCPeerConnection", Peer);
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: () => Promise.resolve(f.stream) } });
  const audio = { srcObject: null } as HTMLAudioElement;
  const voice = new VoiceClient(audio, {
    onState: (state) => { f.display.setActive(state === "live" || state === "closing"); },
    onStreams: (microphone) => { f.display.attach(microphone); },
    onMicrophone: () => undefined, onPeer: () => undefined, onAudioBlocked: () => undefined,
    onError: (error) => { events.push(error); }, onTranscript: () => undefined, onMuteChanged: () => undefined,
  }, () => Promise.resolve({ sdp: "v=0 fake-answer" }), "synthetic-devices-page");
  try {
    await voice.start();
    expect(f.line.hidden).toBe(true);
    expect(f.enumerateDevices).not.toHaveBeenCalled();
    Peer.current.channel.message("session.started");
    await settled();
    expect(f.line.textContent).toBe("🎙 Desk microphone · 🔈 Desk speakers");
    voice.end();
    expect(f.line.hidden).toBe(false);
    Peer.current.channel.message("session.closed");
    expect(f.line.hidden).toBe(true);
    expect(f.line.textContent).toBe("");
    expect(f.devices.listeners.size).toBe(0);
    expect(f.stream.listeners.size).toBe(0);
    expect(events).toEqual([]);
  } finally { voice.release(); }
});
