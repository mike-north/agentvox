/**
 * Media endings must explain an unexpected drop before idle is reported, including on a phone
 * whose final mailbox update never arrives. A requested end and a moved call stay ordinary ends.
 * Browser media is replaced locally; no microphone or OpenAI connection is opened.
 * @see ../../../../../docs/superpowers/specs/2026-11-01-companion-page-brief.md (dead state)
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { BridgeState, CallDropReason } from "@agtvox/contracts";
import { PHONE_COMMIT_WAIT_MS, PHONE_SETUP_BUDGET_MS } from "../../../src/mailbox/link.js";
import { PageSession } from "../../../src/web/page-session.js";
import type { VoiceState } from "../../../src/web/voice-client.js";
import { VoiceClient, type VoiceClientEvents } from "../../../src/web/voice-client.js";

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
  connectionState = "new";
  iceConnectionState = "new";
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
async function start(
  onState: (state: VoiceState) => void = () => undefined,
  onDropped: (reason: CallDropReason) => void = () => undefined,
  onPeerTransition?: VoiceClientEvents["onPeerTransition"],
): Promise<{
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
    onState: (state) => { observed.push(state); onState(state); }, onDropped: (reason) => { observed.push(`drop:${reason}`); onDropped(reason); },
    onTranscript: () => undefined, onMuteChanged: () => undefined, onError: () => undefined, onMicrophone: () => undefined,
    onPeer: () => undefined, ...(onPeerTransition === undefined ? {} : { onPeerTransition }), onStreams: () => undefined, onAudioBlocked: () => undefined,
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
  session.handle({ type: "loaded", remote: true, linkSpent: false });
  const { voice, channel, observed, stopTrack } = await start((state) => {
    session.handle({ type: "local-call", phase: state === "closing" ? "live" : state });
  });
  const ending: BridgeState = {
    call: { phase: "ending", media: "phone", placement: null }, muted: false, session: null,
    agent: { requests: [], lastEnded: null }, permission: null,
    features: { remoteLinks: true, voice: { missing: [] } },
  };
  const effects = session.handle({ type: "state", run: "r1", rev: 1, state: ending });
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


/** Independent media and sealed state can arrive in either order; only the final UI verdict is a drop. */
it.each(["intentional", "expired", "unavailable"] as const)("regression: media closes before the next phone poll (%s final state)", async (outcome) => {
  const { startBridge } = await import("../../conformance/bridge-fixture.js");
  const { fakeStore } = await import("../../mailbox/fake-store.js");
  const { openOnPhone, storeFetch, FAST_MAILBOX_TIMINGS } = await import("../../mailbox/fake-phone.js");
  const { MailboxConnection, STATUS_STALE_MS } = await import("../../../src/web/mailbox-connection.js");
  const { openMailboxState } = await import("../../../src/mailbox/call-objects.js");
  const fake = fakeStore();
  const { server, port, dropCall } = await startBridge(0, {
    emit: () => undefined, mailbox: { store: fake.store, timings: FAST_MAILBOX_TIMINGS },
  });
  const command = async (name: string): Promise<unknown> => {
    const response = await fetch(`http://127.0.0.1:${String(port)}/api/surface/commands`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        surface: { host: "cli", role: "launcher", id: "phone-ending-test" },
        command: { type: "command", id: name, name, args: {} },
      }),
    });
    return response.json();
  };
  let connection: InstanceType<typeof MailboxConnection> | null = null;
  let voice: VoiceClient | null = null;
  const completions: Promise<void>[] = [];
  try {
    const minted = z.object({ type: z.literal("ack"), result: z.object({ link: z.string() }) }).parse(await command("remoteLink.mint"));
    const phone = await openOnPhone(fake, minted.result.link);
    await phone.exchange("v=0 fake-phone", "phone-test");
    const channel = phone.call();
    if (channel === null) throw new Error("the bridge's accepted answer must carry the call's channel");
    const session = new PageSession({ now: () => 1_000 });
    session.handle({ type: "loaded", remote: true, linkSpent: false });
    const timers = new Set<{ fn: () => void; ms: number }>();
    let checking = false;
    let ordinaryEnd = false;
    const warnings: CallDropReason[] = [];
    const apply = (effects: ReturnType<PageSession["handle"]>): void => {
      for (const effect of effects) {
        if (effect.kind === "end-call") voice?.end();
        if (effect.kind === "release-call") {
          if (effect.dropped !== null) warnings.push(effect.dropped);
          voice?.release();
        }
        if (effect.kind === "clear-call-drop") warnings.length = 0;
        if (effect.kind === "close-tab") ordinaryEnd = true;
        if (effect.kind === "finish-call") {
          checking = true;
          const link = connection;
          if (link === null) throw new Error("phone follower must outlive media cleanup");
          completions.push(link.finish().then((state) => {
            checking = false;
            apply(session.handle({ type: "final-call-state", state, fallback: effect.fallback }));
          }));
        }
      }
    };
    const started = await start((state) => {
      apply(session.handle({ type: "local-call", phase: state === "closing" ? "live" : state }));
      // Match the page: retain only its bounded final read once the microphone is off.
      if (state === "idle" && !checking) connection?.stop();
    }, (reason) => { apply(session.handle({ type: "media-dropped", reason })); });
    voice = started.voice;
    const followed: BridgeState[] = [];
    let unavailable = false;
    const readStore = storeFetch(fake);
    connection = new MailboxConnection({
      call: channel,
      fetchFn: (input, init) => unavailable ? Promise.reject(new Error("mailbox unavailable")) : readStore(input, init),
      // No periodic poll runs until the test allows it. Media therefore closes before that poll.
      setTimer: (fn, ms) => {
        const timer = { fn, ms };
        timers.add(timer);
        return () => { timers.delete(timer); };
      },
      onLink: () => undefined,
      onState: (state, rev, run) => {
        followed.push(state);
        apply(session.handle({ type: "state", run, rev, state }));
      },
    });
    // The phone's first status is written at commit, before the call is live; wait for the live one.
    await vi.waitFor(async () => {
      const bytes = fake.objects.get(`calls/${phone.link.id}/status`);
      if (bytes === undefined) throw new Error("no status yet");
      expect((await openMailboxState(channel.callKey, channel.id, bytes)).state.call.phase).toBe("live");
    });
    connection.start();
    await connection.settled();
    expect(followed.at(-1)?.call.phase).toBe("live");
    if (outcome === "intentional") expect(await command("call.hangUp")).toMatchObject({ type: "ack" });
    else dropCall("expired");
    await vi.waitFor(async () => {
      const bytes = fake.objects.get(`calls/${phone.link.id}/status`);
      if (bytes === undefined) throw new Error("final status not written yet");
      expect((await openMailboxState(channel.callKey, channel.id, bytes)).state.call.phase).toBe("idle");
    });
    expect(followed).toHaveLength(1);
    unavailable = outcome === "unavailable";
    started.channel.dispatchEvent(new Event("close"));
    expect(started.stopTrack).toHaveBeenCalledOnce();
    expect(Peer.current.closed).toBe(true);
    expect(started.voice.state).toBe("idle");
    expect(warnings).toEqual([]);
    expect(completions).toHaveLength(1);
    if (unavailable) {
      const due = [...timers].filter((timer) => timer.ms === STATUS_STALE_MS);
      expect(due.length).toBeGreaterThan(0);
      for (const timer of due) {
        if (timers.delete(timer)) timer.fn();
      }
    }
    await completions[0];
    expect(ordinaryEnd).toBe(outcome === "intentional");
    expect(warnings).toEqual(outcome === "intentional" ? [] : [outcome === "expired" ? "expired" : "connection-lost"]);
    if (!unavailable) expect(followed.at(-1)?.call.phase).toBe("idle");
    expect(timers.size).toBe(0);
  } finally {
    connection?.stop();
    voice?.release();
    await server.close();
  }
});

