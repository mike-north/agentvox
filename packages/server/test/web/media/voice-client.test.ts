/**
 * Media endings must explain an unexpected drop before idle is reported, including on a phone
 * whose final mailbox update never arrives. A requested end and a moved call stay ordinary ends.
 * Browser media is replaced locally; no microphone or OpenAI connection is opened.
 * @see ../../../../../docs/superpowers/specs/2026-11-01-companion-page-brief.md (dead state)
 */
import { afterEach, expect, it, vi } from "vitest";
import { VoiceClient } from "../../../src/web/voice-client.js";

/** The data channel's observable contract, with service messages driven by each test. */
class Channel extends EventTarget {
  readonly readyState = "open";
  send(): void { return; }
  close(): void { return; }
  message(event: unknown): void {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
  }
}

/** A negotiated peer; media payloads are irrelevant to closure classification. */
class Peer extends EventTarget {
  static current: Peer;
  readonly channel = new Channel();
  readonly iceGatheringState = "complete";
  readonly localDescription = { sdp: "v=0 offer" };
  constructor() { super(); Peer.current = this; }
  addTrack(): void { return; }
  createDataChannel(): Channel { return this.channel; }
  createOffer(): Promise<object> { return Promise.resolve({}); }
  setLocalDescription(): Promise<void> { return Promise.resolve(); }
  setRemoteDescription(): Promise<void> { return Promise.resolve(); }
  close(): void { return; }
}

afterEach(() => vi.unstubAllGlobals());

/** Starts the real media client on a fake, already negotiated browser peer. */
async function start(): Promise<{ voice: VoiceClient; channel: Channel; observed: string[] }> {
  vi.stubGlobal("RTCPeerConnection", Peer);
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: () => Promise.resolve({ getTracks: () => [], getAudioTracks: () => [] }) } });
  const observed: string[] = [];
  const voice = new VoiceClient({ srcObject: null } as HTMLAudioElement, {
    onState: (state) => observed.push(state), onDropped: (reason) => observed.push(`drop:${reason}`),
    onTranscript: () => undefined, onMuteChanged: () => undefined, onError: () => undefined, onMicrophone: () => undefined,
    onPeer: () => undefined, onStreams: () => undefined, onAudioBlocked: () => undefined,
  }, () => Promise.resolve({ sdp: "v=0 answer" }), "phone-test");
  await voice.start();
  const channel = Peer.current.channel;
  channel.message({ type: "session.started" });
  return { voice, channel, observed };
}

it.each([ ["connection_lost", "connection-lost"], ["expired", "expired"], ["future_reason", "unknown"] ])("explains service closure %s before becoming idle", async (reason, expected) => {
  const { channel, observed } = await start();
  channel.message({ type: "session.closed", reason });
  expect(observed.slice(-2)).toEqual([`drop:${expected}`, "idle"]);
});

it("does not call a requested hang-up a drop", async () => {
  const { voice, channel, observed } = await start();
  voice.end();
  channel.message({ type: "session.closed", reason: "connection_lost" });
  expect(observed).toEqual(["connecting", "live", "closing", "idle"]);
});

it("does not call close_requested a drop", async () => {
  const { channel, observed } = await start();
  channel.message({ type: "session.closed", reason: "close_requested" });
  expect(observed).toEqual(["connecting", "live", "idle"]);
});

it("explains a lost data channel before becoming idle", async () => {
  const { channel, observed } = await start();
  channel.dispatchEvent(new Event("close"));
  expect(observed.slice(-2)).toEqual(["drop:connection-lost", "idle"]);
});
