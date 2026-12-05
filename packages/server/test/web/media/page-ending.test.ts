/**
 * The local page's final notice follows a confirmed call ending even when media loss arrives
 * first and the browser declines to close its tab. The real entry, media client, lifecycle and
 * view run together; browser edges are inert and no network or microphone is accessed.
 * @see ../../../../../docs/superpowers/specs/2026-11-01-companion-page-brief.md (dead state)
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { beforeAll, expect, it, vi } from "vitest";
import type { BridgeState, ReceivedSurfaceEventBody } from "@agtvox/contracts";
import type { CallFacts, CallView } from "../../../src/web/call-view.js";
import type { VoiceClient } from "../../../src/web/voice-client.js";
import { seal } from "../../../src/mailbox/crypto.js";
import { answerAad, encodeLink, sealRoutes } from "../../../src/mailbox/link.js";

/** Read-only test exports appended to the real page entry by the bundler. */
interface Page {
  readonly facts: CallFacts;
  readonly view: CallView;
  readonly voice: VoiceClient;
  readonly onBridgeState: (state: BridgeState, rev: number, run: string) => void;
  readonly onBridgeEvent: (event: ReceivedSurfaceEventBody) => void;
}

/** Only the DOM behavior used by the page is represented; close is deliberately not simulated. */
class Element extends EventTarget {
  readonly dataset: Record<string, string> = {};
  readonly style = { setProperty: () => undefined };
  readonly children: Element[] = [];
  readonly classList = { add: () => undefined, remove: () => undefined, toggle: () => undefined, contains: () => false };
  hidden = false;
  disabled = false;
  textContent = "";
  setAttribute(): void { return; }
  removeAttribute(): void { return; }
  toggleAttribute(): void { return; }
  append(): void { return; }
  replaceChildren(): void { return; }
  querySelector(): null { return null; }
  querySelectorAll(): Element[] { return []; }
  getBoundingClientRect(): { left: number; width: number } { return { left: 0, width: 0 }; }
}

/** The call's device channel, with service messages and transport loss controlled by each test. */
class Channel extends EventTarget {
  readonly readyState = "open";
  send(): void { return; }
  close(): void { this.dispatchEvent(new Event("close")); }
  message(event: unknown): void {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
  }
}

let bundle: string;
beforeAll(async () => {
  const result = await build({
    entryPoints: [join(import.meta.dirname, "../../../src/web/main.ts")],
    bundle: true, platform: "node", format: "cjs", write: false,
    plugins: [{
      name: "inert-page-edges",
      setup(builder) {
        builder.onLoad({ filter: /\/web\/main\.ts$/ }, (args) => ({
          contents: readFileSync(args.path, "utf8") + "\nexport { facts, view, voice, onBridgeState, onBridgeEvent };",
          loader: "ts",
        }));
        builder.onLoad({ filter: /\/web\/bridge-connection\.ts$/ }, () => ({
          contents: `/** The page's socket edge: answers SDP locally and opens no connection. */
            export class BridgeConnection {
              start() {} stop() {}
              send(name, args) {
                globalThis.pageCommands.push({ name, args });
                if (name === "call.start") {
                  return new Promise((resolve) => {
                    globalThis.pageStartAcks.push((rev) => resolve({ ok: true, rev, result: { sdpAnswer: "v=0 answer" } }));
                  });
                }
                const result = name === "remoteLink.mint" ? { id: "qr-link", link: "https://fake.s3/page#m=key", expiresAt: "2099-01-01T00:00:00.000Z" } : undefined;
                return Promise.resolve({ ok: true, rev: 1, result });
              }
            }`, loader: "js",
        }));
        builder.onLoad({ filter: /\/web\/audio-meter\.ts$/ }, () => ({
          contents: `/** The meter edge never opens an audio context in a lifecycle test. */
            export const BAR_COUNT = 0;
            export class AudioMeter {
              resume() {} attach() {} levels() { return { mic: 0, output: 0 }; }
              micBars() { return []; } outputWave() { return null; }
            }`, loader: "js",
        }));
      },
    }],
  });
  const output = result.outputFiles[0];
  if (output === undefined) throw new Error("page bundle was not produced");
  bundle = output.text;
});