// The bridge's log can only show the page's side of a drop if the page reports each change of the
// peer connection and of its ICE transport, in the browser's own state names.
// @see https://www.w3.org/TR/webrtc/#rtcpeerconnectionstate-enum
it("reports peer-connection and ICE state changes, with both states, as they happen", async () => {
  const seen: { connection: string; ice: string }[] = [];
  await start(undefined, undefined, (states) => seen.push(states));
  const peer = Peer.current;
  peer.iceConnectionState = "disconnected";
  peer.dispatchEvent(new Event("iceconnectionstatechange"));
  peer.connectionState = "disconnected";
  peer.dispatchEvent(new Event("connectionstatechange"));
  peer.iceConnectionState = "failed";
  peer.connectionState = "failed";
  peer.dispatchEvent(new Event("connectionstatechange"));
  expect(seen).toEqual([
    { connection: "new", ice: "disconnected" },
    { connection: "disconnected", ice: "disconnected" },
    { connection: "failed", ice: "failed" },
  ]);
});

/**
 * A phone's call is its own only once the bridge commits it. From the moment its media
 * acknowledgement lands the bridge decides, so the page's start deadline restarts there.
 */
describe("a call the bridge must commit", () => {
  afterEach(() => { vi.useRealTimers(); });

  async function claiming(): Promise<{
    voice: VoiceClient; acknowledge: () => void; commit: () => void; track: { enabled: boolean };
  }> {
    vi.useFakeTimers();
    vi.stubGlobal("RTCPeerConnection", Peer);
    vi.stubGlobal("MediaStream", class { constructor(readonly tracks: unknown[]) {} getAudioTracks(): unknown[] { return this.tracks; } });
    const track = { stop: vi.fn(), enabled: true };
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: () => Promise.resolve({ getTracks: () => [track], getAudioTracks: () => [track] }) } });
    let acknowledged: ((waitMs: number) => void) | null = null;
    let commit: () => void = () => undefined;
    const claimed = new Promise<void>((resolve) => { commit = resolve; });
    const voice = new VoiceClient({ srcObject: null, play: () => Promise.resolve() } as unknown as HTMLAudioElement, {
      onState: () => undefined, onDropped: () => undefined, onTranscript: () => undefined, onMuteChanged: () => undefined,
      onError: () => undefined, onMicrophone: () => undefined, onPeer: () => undefined, onStreams: () => undefined, onAudioBlocked: () => undefined,
    }, () => {
      const peer = Peer.current;
      peer.connectionState = "connected";
      peer.dispatchEvent(Object.assign(new Event("track"), { track: { kind: "audio", readyState: "live" } }));
      return Promise.resolve({ sdp: "v=0 answer", claimCall: (ack: (waitMs: number) => void) => { acknowledged = ack; return claimed; } });
    }, "phone-test");
    await voice.start();
    Peer.current.channel.message({ type: "session.started" });
    await vi.advanceTimersByTimeAsync(0);
    return {
      voice, track, commit,
      acknowledge: () => {
        if (acknowledged === null) throw new Error("the page never claimed the call");
        acknowledged(PHONE_COMMIT_WAIT_MS);
      },
    };
  }

  it("bug: a phone acknowledged late keeps waiting for the bridge past its own start deadline (it gave up after the commit)", async () => {
    const { voice, acknowledge, commit, track } = await claiming();
    await vi.advanceTimersByTimeAsync(19_000);
    acknowledge();
    await vi.advanceTimersByTimeAsync(19_000);
    expect(voice.state).toBe("connecting");
    expect(track.enabled).toBe(false);
    commit();
    await vi.advanceTimersByTimeAsync(0);
    expect(voice.state).toBe("live");
    expect(track.enabled).toBe(true);
    voice.release();
  });

  it("bug: a phone acknowledged early outlasts the bridge's whole setup budget (it gave up 20 s after acknowledging)", async () => {
    // The bridge's setup budget began before the acknowledgement could land, so its commit can
    // come up to that whole budget after it, plus the time to deliver the committed status.
    expect(PHONE_COMMIT_WAIT_MS).toBeGreaterThan(PHONE_SETUP_BUDGET_MS);
    const { voice, acknowledge, commit, track } = await claiming();
    await vi.advanceTimersByTimeAsync(1_000);
    acknowledge();
    await vi.advanceTimersByTimeAsync(PHONE_SETUP_BUDGET_MS);
    expect(voice.state).toBe("connecting");
    expect(track.enabled).toBe(false);
    commit();
    await vi.advanceTimersByTimeAsync(0);
    expect(voice.state).toBe("live");
    expect(track.enabled).toBe(true);
    voice.release();
  });

  it("still gives up when the bridge never sees its media", async () => {
    const { voice } = await claiming();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(voice.state).toBe("idle");
  });

  it("still gives up on a bridge that never commits after the acknowledgement", async () => {
    const { voice, acknowledge } = await claiming();
    acknowledge();
    await vi.advanceTimersByTimeAsync(PHONE_COMMIT_WAIT_MS - 1);
    expect(voice.state).toBe("connecting");
    await vi.advanceTimersByTimeAsync(1);
    expect(voice.state).toBe("idle");
  });
});
