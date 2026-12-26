/**
 * The local page's final notice follows a confirmed call ending even when media loss arrives
 * first and the browser declines to close its tab. The real entry, media client, lifecycle and
 * view run together; browser edges are inert and no network or microphone is accessed.
 * @see ../../../../../docs/superpowers/specs/2026-11-01-companion-page-brief.md (dead state)
 * @see ../../../../../docs/superpowers/specs/2026-12-09-ready-call.md (first Call press)
 * @see ../../../../../docs/superpowers/specs/2026-12-09-phone-rejoin-design.md
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { beforeAll, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { bridgeEnvelopeSchema, commandResultSchemas, SURFACE_PROTOCOL } from "@agtvox/contracts";
import type { BridgeState, ReceivedSurfaceEventBody } from "@agtvox/contracts";
import type { CallFacts, CallView } from "../../../src/web/call-view.js";
import type { VoiceClient } from "../../../src/web/voice-client.js";
import { FAKE_SDP_ANSWER, startBridge } from "../../conformance/bridge-fixture.js";
import { fakeStore } from "../../mailbox/fake-store.js";
import { FAST_MAILBOX_TIMINGS, openOnPhone, storeFetch } from "../../mailbox/fake-phone.js";
import { PhoneStartFailedError } from "../../../src/web/mailbox-transport.js";
import { seal } from "../../../src/mailbox/crypto.js";
import { answerAad, encodeLink, ROUTES_META_NAME, sealRoutes } from "../../../src/mailbox/link.js";
import { openDesiredState } from "../../../src/mailbox/call-objects.js";
import { fromBase64Url } from "../../../src/mailbox/crypto.js";
import { sealRejoinResponse } from "../../../src/mailbox/rejoin-wire.js";

/** Read-only test exports appended to the real page entry by the bundler. */
interface Page {
  readonly facts: CallFacts;
  readonly view: CallView;
  readonly voice: VoiceClient;
  readonly onBridgeState: (state: BridgeState, rev: number, run: string) => void;
  readonly transport: { readonly clientId: string };
  readonly pageAddress: URL;
  readonly signedPhoneAddress: string;
  readonly onBridgeLink: (link: "open" | "connecting" | "lost") => void;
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
  play(): Promise<void> { return Promise.resolve(); }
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
          contents: readFileSync(args.path, "utf8") + "\nexport { facts, view, voice, onBridgeState, onBridgeEvent, onBridgeLink, transport, pageAddress, signedPhoneAddress };",
          loader: "ts",
        }));
        builder.onLoad({ filter: /\/web\/bridge-connection\.ts$/ }, () => ({
          contents: `/** The page's socket edge: answers SDP locally and opens no connection. */
            export class BridgeConnection {
              get canSend() { return !globalThis.socketUnavailable; }
              start() {} stop() {}
              send(name, args) {
                globalThis.pageCommands.push({ name, args });
                if (globalThis.sendPageCommand !== undefined) return globalThis.sendPageCommand(name, args);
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

/** Simulates the trusted input delivered to the Start button by the browser. */
function pressStart(button: Element | undefined): void {
  if (button === undefined) throw new Error("Start button is missing");
  const click = new Event("click");
  Object.defineProperty(click, "isTrusted", { value: true });
  button.dispatchEvent(click);
}

it.each([7, null])("keeps Call disabled until the first snapshot, then sends its binding generation %s on the first press", async (generation) => {
  const h = bootPage();
  const button = h.elements.get("start");
  h.page.onBridgeLink("open");
  expect(button?.disabled).toBe(true);
  expect(h.documentTitle).toBe("Agent Vox");
  pressStart(button);
  expect(h.microphoneTracks).toHaveLength(0);

  const session = generation === null ? null : {
    agent: "test", id: "s-ready", bindingGeneration: generation, label: "Ready session", cwd: null, reachable: true, activitySeen: true,
  };
  h.page.onBridgeState({ ...IDLE, session }, 1, "run");
  expect(button?.disabled).toBe(false);
  expect(h.documentTitle).toBe("Agent Vox · ready to call");
  pressStart(button);
  await vi.waitFor(() => {
    expect(h.commands.filter(({ name }) => name === "call.start")).toEqual([
      { name: "call.start", args: { sdpOffer: "v=0 offer", bindingGeneration: generation } },
    ]);
  });
});

it("sends the binding shown at the Call press even if a new binding arrives before the SDP offer", async () => {
  const h = bootPage();
  const selected = { agent: "test", id: "s-original", bindingGeneration: 1, label: "Original", cwd: null, reachable: true, activitySeen: true };
  h.page.onBridgeState({ ...IDLE, session: selected }, 1, "run");
  pressStart(h.elements.get("start"));
  h.page.onBridgeState({ ...IDLE, session: { ...selected, id: "s-replacement", bindingGeneration: 2 } }, 2, "run");
  await vi.waitFor(() => {
    expect(h.commands).toContainEqual({ name: "call.start", args: { sdpOffer: "v=0 offer", bindingGeneration: 1 } });
  });
});

/** A fresh, isolated page carrying one real media-client call behind inert browser boundaries. */
function bootPage(mailbox?: {
  readonly fragment: string; readonly routes: string; readonly fetchFn: typeof fetch; readonly rejectSdp?: boolean; readonly iceStalled?: boolean; readonly startOnOpen?: boolean;
  readonly address?: URL; readonly storage?: Storage;
}, sendPageCommand?: (name: string, args: unknown) => Promise<unknown>, localFetch?: typeof fetch): {
  commands: { name: string; args: unknown }[];
  /** Every microphone track the page was granted, so a test can read whether it carries sound. */
  microphoneTracks: { readonly enabled: boolean }[];
  stopTrack: ReturnType<typeof vi.fn>; applySdp: ReturnType<typeof vi.fn>; closePeer: ReturnType<typeof vi.fn>;
  page: Page; acknowledgeStart: (rev: number, run: string) => Promise<void>; latestChannel: () => Channel; elements: Map<string, Element>; close: ReturnType<typeof vi.fn>;
  readonly documentTitle: string;
} {
  const elements = new Map<string, Element>();
  const close = vi.fn();
  const commands: { name: string; args: unknown }[] = [];
  const channels: Channel[] = [];
  const startAcks: ((rev: number) => void)[] = [];
  const stopTrack = vi.fn();
  const microphoneTracks: { enabled: boolean }[] = [];
  const applySdp = vi.fn();
  const closePeer = vi.fn();
  /** A negotiated browser peer whose media never leaves the test. */
  class Peer extends EventTarget {
    readonly iceGatheringState = "complete";
    readonly connectionState = mailbox?.iceStalled === true ? "connecting" : "connected";
    readonly localDescription = { sdp: "v=0 offer" };
    addTrack(): void { return; }
    createDataChannel(): Channel {
      const channel = new Channel();
      channels.push(channel);
      return channel;
    }
    createOffer(): Promise<object> { return Promise.resolve({}); }
    setLocalDescription(): Promise<void> { return Promise.resolve(); }
    setRemoteDescription(): Promise<void> {
      applySdp();
      if (mailbox?.rejectSdp === true) return Promise.reject(new Error("Synthetic browser SDP rejection."));
      if (mailbox !== undefined) {
        const track = { kind: "audio", readyState: "live" };
        this.dispatchEvent(Object.assign(new Event("track"), { track }));
      }
      return Promise.resolve();
    }
    close(): void { closePeer(); }
  }
  /** Permission-granted browser media includes event semantics as well as stoppable tracks. */
  function microphone(): EventTarget & { getTracks(): EventTarget[]; getAudioTracks(): EventTarget[] } {
    const track = Object.assign(new EventTarget(), {
      stop: stopTrack, enabled: true, label: "Synthetic page microphone", readyState: "live",
      getSettings: () => ({ deviceId: "synthetic-page-microphone" }),
    });
    microphoneTracks.push(track);
    return Object.assign(new EventTarget(), { getTracks: () => [track], getAudioTracks: () => [track] });
  }
  const module: { exports: unknown } = { exports: {} };
  const document = {
    body: new Element(), documentElement: new Element(), title: "Agent Vox",
    querySelector: (selector: string) => {
      if (mailbox?.address !== undefined && selector.includes("agentvox-page")) return {};
      if (mailbox !== undefined && selector.includes("voice-mailbox-routes")) return { content: mailbox.routes };
      if (mailbox?.startOnOpen === true && selector.includes("voice-mailbox-start-on-open")) return { content: "yes" };
      return null;
    },
    createElement: () => new Element(), addEventListener: () => undefined,
    getElementById: (id: string) => {
      let element = elements.get(id);
      if (element === undefined) { element = new Element(); elements.set(id, element); }
      return element;
    },
  };
  runInNewContext(bundle, {
    module, pageCommands: commands, pageStartAcks: startAcks, sendPageCommand, socketUnavailable: localFetch !== undefined, crypto, URL, URLSearchParams, AbortController, DOMException,
    TextEncoder, TextDecoder, Uint8Array, Request, atob, btoa, performance, AbortSignal, queueMicrotask,
    history: { replaceState: () => undefined },
    HTMLElement: Element, HTMLButtonElement: Element, HTMLAudioElement: Element, HTMLDetailsElement: Element,
    SVGSVGElement: Element, SVGPathElement: Element, RTCPeerConnection: Peer,
    MediaStream: class {
      constructor(readonly tracks: unknown[]) {}
      getAudioTracks(): unknown[] { return this.tracks; }
    },
    document,
    window: {
      close, addEventListener: () => undefined,
      sessionStorage: mailbox?.storage,
      matchMedia: () => ({ matches: true, addEventListener: () => undefined }),
    },
    location: mailbox?.address ?? { hash: mailbox?.fragment ?? "", search: "", pathname: "/", protocol: mailbox === undefined ? "http:" : "https:", host: mailbox === undefined ? "127.0.0.1:54321" : "fake.s3" },
    localStorage: { getItem: () => null, setItem: () => undefined },
    navigator: { mediaDevices: { getUserMedia: () => Promise.resolve(microphone()) } },
    requestAnimationFrame: () => 0, setInterval: () => 0, setTimeout: mailbox === undefined ? () => 0 : setTimeout, clearTimeout,
    console: { warn: () => undefined },
    fetch: mailbox?.fetchFn ?? localFetch ?? (() => Promise.reject(new Error("a page lifecycle test must not open the network"))),
  });
  const page = module.exports as Page;
  return {
    page, elements, close, commands, microphoneTracks, stopTrack, applySdp, closePeer,
    get documentTitle() { return document.title; },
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

it.each([
  ["close_requested", "reconnects with the microphone silent"],
  ["expired", "reports voice expiry and releases the microphone"],
] as const)("on a provider %s close the phone %s", async (reason, _detail) => {
  const h = await handoverBridge();
  const address = new URL(await h.mint());
  const invite = await openOnPhone(h.fake, address.href);
  const { id } = invite.link;
  const html = new TextDecoder().decode(h.fake.objects.get(`calls/${id}/index.html`));
  const routes = new RegExp(`<meta name="${ROUTES_META_NAME}" content="([A-Za-z0-9_-]+)" />`).exec(html)?.[1];
  if (routes === undefined) throw new Error("missing test phone routes");
  const phone = bootPage({ address, fragment: address.hash, routes, fetchFn: storeFetch(h.fake) });
  try {
    void phone.page.voice.start();
    await vi.waitFor(() => { expect(phone.applySdp).toHaveBeenCalledOnce(); }, { timeout: 2000 });
    const peer = phone.latestChannel();
    peer.message({ type: "session.started" });
    await vi.waitFor(() => { expect(phone.page.voice.state).toBe("live"); }, { timeout: 2000 });
    if (reason === "expired") h.dropCall(reason);
    else h.disconnectSideband();
    peer.message({ type: "session.closed", reason });
    if (reason === "expired") {
      await vi.waitFor(() => {
        expect(phone.page.view.screen).toMatchObject({ kind: "ended",
          detail: "The voice session expired. Ask the laptop for a fresh remote link." });
        expect(phone.stopTrack).toHaveBeenCalledOnce();
      });
    } else {
      expect(phone.elements.get("status-text")?.textContent).toBe("Reconnecting…");
      expect(phone.microphoneTracks).toHaveLength(1);
      expect(phone.microphoneTracks[0]?.enabled).toBe(false);
      expect(phone.stopTrack).not.toHaveBeenCalled();
    }
  } finally {
    phone.elements.get("end")?.dispatchEvent(new Event("click"));
    phone.page.voice.release();
    await h.server.close();
  }
});

it("retains the phone page address and signature without the invitation fragment", () => {
  const address = new URL("https://fake.s3/calls/test-phone/index.html?signature=test#m=invitation-key");
  const { page } = bootPage({ address, fragment: address.hash, routes: "", fetchFn: () => Promise.resolve(new Response(null, { status: 404 })) });
  expect(page.pageAddress.href).toBe("https://fake.s3/calls/test-phone/index.html?signature=test");
  expect(page.signedPhoneAddress).toBe(page.pageAddress.href);
});

it.each([
  ["revoked", "The call was ended from the laptop."],
  ["voice-expired", "The voice session expired. Ask the laptop for a fresh remote link."],
] as const)("reads an erased call's %s disposition on reload before opening the microphone", async (refused, detail) => {
  const address = new URL("https://fake.s3/calls/reload-call/index.html");
  const id = "reload-call";
  const key = fromBase64Url("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
  const route = (slot: string) => new URL(slot, address).href;
  const expiresAt = Date.UTC(2099, 0, 1);
  const routes = { page: address.href, status: route("status"), control: route("control"), media: route("media"),
    rejoin: route("rejoin"), rejoinAnswer: route("rejoin-answer"), revision: 1, expiresAt };
  const stored = new Map([[ `agentvox.rejoin.${id}`, JSON.stringify({
    id, key: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", claim: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE",
    routes, rejoinUntil: Date.now() + 60_000, windowMs: 60 * 60_000, attempt: 0, seq: 3,
  })]]);
  const storage: Storage = {
    get length() { return stored.size; },
    clear: () => { stored.clear(); },
    key: (index) => [...stored.keys()][index] ?? null,
    getItem: (name) => stored.get(name) ?? null,
    setItem: (name, value) => { stored.set(name, value); },
    removeItem: (name) => { stored.delete(name); },
  };
  const ending = await sealRejoinResponse(key, id, { attempt: 0, outcome: { refused } });
  const writes: string[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (init?.method === "PUT") {
      writes.push(url);
      if (url === routes.control) {
        const body = new Uint8Array(await new Response(init.body).arrayBuffer());
        expect(await openDesiredState(key, id, body)).toMatchObject({ seq: 4, call: "ended" });
      }
    }
    return url === routes.rejoinAnswer ? new Response(ending.slice()) : new Response(null, { status: 404 });
  };
  const phone = bootPage({ address, fragment: "", routes: "", storage, fetchFn });
  try {
    await vi.waitFor(() => {
      expect(phone.page.view.screen).toMatchObject({ kind: "ended", detail });
      expect(writes).toEqual([routes.control]);
    });
    expect(phone.microphoneTracks).toHaveLength(0);
    expect(stored.size).toBe(0);
  } finally {
    phone.elements.get("end")?.dispatchEvent(new Event("click"));
    phone.page.voice.release();
  }
});

it("releases the phone waiting for commit when handover fails and its final status is erased", async () => {
  const h = await handoverBridge();
  let finishLaptop = (): void => undefined;
  let releasePhone = (): void => undefined;
  try {
    await h.send("call.start", { bindingGeneration: null, sdpOffer: "v=0 laptop" });
    finishLaptop = h.holdClose();
    const address = new URL(await h.mint());
    const { link: { id } } = await openOnPhone(h.fake, address.href);
    const html = new TextDecoder().decode(h.fake.objects.get(`calls/${id}/index.html`));
    const routes = new RegExp(`<meta name="${ROUTES_META_NAME}" content="([A-Za-z0-9_-]+)" />`).exec(html)?.[1];
    if (routes === undefined) throw new Error("missing test phone routes");
    const read = storeFetch(h.fake);
    const phone = bootPage({ address, fragment: address.hash, routes, fetchFn: (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      return new URL(url).pathname.endsWith("/status") ? Promise.resolve(new Response(null, { status: 404 })) : read(input, init);
    } });
    releasePhone = () => { phone.page.voice.release(); };
    void phone.page.voice.start();
    await vi.waitFor(() => { expect(phone.applySdp).toHaveBeenCalledOnce(); }, { timeout: 2000 });
    phone.latestChannel().message({ type: "session.started" });
    await vi.waitFor(() => { expect(h.server.stateStore.state.call.phase).toBe("ending"); });
    h.disconnectSideband();
    finishLaptop();
    await vi.waitFor(() => {
      expect(phone.page.voice.state).toBe("idle");
      expect(phone.stopTrack).toHaveBeenCalledOnce();
    });
  } finally {
    finishLaptop();
    releasePhone();
    await h.server.close();
  }
});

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
  return Object.assign(h, { channel });
}

it("marks a laptop tab showing Call moved to your phone as ended for browser focus", async () => {
  const h = await openCall();
  expect(h.documentTitle).toBe("Agent Vox");
  h.page.onBridgeEvent({ kind: "call.ended", by: "moved-to-phone" });
  h.page.onBridgeState(IDLE, 4, "run");
  expect(h.elements.get("notice-title")?.textContent).toBe("Call moved to your phone");
  expect(h.documentTitle).toBe("Agent Vox · call ended");
});

it("marks an idle tab with a Call button as callable for ready", () => {
  const h = bootPage();
  expect(h.documentTitle).toBe("Agent Vox");
  h.page.onBridgeLink("open");
  h.page.onBridgeState(IDLE, 1, "run");
  expect(h.elements.get("start")?.hidden).toBe(false);
  expect(h.documentTitle).toBe("Agent Vox · ready to call");
  h.page.onBridgeLink("lost");
  expect(h.documentTitle).toBe("Agent Vox");
});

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
  expect(h.close).toHaveBeenCalledTimes(by === "moved-to-phone" ? 0 : 1);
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

it.each(["provider-first", "bridge-first"] as const)("keeps the laptop tab open after %s media release until the move is confirmed", async (order) => {
  const h = await openCall();
  const ending: BridgeState = { ...LIVE, call: { ...LIVE.call, phase: "ending" } };
  if (order === "provider-first") h.channel.message({ type: "session.closed", reason: "close_requested" });
  else h.page.onBridgeState(ending, 3, "run");
  expect(h.stopTrack).toHaveBeenCalledOnce();
  expect(h.page.voice.state).toBe("idle");
  expect(h.page.view.status.text).toBe("Ending the call");
  expect(h.close).not.toHaveBeenCalled();
  h.page.onBridgeState(ending, 4, "run");
  expect(h.close).not.toHaveBeenCalled();
  h.page.onBridgeEvent({ kind: "call.ended", by: "moved-to-phone" });
  expect(h.page.view.screen).toMatchObject({ kind: "ended", title: "Call moved to your phone" });
  expect(h.close).not.toHaveBeenCalled();
});

it("shows the ordinary ending if the laptop has released media and the move fails", async () => {
  const h = await openCall();
  h.page.onBridgeState({ ...LIVE, call: { ...LIVE.call, phase: "ending" } }, 3, "run");
  expect(h.stopTrack).toHaveBeenCalledOnce();
  expect(h.close).not.toHaveBeenCalled();
  h.page.onBridgeState(IDLE, 4, "run");
  expect(h.page.view.screen).toMatchObject({ kind: "ended", title: "Call ended" });
  expect(h.close).toHaveBeenCalledOnce();
});

it("offers End call and the signing deadline on the laptop while the phone is disconnected", () => {
  const h = bootPage();
  h.page.onBridgeState({ ...IDLE, call: {
    ...IDLE.call, phase: "awaiting-rejoin", media: "phone",
    rejoinUntil: Date.parse("2026-12-09T20:00:00Z"), rejoinLimited: true,
  } }, 1, "run");
  expect(h.elements.get("status-text")?.textContent).toContain("Phone disconnected, can rejoin until");
  expect(h.elements.get("status-text")?.textContent).toContain("Signing credentials shorten this window");
  expect(h.elements.get("end")?.disabled).toBe(false);
  expect(h.elements.get("notice")?.hidden).toBe(true);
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
  const h = bootPage({ fragment: new URL(encodeLink("https://fake.s3/page", ticket)).hash, routes, fetchFn, startOnOpen: true });
  expect(h.page.voice.state).toBe("connecting");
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

/** Runs the actual page command against an ephemeral bridge with a sealed in-memory mailbox. */
async function handoverBridge(connectingSideband?: number, callTimeReads: Promise<void> = Promise.resolve()) {
  const fake = fakeStore();
  const moves = vi.fn();
  const answerFailed = vi.fn();
  const controlReads = vi.fn();
  const h = await startBridge(0, {
    mailbox: {
      store: {
        ...fake.store,
        getObject: async (key, limit) => {
          if (key.endsWith("/control")) controlReads();
          // A test can hold the bridge's reads of the phone's objects while the phone writes them.
          if (key.endsWith("/control") || key.endsWith("/media")) await callTimeReads;
          return fake.store.getObject(key, limit);
        },
      },
      timings: FAST_MAILBOX_TIMINGS,
    },
    ...(connectingSideband === undefined ? {} : { connectingSideband }),
    emit: (event) => {
      if (event.kind === "call.moved-to-phone") moves();
      if (event.kind === "mailbox.answer-failed") answerFailed();
    },
  });
  let count = 0;
  const send = async (name: string, args: unknown, id = "laptop-page") => {
    const response = await fetch(`http://127.0.0.1:${String(h.port)}/api/surface/commands`, {
      method: "POST", headers: { "content-type": "application/json", origin: `http://127.0.0.1:${String(h.port)}` },
      body: JSON.stringify({
        surface: { host: "page", role: "media", id },
        command: { type: "command", id: `page-${String(++count)}`, name, args },
      }),
    });
    const result = bridgeEnvelopeSchema.parse(await response.json());
    return result.type === "ack" ? { ok: true, rev: result.rev, result: result.result } : { ok: false };
  };
  const mint = async (): Promise<string> => {
    const result = await send("remoteLink.mint", {});
    return commandResultSchemas["remoteLink.mint"].parse(result.result).link;
  };
  return { ...h, fake, send, mint, moves, answerFailed, controlReads };
}