const LIVE: BridgeState = {
  call: { phase: "live", media: "laptop", placement: null }, muted: false, session: null,
  agent: { requests: [], lastEnded: null }, permission: null, remoteLink: null,
  features: { remoteLinks: false, voice: { missing: [] } },
};
const IDLE: BridgeState = { ...LIVE, call: { phase: "idle", media: null, placement: null } };

/** A fresh, isolated page carrying one real media-client call behind inert browser boundaries. */
function bootPage(mailbox?: { readonly fragment: string; readonly routes: string; readonly fetchFn: typeof fetch }): {
  commands: { name: string; args: unknown }[];
  stopTrack: ReturnType<typeof vi.fn>; applySdp: ReturnType<typeof vi.fn>; closePeer: ReturnType<typeof vi.fn>;
  page: Page; acknowledgeStart: (rev: number, run: string) => Promise<void>; latestChannel: () => Channel; elements: Map<string, Element>; close: ReturnType<typeof vi.fn>;
} {
  const elements = new Map<string, Element>();
  const close = vi.fn();
  const commands: { name: string; args: unknown }[] = [];
  const channels: Channel[] = [];
  const startAcks: ((rev: number) => void)[] = [];
  const stopTrack = vi.fn();
  const applySdp = vi.fn();
  const closePeer = vi.fn();
  /** A negotiated browser peer whose media never leaves the test. */
  class Peer extends EventTarget {
    readonly iceGatheringState = "complete";
    readonly localDescription = { sdp: "v=0 offer" };
    addTrack(): void { return; }
    createDataChannel(): Channel {
      const channel = new Channel();
      channels.push(channel);
      return channel;
    }
    createOffer(): Promise<object> { return Promise.resolve({}); }
    setLocalDescription(): Promise<void> { return Promise.resolve(); }
    setRemoteDescription(): Promise<void> { applySdp(); return Promise.resolve(); }
    close(): void { closePeer(); }
  }
  /** Permission-granted browser media includes event semantics as well as stoppable tracks. */
  function microphone(): EventTarget & { getTracks(): EventTarget[]; getAudioTracks(): EventTarget[] } {
    const track = Object.assign(new EventTarget(), {
      stop: stopTrack, enabled: true, label: "Synthetic page microphone", readyState: "live",
      getSettings: () => ({ deviceId: "synthetic-page-microphone" }),
    });
    return Object.assign(new EventTarget(), { getTracks: () => [track], getAudioTracks: () => [track] });
  }
  const module: { exports: unknown } = { exports: {} };
  runInNewContext(bundle, {
    module, pageCommands: commands, pageStartAcks: startAcks, crypto, URL, URLSearchParams, AbortController, DOMException,
    TextEncoder, TextDecoder, Uint8Array, Request, atob, btoa,
    history: { replaceState: () => undefined },
    HTMLElement: Element, HTMLButtonElement: Element, HTMLAudioElement: Element,
    SVGSVGElement: Element, SVGPathElement: Element, RTCPeerConnection: Peer,
    document: {
      body: new Element(), documentElement: new Element(), title: "",
      querySelector: (selector: string) => mailbox !== undefined && selector.includes("voice-mailbox-routes") ? { content: mailbox.routes } : null, createElement: () => new Element(), addEventListener: () => undefined,
      getElementById: (id: string) => {
        let element = elements.get(id);
        if (element === undefined) { element = new Element(); elements.set(id, element); }
        return element;
      },
    },
    window: {
      close, addEventListener: () => undefined,
      matchMedia: () => ({ matches: true, addEventListener: () => undefined }),
    },
    location: { hash: mailbox?.fragment ?? "", search: "", pathname: "/", protocol: mailbox === undefined ? "http:" : "https:", host: mailbox === undefined ? "127.0.0.1:54321" : "fake.s3" },
    localStorage: { getItem: () => null, setItem: () => undefined },
    navigator: { mediaDevices: { getUserMedia: () => Promise.resolve(microphone()) } },
    requestAnimationFrame: () => 0, setTimeout: mailbox === undefined ? () => 0 : setTimeout, clearTimeout,
    console: { warn: () => undefined },
    fetch: mailbox?.fetchFn ?? (() => Promise.reject(new Error("a page lifecycle test must not open the network"))),
  });
  const page = module.exports as Page;
  return {
    page, elements, close, commands, stopTrack, applySdp, closePeer,
    acknowledgeStart: async (rev, run) => {
      await vi.waitFor(() => { expect(startAcks).toHaveLength(1); });
      const ack = startAcks.shift();
      if (ack === undefined) throw new Error("start command did not reach the bridge");
      page.onBridgeState(LIVE, rev, run);
      ack(rev);
    },
    latestChannel: () => {
      const channel = channels.at(-1);
      if (channel === undefined) throw new Error("media channel was not created");
      return channel;
    },
  };
}

