/**
 * Media endings must explain an unexpected drop before idle is reported, including on a phone
 * whose final mailbox update never arrives. A requested end and a moved call stay ordinary ends.
 * Browser media is replaced locally; no microphone or OpenAI connection is opened.
 * @see ../../../../../docs/superpowers/specs/2026-11-01-companion-page-brief.md (dead state)
 */
import { afterEach, expect, it, vi } from "vitest";
import type { BridgeState } from "@agtvox/contracts";
import { PageSession } from "../../../src/web/page-session.js";
import type { VoiceState } from "../../../src/web/voice-client.js";
import { VoiceClient } from "../../../src/web/voice-client.js";

/** The data channel's observable contract, with service messages driven by each test. */
class Channel extends EventTarget {
  readonly readyState = "open";
  readonly sent: unknown[] = [];
  send(message: string): void { this.sent.push(JSON.parse(message) as unknown); }
  close(): void { this.dispatchEvent(new Event("close")); }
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
  closed = false;
  constructor() { super(); Peer.current = this; }
  addTrack(): void { return; }
  createDataChannel(): Channel { return this.channel; }
  createOffer(): Promise<object> { return Promise.resolve({}); }
  setLocalDescription(): Promise<void> { return Promise.resolve(); }
  setRemoteDescription(): Promise<void> { return Promise.resolve(); }
  close(): void { this.closed = true; }
}

afterEach(() => vi.unstubAllGlobals());

/** Starts the real media client on a fake, already negotiated browser peer. */
async function start(onState: (state: VoiceState) => void = () => undefined): Promise<{
  voice: VoiceClient; channel: Channel; observed: string[];
  stopTrack: ReturnType<typeof vi.fn>; audio: HTMLAudioElement;
}> {
  vi.stubGlobal("RTCPeerConnection", Peer);
  const stopTrack = vi.fn();
  const track = { stop: stopTrack, enabled: true };
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: () => Promise.resolve({ getTracks: () => [track], getAudioTracks: () => [track] }) } });
  const observed: string[] = [];
  const audio = { srcObject: null } as HTMLAudioElement;
  const voice = new VoiceClient(audio, {
    onState: (state) => { observed.push(state); onState(state); }, onDropped: (reason) => observed.push(`drop:${reason}`),
    onTranscript: () => undefined, onMuteChanged: () => undefined, onError: () => undefined, onMicrophone: () => undefined,
    onPeer: () => undefined, onStreams: () => undefined, onAudioBlocked: () => undefined,
  }, () => Promise.resolve({ sdp: "v=0 answer" }), "phone-test");
  await voice.start();
  const channel = Peer.current.channel;
  channel.message({ type: "session.started" });
  return { voice, channel, observed, stopTrack, audio };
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


it("releases microphone, speaker and peer immediately when the bridge has already ended the call", async () => {
  const { voice, channel, observed, stopTrack, audio } = await start();
  const peer = Peer.current;
  voice.release();
  expect(stopTrack).toHaveBeenCalledOnce();
  expect(audio.srcObject).toBe(null);
  expect(peer.closed).toBe(true);
  expect(voice.state).toBe("idle");
  expect(observed).toEqual(["connecting", "live", "idle"]);
  // A confirmed bridge ending needs no second close request and cannot turn into a media drop.
  expect(channel.sent).toEqual([]);
});


it("regression: terminal-to-phone hang-up remains intentional without a final session event", async () => {
  const session = new PageSession({ now: () => 1_000 });
  session.handle({ type: "loaded", autostart: false, remote: true, linkSpent: false });
  const { voice, channel, observed, stopTrack } = await start((state) => {
    session.handle({ type: "local-call", phase: state === "closing" ? "live" : state });
  });
  const ending: BridgeState = {
    call: { phase: "ending", media: "phone", placement: null }, muted: false, session: null,
    agent: { requests: [], lastEnded: null }, permission: null,
    features: { remoteLinks: true, voice: { missing: [] } },
  };
  const effects = session.handle({ type: "state", run: "r1", state: ending });
  expect(effects).toEqual([{ kind: "end-call" }]);
  for (const effect of effects) if (effect.kind === "end-call") voice.end();
  channel.dispatchEvent(new Event("close"));
  expect(observed).toEqual(["connecting", "live", "closing", "idle"]);
  expect(stopTrack).toHaveBeenCalledOnce();
});

it("ignores a late session closure from released media after a replacement starts", async () => {
  const { voice, channel: oldChannel, observed } = await start();
  voice.release();
  await voice.start();
  const replacement = Peer.current;
  replacement.channel.message({ type: "session.started" });
  oldChannel.message({ type: "session.closed", reason: "connection_lost" });
  expect(voice.state).toBe("live");
  expect(replacement.closed).toBe(false);
  expect(observed).toEqual(["connecting", "live", "idle", "connecting", "live"]);
  voice.release();
});