it("Hang up stops laptop capture and cancels a staged phone while the surface socket is disconnected", async () => {
  const h = await handoverBridge(2);
  try {
    const commands = vi.fn<typeof fetch>((url, init) => {
      expect(url).toBe("/api/surface/commands");
      expect(init?.method).toBe("POST");
      return fetch(`http://127.0.0.1:${String(h.port)}/api/surface/commands`, init);
    });
    const laptop = bootPage(undefined, (name, args): Promise<unknown> => h.send(name, args, laptop.page.transport.clientId), commands);
    laptop.page.onBridgeState(IDLE, 1, "run");
    await laptop.page.voice.start();
    laptop.latestChannel().message({ type: "session.started" });
    laptop.page.onBridgeState(LIVE, 2, "run");
    const phone = await openOnPhone(h.fake, await h.mint());
    const exchange = phone.exchange("v=0 synthetic phone", "phone");
    void exchange.catch(() => undefined);
    await vi.waitFor(() => { expect(h.sidebandCount()).toBe(2); });
    laptop.page.onBridgeLink("open");
    laptop.elements.get("end")?.dispatchEvent(new Event("click"));
    expect(laptop.stopTrack).toHaveBeenCalledOnce();
    expect(commands).toHaveBeenCalledOnce();
    expect(laptop.commands.map(({ name }) => name)).not.toContain("call.hangUp");
    await vi.waitFor(() => { expect(h.server.stateStore.state.call.phase).toBe("idle"); });
    h.openSideband();
    await expect(exchange).rejects.toBeInstanceOf(PhoneStartFailedError);
    expect(h.server.stateStore.state.call.phase).toBe("idle");
    expect(h.moves).not.toHaveBeenCalled();
  } finally {
    await h.server.close();
  }
});