/** One explicitly started laptop call whose owning run/revision is known before media loss. */
async function openCall(): Promise<ReturnType<typeof bootPage> & { channel: Channel }> {
  const h = bootPage();
  h.page.onBridgeState(IDLE, 1, "run");
  const start = h.page.voice.start();
  await h.acknowledgeStart(2, "run");
  await start;
  const channel = h.latestChannel();
  channel.message({ type: "session.started" });
  expect(h.page.voice.state).toBe("live");
  return { ...h, channel };
}

it.each([
  ["terminal", "Call ended"],
  ["agent", "Call ended"],
  ["moved-to-phone", "Call moved to your phone"],
] as const)("regression: confirmed %s ending replaces earlier laptop media loss when the tab stays open", async (by, title) => {
  const h = await openCall();
  h.channel.dispatchEvent(new Event("close"));
  expect(h.page.view.screen).toMatchObject({ kind: "start", label: "Start call" });
  h.page.onBridgeEvent({ kind: "call.ended", by });
  h.page.onBridgeState(IDLE, 4, "run");
  expect(h.elements.get("notice-title")?.textContent).toBe(title);
  expect(h.page.view.screen).toMatchObject({ kind: "ended", title });
  expect(h.page.facts.dropped).toBeUndefined();
  expect(h.elements.get("notice")?.hidden).toBe(false);
  expect(h.close).toHaveBeenCalled();
  // Released media can still have queued events; they cannot replace a confirmed ending.
  h.channel.message({ type: "session.closed", reason: "connection_lost" });
  h.channel.dispatchEvent(new Event("close"));
  expect(h.elements.get("notice-title")?.textContent).toBe(title);
  expect(h.page.facts.dropped).toBeUndefined();
});

/**
 * Wording the page shows for each reason a call ended; the unknown reason is what an older page
 * sees from a newer bridge, and must never name the terminal.
 */
it.each([
  ["terminal", "Disconnected from the terminal. You can close this tab."],
  ["page", "You ended the call. You can close this tab."],
  ["phone", "The call was ended from your phone. You can close this tab."],
  ["agent", "Claude hung up. You can close this tab."],
  ["page-lost", "You can close this tab."],
  ["phone-link-failed", "You can close this tab."],
  ["unrecognised", "You can close this tab."],
] as const)("regression: a call ended by %s says %j under Call ended, never another party's reason", async (by, detail) => {
  const h = await openCall();
  h.page.onBridgeEvent({ kind: "call.ended", by });
  h.page.onBridgeState(IDLE, 4, "run");
  expect(h.page.view.screen).toMatchObject({ kind: "ended", title: "Call ended", detail });
});

it("a call taken over by a phone says it moved, under its own title", async () => {
  const h = await openCall();
  h.page.onBridgeEvent({ kind: "call.ended", by: "moved-to-phone" });
  h.page.onBridgeState(IDLE, 4, "run");
  expect(h.page.view.screen).toMatchObject({ kind: "ended", title: "Call moved to your phone", detail: "You can close this tab." });
});

it("keeps a genuine laptop drop visible when no intentional ending supersedes it", async () => {
  const h = await openCall();
  h.channel.dispatchEvent(new Event("close"));
  h.page.onBridgeState({ ...IDLE, call: { ...IDLE.call, dropped: "connection-lost" } }, 4, "run");
  // The laptop page offers Start call in place, not a notice pointing back at the terminal.
  expect(h.page.view.screen).toEqual({
    kind: "start", label: "Start call", hint: "Your call dropped. The connection was lost. Start a new call here.",
  });
  expect(h.elements.get("notice")?.hidden).toBe(true);
  expect(h.elements.get("start")?.hidden).toBe(false);
  expect(h.page.facts.dropped).toBe("connection-lost");
  expect(h.close).not.toHaveBeenCalled();
});


