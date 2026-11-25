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
import { beforeAll, expect, it } from "vitest";
import type { BridgeState } from "@agtvox/contracts";

/** The page state inspected by this integration test. */
interface Page {
  readonly facts: { readonly muted: boolean };
  readonly muteControl: { readonly view: () => { readonly muted: boolean; readonly syncing: boolean } } | null;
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
            contents: `${readFileSync(args.path, "utf8")}\nexport { facts, muteControl, onBridgeState, voice };`,
            loader: "ts",
          }));
          builder.onLoad({ filter: /\/web\/bridge-connection\.ts$/ }, () => ({
            contents: `/** The page's socket edge answers SDP locally and opens no connection. */
              export class BridgeConnection {
                start() {} stop() {}
                send(name) {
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

const MUTED_CONNECTING: BridgeState = {
  ...IDLE,
  call: { phase: "connecting", media: "laptop", placement: null },
  muted: true,
};

/** Starts an isolated page with one observable synthetic microphone track. */
function bootPage(): { readonly channel: () => Channel; readonly page: Page; readonly track: { enabled: boolean } } {
  const elements = new Map<string, Element>();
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
    crypto,
    URL,
    URLSearchParams,
    AbortController,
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
    HTMLAudioElement: Element,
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
      close: () => undefined,
      addEventListener: () => undefined,
      matchMedia: () => ({ matches: true, addEventListener: () => undefined }),
    },
    location: { hash: "", search: "", pathname: "/", protocol: "http:", host: "127.0.0.1:54321" },
    localStorage: { getItem: () => null, setItem: () => undefined },
    navigator: { mediaDevices: { getUserMedia: () => Promise.resolve(microphone) } },
    requestAnimationFrame: () => 0,
    setTimeout: () => 0,
    clearTimeout,
    console: { warn: () => undefined },
    fetch: () => Promise.reject(new Error("a page mute test must not open the network")),
  });
  return {
    page: module.exports as Page,
    track,
    channel: () => {
      const channel = channels.at(-1);
      if (channel === undefined) throw new Error("media channel was not created");
      return channel;
    },
  };
}

it("regression: a terminal mute confirmed during setup disables the microphone when media becomes live", async () => {
  const h = bootPage();
  h.page.onBridgeState(IDLE, 1, "run");
  await h.page.voice.start();
  h.page.onBridgeState(MUTED_CONNECTING, 2, "run");

  h.channel().message({ type: "session.started" });

  expect(h.page.voice.state).toBe("live");
  expect(h.track.enabled).toBe(false);
  expect(h.page.muteControl?.view()).toEqual({ muted: true, syncing: false });
  expect(h.page.facts.muted).toBe(true);
});