it.each(["answer GET withheld", "SDP rejected", "ICE stalled"] as const)(
  "ignores early sideband readiness and preserves the laptop with %s", async (failure) => {
  const deadline = new AbortController();
  const h = await handoverBridge();
  try {
    const local = await h.send("call.start", { bindingGeneration: null, sdpOffer: "v=0 laptop" });
    expect(local.result).toMatchObject({ sdpAnswer: FAKE_SDP_ANSWER });
    const link = await h.mint();
    const ticket = await openOnPhone(h.fake, link);
    const html = new TextDecoder().decode(h.fake.objects.get(`calls/${ticket.link.id}/index.html`));
    const routes = new RegExp(`<meta name="${ROUTES_META_NAME}" content="([A-Za-z0-9_-]+)" />`).exec(html)?.[1];
    if (routes === undefined) throw new Error("missing test phone routes");
    vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    const read = storeFetch(h.fake);
    const answerRead = vi.fn();
    const phone = bootPage({
      fragment: new URL(link).hash,
      routes,
      fetchFn: (url, init) => {
        if ((url instanceof Request ? url.url : url.toString()).includes("/answer")) {
          answerRead();
          if (failure === "answer GET withheld") return Promise.resolve(new Response(null, { status: 403 }));
        }
        return read(url, init);
      },
      rejectSdp: failure === "SDP rejected",
      iceStalled: failure === "ICE stalled",
    });
    void phone.page.voice.start();
    await vi.waitFor(() => { expect(h.sidebandCount()).toBe(2); });
    h.voiceEvent({ type: "session.started", event_id: "early-sideband", session: { id: "live_2" } });
    await vi.waitFor(() => { expect(answerRead).toHaveBeenCalled(); });
    if (failure === "answer GET withheld") {
      expect(phone.applySdp).not.toHaveBeenCalled();
    } else {
      await vi.waitFor(() => { expect(phone.applySdp).toHaveBeenCalledOnce(); }, { timeout: 2_000 });
      if (failure === "ICE stalled") phone.latestChannel().message({ type: "session.started" });
    }
    expect(phone.page.voice.state).toBe(failure === "SDP rejected" ? "idle" : "connecting");
    // Let the bridge poll with the early provider event already delivered.
    await vi.waitFor(() => { expect(h.controlReads).toHaveBeenCalled(); });
    expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "laptop" });
    deadline.abort();
    await vi.waitFor(() => { expect(h.answerFailed).toHaveBeenCalledOnce(); });
    expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "laptop" });
    expect(h.moves).not.toHaveBeenCalled();
    phone.page.voice.release();
  } finally {
    vi.restoreAllMocks();
    await h.server.close();
  }
});