it.each(["terminal", "agent"] as const)("regression: state-only %s ending supersedes owned laptop loss without call.ended replay", async () => {
  const h = await openCall();
  h.channel.dispatchEvent(new Event("close"));
  // Both requested endings have the same authoritative ordinary idle state; the event was missed.
  h.page.onBridgeState(IDLE, 4, "run");
  expect(h.elements.get("notice-title")?.textContent).toBe("Call ended");
  expect(h.page.view.screen).toMatchObject({ kind: "ended", title: "Call ended" });
  expect(h.page.facts.dropped).toBeUndefined();
  h.channel.message({ type: "session.closed", reason: "connection_lost" });
  h.channel.dispatchEvent(new Event("close"));
  expect(h.elements.get("notice-title")?.textContent).toBe("Call ended");
});

it("regression: current phone state explains a completed move after laptop loss without the move event", async () => {
  const h = await openCall();
  h.channel.dispatchEvent(new Event("close"));
  h.page.onBridgeState({ ...LIVE, call: { ...LIVE.call, media: "phone" } }, 4, "run");
  expect(h.elements.get("notice-title")?.textContent).toBe("Call moved to your phone");
  expect(h.page.facts.dropped).toBeUndefined();
  expect(h.page.voice.state).toBe("idle");
  h.channel.message({ type: "session.closed", reason: "expired" });
  expect(h.elements.get("notice-title")?.textContent).toBe("Call moved to your phone");
});

it("keeps the bridge's genuine expiry reason when state settles a provisional laptop loss", async () => {
  const h = await openCall();
  h.channel.dispatchEvent(new Event("close"));
  h.page.onBridgeState({ ...IDLE, call: { ...IDLE.call, dropped: "expired" } }, 4, "run");
  expect(h.page.view.screen).toMatchObject({ kind: "start", hint: "Your call dropped. The voice session expired. Start a new call here." });
});

it("regression: a drop the page itself observed keeps the tab open on the Start call screen", async () => {
  const h = await openCall();
  h.channel.dispatchEvent(new Event("close"));
  // The media loss takes the voice client to idle; the ordinary "call finished, close the tab"
  // path must not run, or the Start call screen would vanish with the tab.
  expect(h.page.voice.state).toBe("idle");
  expect(h.page.facts.dropped).toBe("connection-lost");
  expect(h.page.facts.page).toBe("active");
  expect(h.close).not.toHaveBeenCalled();
  expect(h.page.view.screen.kind).toBe("start");
});

it("a hang-up the bridge requested closes the session as close_requested, which is no drop and never offers Start call", async () => {
  const h = await openCall();
  // The bridge asks the voice model to close the session; the page hears `session.closed` for it,
  // whether or not the confirming `call.ended` event has reached the page yet.
  h.channel.message({ type: "session.closed", reason: "close_requested" });
  expect(h.page.voice.state).toBe("idle");
  expect(h.page.facts.dropped).toBeUndefined();
  expect(h.page.view.screen).toMatchObject({ kind: "ended", title: "Call ended" });
  expect(h.close).toHaveBeenCalled();
  // The confirming event arriving afterwards changes nothing.
  h.page.onBridgeEvent({ kind: "call.ended", by: "terminal" });
  expect(h.page.view.screen).toMatchObject({ kind: "ended", title: "Call ended" });
});

it("starting from the dropped screen is the ordinary Start call: the drop clears and mute starts fresh", async () => {
  const h = await openCall();
  h.channel.dispatchEvent(new Event("close"));
  expect(h.page.view.screen).toMatchObject({ kind: "start", label: "Start call" });
  const start = h.page.voice.start();
  await h.acknowledgeStart(3, "run");
  await start;
  expect(h.page.voice.state).toBe("connecting");
  expect(h.page.facts.dropped).toBeUndefined();
  expect(h.page.facts.page).toBe("active");
  expect(h.page.facts.muted).toBe(false);
  expect(h.page.facts.muteSyncing).toBe(false);
  expect(h.page.view.screen).toEqual({ kind: "call" });
  expect(h.elements.get("notice")?.hidden).toBe(true);
});

