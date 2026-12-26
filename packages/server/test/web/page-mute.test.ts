/**
 * The companion page applies bridge-confirmed mute state to the microphone when media becomes
 * live, including confirmation that arrived while WebRTC was still connecting. The real page
 * entry, media client and mute control run together behind inert browser and bridge boundaries;
 * no network or physical microphone is accessed.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md (Media endpoint)
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { beforeAll, expect, it, vi } from "vitest";
import type { BridgeState, ReceivedSurfaceEventBody } from "@agtvox/contracts";

/** The page state inspected by this integration test. */
interface Page {
  readonly facts: { readonly muted: boolean };
  readonly muteControl: { readonly view: () => { readonly muted: boolean; readonly syncing: boolean } } | null;
  readonly onBridgeEvent: (event: ReceivedSurfaceEventBody) => void;
  readonly transcript: { readonly turns: () => readonly { readonly text: string }[] };
  readonly onBridgeState: (state: BridgeState, rev: number, run: string) => void;
  readonly voice: { readonly state: string; readonly start: () => Promise<void> };
}

/** Only DOM behavior reached while one synthetic call connects is represented. */
class Element extends EventTarget {
  readonly dataset: Record<string, string> = {};
  readonly style = { setProperty: () => undefined };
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

/** The call's device channel, with service events controlled by the test. */
class Channel extends EventTarget {
  readonly readyState = "open";
  send(): void { return; }
  close(): void { return; }
  message(event: unknown): void {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
  }
}

let bundle: string;
beforeAll(async () => {
  const result = await build({
    entryPoints: [join(import.meta.dirname, "../../src/web/main.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    write: false,
    plugins: [
      {
        name: "inert-page-edges",
        setup(builder) {
          builder.onLoad({ filter: /\/web\/main\.ts$/ }, (args) => ({
            contents: `${readFileSync(args.path, "utf8")}\nexport { facts, muteControl, onBridgeEvent, onBridgeState, transcript, voice };`,
            loader: "ts",
          }));
          builder.onLoad({ filter: /\/web\/bridge-connection\.ts$/ }, () => ({
            contents: `/** The page's socket edge answers SDP locally and opens no connection. */
              export class BridgeConnection {
                start() {} stop() {}
                send(name, args) {
                  if (name === "call.start") pageOffers.push(args);
                  const result = name === "call.start" ? { sdpAnswer: "v=0 answer" }
                    : name === "remoteLink.mint" ? { id: "qr-link", link: "https://fake.s3/page#m=key", expiresAt: "2099-01-01T00:00:00.000Z" }
                    : undefined;
                  return Promise.resolve({ ok: true, rev: 1, result });
                }
              }`,
            loader: "js",
          }));
          builder.onLoad({ filter: /\/web\/audio-meter\.ts$/ }, () => ({
            contents: `/** The meter edge never opens an audio context in a page-state test. */
              export const BAR_COUNT = 0;
              export class AudioMeter {
                resume() {} attach() {} levels() { return { mic: 0, output: 0 }; }
                micBars() { return []; } outputWave() { return null; }
              }`,
            loader: "js",
          }));
        },
      },
    ],
  });
  const output = result.outputFiles[0];
  if (output === undefined) throw new Error("page bundle was not produced");
  bundle = output.text;
});

const IDLE: BridgeState = {
  call: { phase: "idle", media: null, placement: null },
  muted: false,
  session: null,
  agent: { requests: [], lastEnded: null },
  permission: null,
  remoteLink: null,
  features: { remoteLinks: false, voice: { missing: [] } },
};

const LIVE: BridgeState = { ...IDLE, call: { phase: "live", media: "laptop", placement: null } };

const CONNECTING: BridgeState = { ...IDLE, call: { phase: "connecting", media: "laptop", placement: null } };

const MUTED_CONNECTING: BridgeState = {
  ...IDLE,
  call: { phase: "connecting", media: "laptop", placement: null },
  muted: true,
};

/** Starts an isolated page with one observable synthetic microphone track. */
function bootPage(): {
  readonly channel: () => Channel;
  readonly clickForget: () => void;
  readonly close: () => void;
  readonly elements: ReadonlyMap<string, Element>;
  readonly acquireMicrophone: () => Promise<unknown>;
  readonly offers: readonly unknown[];
  readonly page: Page;
  readonly track: { enabled: boolean };
} {
  const close = vi.fn();
  const elements = new Map<string, Element>();
  const offers: unknown[] = [];
  const channels: Channel[] = [];
  const track = Object.assign(new EventTarget(), {
    enabled: true,
    label: "Synthetic page microphone",
    readyState: "live",
    stop: () => undefined,
    getSettings: () => ({ deviceId: "synthetic-page-microphone" }),
  });
  const microphone = Object.assign(new EventTarget(), {
    getTracks: () => [track],
    getAudioTracks: () => [track],
  });
  const acquireMicrophone = vi.fn(() => Promise.resolve(microphone));
  /** A negotiated browser peer whose media never leaves the test. */
  class Peer extends EventTarget {
    readonly iceGatheringState = "complete";
    readonly localDescription = { sdp: "v=0 offer" };
    addTrack(): { replaceTrack: () => Promise<void> } { return { replaceTrack: () => Promise.resolve() }; }
    createDataChannel(): Channel {
      const channel = new Channel();
      channels.push(channel);
      return channel;
    }
    createOffer(): Promise<object> { return Promise.resolve({}); }
    setLocalDescription(): Promise<void> { return Promise.resolve(); }
    setRemoteDescription(): Promise<void> { return Promise.resolve(); }
    close(): void { return; }
  }
  const module: { exports: unknown } = { exports: {} };
  runInNewContext(bundle, {
    module,
    pageOffers: offers,
    crypto,
    performance,
    URL,
    URLSearchParams,
    AbortController,
    Date: class extends Date {
      static override now(): number { return 100_000; }
    },
    DOMException,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    Request,
    atob,
    btoa,
    history: { replaceState: () => undefined },
    HTMLElement: Element,
    HTMLButtonElement: Element,
    HTMLAudioElement: Element, HTMLDetailsElement: Element,
    SVGSVGElement: Element,
    SVGPathElement: Element,
    RTCPeerConnection: Peer,
    document: {
      body: new Element(),
      documentElement: new Element(),
      title: "",
      querySelector: () => null,
      createElement: () => new Element(),
      addEventListener: () => undefined,
      getElementById: (id: string) => {
        let element = elements.get(id);
        if (element === undefined) {
          element = new Element();
          elements.set(id, element);
        }
        return element;
      },
    },
    window: {
      close,
      addEventListener: () => undefined,
      matchMedia: () => ({ matches: true, addEventListener: () => undefined }),
    },
    location: { hash: "", search: "", pathname: "/", protocol: "http:", host: "127.0.0.1:54321" },
    localStorage: { getItem: () => null, setItem: () => undefined },
    navigator: { mediaDevices: { getUserMedia: acquireMicrophone } },
    requestAnimationFrame: () => 0,
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout,
    console: { warn: () => undefined },
    fetch: () => Promise.reject(new Error("a page mute test must not open the network")),
  });
  return {
    page: module.exports as Page,
    close,
    elements,
    acquireMicrophone,
    offers,
    clickForget: () => { elements.get("forget")?.dispatchEvent(new Event("click")); },
    track,
    channel: () => {
      const channel = channels.at(-1);
      if (channel === undefined) throw new Error("media channel was not created");
      return channel;
    },
  };
}

/** Lets the page's click handler see the same trusted flag a physical press would carry. */
function pressStart(element: Element | undefined): void {
  if (element === undefined) throw new Error("Start call is missing");
  const click = new Event("click");
  Object.defineProperty(click, "isTrusted", { value: true });
  element.dispatchEvent(click);
}

it("shows the countdown and sends the displayed ring only after pickup", async () => {
  const h = bootPage();
  const ring = { id: "ring-1", status: "waiting", expiresAt: 400_000, sessionLabel: "Ringing project" } as const;
  h.page.onBridgeState({ ...IDLE, call: { ...IDLE.call, placement: ring } }, 1, "run");
  expect(h.elements.get("start-hint")?.textContent).toContain("5:00");
  expect(h.elements.get("start-hint")?.textContent).toContain("Ringing project");
  const start = h.elements.get("start");
  start?.dispatchEvent(new Event("click"));
  expect(h.acquireMicrophone).not.toHaveBeenCalled();
  pressStart(start);
  await vi.waitFor(() => { expect(h.offers).toEqual([{ sdpOffer: "v=0 offer", bindingGeneration: null, ring: ring.id }]); });
});

it("offers a fresh Start after expiry without sending the expired ring id", async () => {
  const h = bootPage();
  const ring = { id: "ring-1", status: "waiting", expiresAt: 220_000 } as const;
  h.page.onBridgeState({ ...IDLE, call: { ...IDLE.call, placement: ring } }, 1, "run");
  const start = h.elements.get("start");
  h.page.onBridgeState({ ...IDLE, call: { ...IDLE.call, placement: { id: ring.id, status: "lapsed" } } }, 2, "run");
  expect(h.elements.get("start-hint")?.textContent).toContain("Ring expired");
  expect(start?.disabled).toBe(false);
  expect(h.acquireMicrophone).not.toHaveBeenCalled();
  pressStart(start);
  await vi.waitFor(() => { expect(h.offers).toEqual([{ sdpOffer: "v=0 offer", bindingGeneration: null }]); });
});

it("regression: a terminal mute confirmed during setup disables the microphone when media becomes live", async () => {
  const h = bootPage();
  h.page.onBridgeState(IDLE, 1, "run");
  // The bridge's connecting state reaches the page before its answer to the start.
  const starting = h.page.voice.start();
  h.page.onBridgeState(MUTED_CONNECTING, 2, "run");
  await starting;

  h.channel().message({ type: "session.started" });

  expect(h.page.voice.state).toBe("live");
  expect(h.track.enabled).toBe(false);
  expect(h.page.muteControl?.view()).toEqual({ muted: true, syncing: false });
  expect(h.page.facts.muted).toBe(true);
});

it("silences a microphone opened after terminal mute without waiting for session.started", async () => {
  const h = bootPage();
  h.page.onBridgeState(IDLE, 1, "run");
  const starting = h.page.voice.start();
  h.page.onBridgeState(MUTED_CONNECTING, 2, "run");
  await starting;

  expect(h.page.voice.state).toBe("connecting");
  expect(h.track.enabled).toBe(false);
});

it("keeps a reloaded tab open when the other tab's ending arrives before idle", () => {
  const h = bootPage();
  h.page.onBridgeState(LIVE, 1, "run");
  h.page.onBridgeEvent({ kind: "call.ended", by: "page" });
  h.page.onBridgeState(IDLE, 2, "run");

  expect(h.close).not.toHaveBeenCalled();
});

it("offers pickup on a tab that stayed open after its prior call ended", async () => {
  const h = bootPage();
  h.page.onBridgeState(IDLE, 1, "run");
  const starting = h.page.voice.start();
  h.page.onBridgeState(CONNECTING, 2, "run");
  await starting;
  h.channel().message({ type: "session.started" });
  h.page.onBridgeState(LIVE, 3, "run");
  h.page.onBridgeEvent({ kind: "call.ended", by: "page" });
  h.channel().message({ type: "session.closed" });
  h.page.onBridgeState(IDLE, 4, "run");
  expect(h.elements.get("notice")?.hidden).toBe(false);
  const ring = { id: "later-ring", status: "waiting", expiresAt: 400_000 } as const;
  h.page.onBridgeState({ ...IDLE, call: { ...IDLE.call, placement: ring } }, 5, "run");
  expect(h.elements.get("notice")?.hidden).toBe(true);
  expect(h.elements.get("start-hint")?.textContent).toContain("5:00");
  expect(h.elements.get("start")?.hidden).toBe(false);
  expect(h.acquireMicrophone).toHaveBeenCalledTimes(1);
});

it("keeps a forgotten transcript empty when a bridge caption arrives after the media closes", async () => {
  const h = bootPage();
  h.page.onBridgeState(IDLE, 1, "run");
  const starting = h.page.voice.start();
  h.page.onBridgeState(CONNECTING, 2, "run");
  await starting;
  h.channel().message({ type: "session.started" });
  h.page.onBridgeState(LIVE, 3, "run");
  h.clickForget();
  await vi.waitFor(() => { expect(h.page.voice.state).toBe("closing"); });
  h.channel().message({ type: "session.closed" });
  expect(h.page.voice.state).toBe("idle");

  h.page.onBridgeEvent({ kind: "caption", role: "user", text: "previous turn", final: false });
  expect(h.page.transcript.turns()).toHaveLength(0);
});