it("the real phone page acknowledges its media over the claimant channel before the laptop moves", async () => {
  const h = await handoverBridge();
  let releasePhone = (): void => undefined;
  try {
    expect((await h.send("call.start", { bindingGeneration: null, sdpOffer: "v=0 laptop" })).ok).toBe(true);
    const link = await h.mint();
    const ticket = await openOnPhone(h.fake, link);
    const html = new TextDecoder().decode(h.fake.objects.get(`calls/${ticket.link.id}/index.html`));
    const routes = new RegExp(`<meta name="${ROUTES_META_NAME}" content="([A-Za-z0-9_-]+)" />`).exec(html)?.[1];
    if (routes === undefined) throw new Error("missing test phone routes");
    const phone = bootPage({ fragment: new URL(link).hash, routes, fetchFn: storeFetch(h.fake) });
    releasePhone = () => { phone.page.voice.release(); };
    void phone.page.voice.start();
    await vi.waitFor(() => { expect(phone.applySdp).toHaveBeenCalledOnce(); }, { timeout: 2000 });
    await vi.waitFor(() => { expect(h.controlReads).toHaveBeenCalled(); });
    expect(h.server.stateStore.state.call).toMatchObject({ media: "laptop", phase: "live" });
    phone.latestChannel().message({ type: "session.started" });
    await vi.waitFor(() => { expect(phone.page.voice.state).toBe("live"); });
    await vi.waitFor(() => { expect(h.server.stateStore.state.call).toMatchObject({ media: "phone", phase: "live" }); });
    expect(h.moves).toHaveBeenCalledOnce();
  } finally {
    releasePhone();
    await h.server.close();
  }
});