it("does not let a stale idle snapshot settle a loss before a current same-run snapshot arrives", async () => {
  const h = await openCall();
  h.channel.dispatchEvent(new Event("close"));
  h.page.onBridgeState(IDLE, 1, "run");
  expect(h.page.view.screen).toMatchObject({ kind: "start", label: "Start call" });
  expect(h.page.facts.dropped).toBe("connection-lost");
  h.page.onBridgeState(IDLE, 4, "run");
  expect(h.elements.get("notice-title")?.textContent).toBe("Call ended");
});

it("does not restore a drop from an older snapshot after a current ordinary ending", async () => {
  const h = await openCall();
  h.channel.dispatchEvent(new Event("close"));
  h.page.onBridgeState(IDLE, 4, "run");
  h.page.onBridgeState({ ...IDLE, call: { ...IDLE.call, dropped: "expired" } }, 3, "run");
  expect(h.elements.get("notice-title")?.textContent).toBe("Call ended");
  expect(h.page.facts.dropped).toBeUndefined();
});

it("does not treat a new bridge run or its retired predecessor as proof of an intentional owned ending", async () => {
  const h = await openCall();
  h.channel.dispatchEvent(new Event("close"));
  h.page.onBridgeState(IDLE, 1, "new-run");
  expect(h.page.facts.dropped).toBe("connection-lost");
  expect(h.page.view.screen).toMatchObject({ kind: "start", label: "Start call" });
  h.page.onBridgeState(IDLE, 8, "run");
  expect(h.page.facts.dropped).toBe("connection-lost");
  expect(h.page.view.screen).toMatchObject({ kind: "start", label: "Start call" });
});

it("keeps preparing an offer when another tab abandons its setup", async () => {
  const h = bootPage();
  h.page.onBridgeState(IDLE, 1, "run");
  expect(h.page.view.screen).toMatchObject({ kind: "start", label: "Start call" });
  const start = h.page.voice.start();
  h.page.onBridgeState({ ...LIVE, call: { ...LIVE.call, phase: "connecting" } }, 2, "run");
  h.page.onBridgeState(IDLE, 3, "run");
  expect(h.commands.some((command) => command.name === "call.start")).toBe(false);
  expect(h.page.voice.state).toBe("connecting");
  await h.acknowledgeStart(4, "run");
  await start;
  h.latestChannel().message({ type: "session.started" });
  expect(h.page.voice.state).toBe("live");
});

it("keeps an explicit replacement isolated from old snapshots and released media events", async () => {
  const h = await openCall();
  h.channel.dispatchEvent(new Event("close"));
  h.page.onBridgeState(IDLE, 1, "new-run");
  const start = h.page.voice.start();
  h.page.onBridgeState(IDLE, 2, "new-run");
  expect(h.page.voice.state).toBe("connecting");
  await h.acknowledgeStart(3, "new-run");
  await start;
  h.latestChannel().message({ type: "session.started" });
  h.page.onBridgeState(IDLE, 9, "run");
  h.page.onBridgeState(IDLE, 2, "new-run");
  h.channel.message({ type: "session.closed", reason: "connection_lost" });
  h.channel.dispatchEvent(new Event("close"));
  expect(h.page.voice.state).toBe("live");
  expect(h.page.view.screen).toEqual({ kind: "call" });
  expect(h.page.facts.dropped).toBeUndefined();
});

it("does not mistake another device's call state for ownership of a pre-start laptop attempt", async () => {
  const h = bootPage();
  h.page.onBridgeState(IDLE, 1, "run");
  const start = h.page.voice.start();
  h.page.onBridgeState({ ...LIVE, call: { ...LIVE.call, media: "phone" } }, 2, "run");
  h.page.onBridgeState(IDLE, 3, "run");
  expect(h.page.voice.state).toBe("connecting");
  await h.acknowledgeStart(4, "run");
  await start;
});