it("bug: the real phone page keeps its microphone silent from its media acknowledgement until the bridge commits the call (both voice models heard the user)", async () => {
  let readMedia = (): void => undefined;
  const h = await handoverBridge(undefined, new Promise<void>((resolve) => { readMedia = resolve; }));
  let releasePhone = (): void => undefined;
  try {
    expect((await h.send("call.start", { bindingGeneration: null, sdpOffer: "v=0 laptop" })).ok).toBe(true);
    const link = await h.mint();
    const ticket = await openOnPhone(h.fake, link);
    const html = new TextDecoder().decode(h.fake.objects.get(`calls/${ticket.link.id}/index.html`));
    const routes = new RegExp(`<meta name="${ROUTES_META_NAME}" content="([A-Za-z0-9_-]+)" />`).exec(html)?.[1];
    if (routes === undefined) throw new Error("missing test phone routes");
    const phone = bootPage({ fragment: new URL(link).hash, routes, fetchFn: storeFetch(h.fake) });
    releasePhone = () => { phone.page.voice.release(); };
    void phone.page.voice.start();
    await vi.waitFor(() => { expect(phone.applySdp).toHaveBeenCalledOnce(); }, { timeout: 2000 });
    phone.latestChannel().message({ type: "session.started" });
    // The acknowledgement has landed; the bridge has not read it, so the laptop still has the call.
    await vi.waitFor(() => { expect(h.fake.objects.get(`calls/${ticket.link.id}/media`)?.byteLength).toBeGreaterThan(0); });
    expect(h.server.stateStore.state.call).toMatchObject({ media: "laptop", phase: "live" });
    expect(phone.page.voice.state).toBe("connecting");
    expect(phone.microphoneTracks.map((track) => track.enabled)).toEqual([false]);
    readMedia();
    await vi.waitFor(() => { expect(phone.page.voice.state).toBe("live"); });
    expect(phone.microphoneTracks.map((track) => track.enabled)).toEqual([true]);
    await vi.waitFor(() => { expect(h.server.stateStore.state.call).toMatchObject({ media: "phone", phase: "live" }); });
  } finally {
    readMedia();
    releasePhone();
    await h.server.close();
  }
});

it("bug: a phone that hangs up while its media acknowledgement is in flight leaves the laptop's call up (the late acknowledgement overwrote the hang-up)", async () => {
  let readCallTime = (): void => undefined;
  const h = await handoverBridge(undefined, new Promise<void>((resolve) => { readCallTime = resolve; }));
  let releaseAcknowledgement = (): void => undefined;
  let releasePhone = (): void => undefined;
  try {
    expect((await h.send("call.start", { bindingGeneration: null, sdpOffer: "v=0 laptop" })).ok).toBe(true);
    const link = await h.mint();
    const ticket = await openOnPhone(h.fake, link);
    const html = new TextDecoder().decode(h.fake.objects.get(`calls/${ticket.link.id}/index.html`));
    const routes = new RegExp(`<meta name="${ROUTES_META_NAME}" content="([A-Za-z0-9_-]+)" />`).exec(html)?.[1];
    if (routes === undefined) throw new Error("missing test phone routes");
    const read = storeFetch(h.fake);
    const held = new Promise<void>((resolve) => { releaseAcknowledgement = resolve; });
    const acknowledging = vi.fn();
    let callTimePuts = 0;
    const phone = bootPage({
      fragment: new URL(link).hash,
      routes,
      // The page's first write to a call-time object is its media acknowledgement. It reaches
      // storage only after the test releases it, whatever the page has aborted on its side.
      fetchFn: async (url, init) => {
        const path = new URL(url instanceof Request ? url.url : url.toString()).pathname;
        if (init?.method === "PUT" && /\/calls\/[^/]+\/(control|media)$/.test(path) && callTimePuts++ === 0) {
          const { signal: _signal, ...unabortable } = init;
          acknowledging();
          await held;
          return read(url, unabortable);
        }
        return read(url, init);
      },
    });
    releasePhone = () => { phone.page.voice.release(); };
    void phone.page.voice.start();
    await vi.waitFor(() => { expect(phone.applySdp).toHaveBeenCalledOnce(); }, { timeout: 2000 });
    phone.latestChannel().message({ type: "session.started" });
    await vi.waitFor(() => { expect(acknowledging).toHaveBeenCalledOnce(); });
    phone.elements.get("end")?.dispatchEvent(new Event("click"));
    // The hang-up the phone states lands first, and the acknowledgement after it, both before the
    // bridge next reads the phone's objects.
    await vi.waitFor(() => { expect(callTimePuts).toBe(2); });
    const landed = h.fake.writes.length;
    releaseAcknowledgement();
    await vi.waitFor(() => { expect(h.fake.writes.length).toBeGreaterThan(landed); });
    readCallTime();
    await vi.waitFor(() => { expect(h.answerFailed).toHaveBeenCalledOnce(); });
    expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "laptop" });
    expect(h.moves).not.toHaveBeenCalled();
  } finally {
    readCallTime();
    releaseAcknowledgement();
    releasePhone();
    await h.server.close();
  }
});