it("does not let a different bridge run erase a genuine ended-call warning", async () => {
  const h = await openCall();
  h.channel.dispatchEvent(new Event("close"));
  h.page.onBridgeState({ ...IDLE, call: { ...IDLE.call, dropped: "expired" } }, 4, "run");
  h.page.onBridgeState(IDLE, 1, "new-run");
  expect(h.page.view.screen).toMatchObject({ kind: "start", hint: "Your call dropped. The voice session expired. Start a new call here." });
});

it("shows browser-local device names through the real page entry and erases them on release", async () => {
  const h = await openCall();
  await Promise.resolve();
  await Promise.resolve();
  expect(h.elements.get("audio-devices")?.hidden).toBe(false);
  expect(h.elements.get("audio-devices")?.textContent).toBe("🎙 Synthetic page microphone · 🔈 System default");
  h.page.voice.release();
  expect(h.elements.get("audio-devices")?.hidden).toBe(true);
  expect(h.elements.get("audio-devices")?.textContent).toBe("");
});


it.each(["before opening", "while polling"] as const)("a sealed cancellation %s releases real page media and removes Start", async (when) => {
  const ticket = { v: 4, id: "cancellation-mailbox", key: new Uint8Array(32).fill(7) } as const;
  const routes = await sealRoutes(ticket, { offerPutUrl: "https://fake.s3/offer", answerGetUrl: "https://fake.s3/answer" });
  const cancelled = await seal(ticket.key, answerAad(ticket.id), '{"cancelled":true}');
  let noticeAvailable = when === "before opening";
  const answerReads: RequestInit[] = [];
  const fetchFn: typeof fetch = (_url, init) => {
    if (init?.method === "PUT") return Promise.resolve(new Response(null));
    const url = _url instanceof Request ? _url.url : _url.toString();
    if (url !== "https://fake.s3/answer") return Promise.resolve(new Response(null, { status: 403 }));
    answerReads.push(init ?? {});
    return Promise.resolve(noticeAvailable ? new Response(cancelled.slice()) : new Response(null, { status: 403 }));
  };
  const h = bootPage({ fragment: new URL(encodeLink("https://fake.s3/page", ticket)).hash, routes, fetchFn });
  if (!noticeAvailable) {
    await vi.waitFor(() => { expect(answerReads).toHaveLength(1); });
    expect(h.page.voice.state).toBe("connecting");
    expect(h.stopTrack).not.toHaveBeenCalled();
    noticeAvailable = true;
  }
  await vi.waitFor(() => { expect(h.page.voice.state).toBe("idle"); }, { timeout: 2000 });
  expect(h.stopTrack).toHaveBeenCalledOnce();
  expect(h.closePeer).toHaveBeenCalledOnce();
  expect(h.applySdp).not.toHaveBeenCalled();
  expect(h.page.facts.linkSpent).toBe(true);
  expect(h.page.view.screen.kind).toBe("ended");
  expect(h.page.view.screen).toHaveProperty("detail", expect.stringMatching(/cancelled.*fresh link/i));
  expect(h.elements.get("start")?.hidden).toBe(true);
  expect(answerReads.every(init => init.cache === "no-store")).toBe(true);
});


it("closing and reopening the real QR card leaves the pending link available without a cancellation command", async () => {
  const h = bootPage();
  const pending = { id: "qr-link", expiresAt: "2099-01-01T00:00:00.000Z" };
  h.page.onBridgeState({ ...IDLE, remoteLink: pending, features: { ...IDLE.features, remoteLinks: true } }, 1, "run");
  const card = h.elements.get("remote");
  const toggle = h.elements.get("remote-toggle");
  if (card === undefined || toggle === undefined) throw new Error("Missing QR card controls");
  card.hidden = true;
  toggle.dispatchEvent(new Event("click"));
  await vi.waitFor(() => { expect(h.elements.get("remote-copy")?.disabled).toBe(false); });
  expect(card.hidden).toBe(false);
  toggle.dispatchEvent(new Event("click"));
  expect(card.hidden).toBe(true);
  expect(h.page.facts.bridge?.state?.remoteLink).toEqual(pending);
  toggle.dispatchEvent(new Event("click"));
  await Promise.resolve();
  expect(card.hidden).toBe(false);
  expect(h.commands.map(c => c.name)).toEqual(["remoteLink.mint"]);
});