it("writes the laptop's SDP response before broadcasting a live call", async () => {
  const h = await handoverBridge();
  const socket = new WebSocket(`ws://127.0.0.1:${String(h.port)}/api/surface`, { origin: `http://127.0.0.1:${String(h.port)}` });
  const received: string[] = [];
  try {
    socket.on("open", () => {
      socket.send(JSON.stringify({ type: "hello", protocol: SURFACE_PROTOCOL,
        surface: { host: "page", role: "media", id: "answer-recipient" } }));
    });
    socket.on("message", (data: Buffer) => {
      const frame = bridgeEnvelopeSchema.parse(JSON.parse(data.toString()));
      if (frame.type === "ack" && frame.commandId === "start") {
        expect(frame.result).toMatchObject({ sdpAnswer: FAKE_SDP_ANSWER });
        received.push("SDP answer");
      }
      // Only phase changes matter here; a state published for another reason repeats the phase.
      if (frame.type === "state" && received.at(-1) !== frame.state.call.phase) received.push(frame.state.call.phase);
    });
    await vi.waitFor(() => { expect(received).toEqual(["idle"]); });
    socket.send(JSON.stringify({ type: "command", id: "start", name: "call.start", args: { bindingGeneration: null, sdpOffer: "v=0 laptop" } }));
    await vi.waitFor(() => { expect(received).toEqual(["idle", "connecting", "SDP answer", "live"]); });
  } finally {
    socket.terminate();
    await h.server.close();
  }
});

it("only the connected laptop owner sees the move while another page's start is queued", async () => {
  const h = await handoverBridge();
  const sockets: WebSocket[] = [];
  const connect = (page: Page, id: string): WebSocket => {
    const socket = new WebSocket(`ws://127.0.0.1:${String(h.port)}/api/surface`, { origin: `http://127.0.0.1:${String(h.port)}` });
    sockets.push(socket);
    socket.on("open", () => {
      socket.send(JSON.stringify({ type: "hello", protocol: SURFACE_PROTOCOL, surface: { host: "page", role: "media", id } }));
    });
    socket.on("message", (data: Buffer) => {
      const frame = bridgeEnvelopeSchema.parse(JSON.parse(data.toString()));
      if (frame.type === "event") page.onBridgeEvent(frame.event);
      if (frame.type === "state") page.onBridgeState(frame.state, frame.rev, frame.run);
    });
    return socket;
  };
  let finish = (): void => undefined;
  try {
    const laptop = bootPage(undefined, h.send);
    connect(laptop.page, "laptop-page");
    await vi.waitFor(() => { expect(laptop.page.facts.bridge?.state?.call.phase).toBe("idle"); });
    await laptop.page.voice.start();
    laptop.latestChannel().message({ type: "session.started" });
    finish = h.holdClose();
    const phone = await openOnPhone(h.fake, await h.mint(), false, false);
    expect(await phone.exchange("v=0 staged phone", "test-phone")).toBe(FAKE_SDP_ANSWER);
    const second = bootPage(undefined, (name, args) => h.send(name, args, "queued-laptop"));
    connect(second.page, "queued-laptop");
    await vi.waitFor(() => { expect(second.page.facts.bridge?.state?.call.phase).toBe("live"); });
    const queued = second.page.voice.start();
    await vi.waitFor(() => { expect(second.commands.map(({ name }) => name)).toContain("call.start"); });
    await phone.acknowledgeMedia();
    await vi.waitFor(() => { expect(h.voiceSends(0)).toContainEqual(expect.objectContaining({ type: "session.close" })); });
    finish();
    await queued;
    second.latestChannel().message({ type: "session.started" });
    await vi.waitFor(() => {
      expect(laptop.page.view.screen).toMatchObject({ kind: "ended", title: "Call moved to your phone" });
      expect(second.page.facts.endedHow).not.toBe("moved");
      expect(second.page.voice.state).toBe("live");
    });
  } finally {
    for (const socket of sockets) socket.terminate();
    finish();
    await h.server.close();
  }
});

it("keeps the move confirmation visible after the phone later drops or hangs up", async () => {
  const h = await openCall();
  h.page.onBridgeEvent({ kind: "call.ended", by: "moved-to-phone" });
  h.page.onBridgeState({ ...IDLE, call: { ...IDLE.call, dropped: "expired" } }, 3, "run");
  h.page.onBridgeEvent({ kind: "call.ended", by: "phone" });
  expect(h.page.view.screen).toMatchObject({ kind: "ended", title: "Call moved to your phone" });
  expect(h.close).not.toHaveBeenCalled();
});

it("a laptop displaying a move confirmation ignores later call placements", async () => {
  const h = await openCall();
  h.page.onBridgeEvent({ kind: "call.ended", by: "moved-to-phone" });
  h.page.onBridgeState({ ...IDLE, call: { ...IDLE.call, placement: { status: "waiting", id: "another-call" } } }, 3, "run");
  expect(h.commands.filter((command) => command.name === "call.start")).toHaveLength(1);
  expect(h.page.view.screen).toMatchObject({ kind: "ended", title: "Call moved to your phone" });
});
