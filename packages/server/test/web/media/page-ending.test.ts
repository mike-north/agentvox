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
import type { BridgeState, SurfaceEventBody } from "@agtvox/contracts";
import type { CallFacts, CallView } from "../../../src/web/call-view.js";
import type { VoiceClient } from "../../../src/web/voice-client.js";

/** Read-only test exports appended to the real page entry by the bundler. */
interface Page {
  readonly facts: CallFacts;
  readonly view: CallView;
  readonly voice: VoiceClient;
  readonly onBridgeState: (state: BridgeState, rev: number, run: string) => void;
  readonly onBridgeEvent: (event: SurfaceEventBody) => void;
}

/** Only the DOM behavior used by the page is represented; close is deliberately not simulated. */
class Element {
  readonly dataset: Record<string, string> = {};
  readonly style = { setProperty: () => undefined };
  readonly children: Element[] = [];
  readonly classList = { add: () => undefined, remove: () => undefined, toggle: () => undefined, contains: () => false };
  hidden = false;
  textContent = "";
  addEventListener(): void { return; }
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
              send(name) { return Promise.resolve({ ok: true, rev: 1, result: name === "call.start" ? { sdpAnswer: "v=0 answer" } : undefined }); }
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
function bootPage(): {
  page: Page; latestChannel: () => Channel; elements: Map<string, Element>; close: ReturnType<typeof vi.fn>;
} {
  const elements = new Map<string, Element>();
  const close = vi.fn();
  const channels: Channel[] = [];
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
    setRemoteDescription(): Promise<void> { return Promise.resolve(); }
    close(): void { return; }
  }
  /** Permission-granted browser media includes event semantics as well as stoppable tracks. */
  function microphone(): EventTarget & { getTracks(): EventTarget[]; getAudioTracks(): EventTarget[] } {
    const track = Object.assign(new EventTarget(), {
      stop: () => undefined, enabled: true, label: "Synthetic page microphone", readyState: "live",
      getSettings: () => ({ deviceId: "synthetic-page-microphone" }),
    });
    return Object.assign(new EventTarget(), { getTracks: () => [track], getAudioTracks: () => [track] });
  }
  const module: { exports: unknown } = { exports: {} };
  runInNewContext(bundle, {
    module, crypto, URL, URLSearchParams, AbortController, DOMException,
    HTMLElement: Element, HTMLButtonElement: Element, HTMLAudioElement: Element,
    SVGSVGElement: Element, SVGPathElement: Element, RTCPeerConnection: Peer,
    document: {
      body: new Element(), documentElement: new Element(), title: "",
      querySelector: () => null, createElement: () => new Element(), addEventListener: () => undefined,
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
    location: { hash: "", search: "", pathname: "/", protocol: "http:", host: "127.0.0.1:54321" },
    localStorage: { getItem: () => null, setItem: () => undefined },
    navigator: { mediaDevices: { getUserMedia: () => Promise.resolve(microphone()) } },
    requestAnimationFrame: () => 0, setTimeout: () => 0, clearTimeout: () => undefined,
    console: { warn: () => undefined },
    fetch: () => Promise.reject(new Error("a page lifecycle test must not open the network")),
  });
  const page = module.exports as Page;
  return {
    page, elements, close,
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
  await h.page.voice.start();
  const channel = h.latestChannel();
  channel.message({ type: "session.started" });
  h.page.onBridgeState(LIVE, 2, "run");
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
  expect(h.page.view.screen).toMatchObject({ kind: "ended", title: "Your call dropped" });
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

it("keeps a genuine laptop drop visible when no intentional ending supersedes it", async () => {
  const h = await openCall();
  h.channel.dispatchEvent(new Event("close"));
  h.page.onBridgeState({ ...IDLE, call: { ...IDLE.call, dropped: "connection-lost" } }, 4, "run");
  expect(h.page.view.screen).toEqual({
    kind: "ended", title: "Your call dropped", detail: "The connection was lost. Press Call to start again.",
  });
  expect(h.elements.get("notice-title")?.textContent).toBe("Your call dropped");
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
  expect(h.elements.get("notice-title")?.textContent).toBe("Your call dropped");
  expect(h.page.view.screen).toMatchObject({ detail: "The voice session expired. Press Call to start again." });
});

it("does not let a stale idle snapshot settle a loss before a current same-run snapshot arrives", async () => {
  const h = await openCall();
  h.channel.dispatchEvent(new Event("close"));
  h.page.onBridgeState(IDLE, 1, "run");
  expect(h.elements.get("notice-title")?.textContent).toBe("Your call dropped");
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
  expect(h.elements.get("notice-title")?.textContent).toBe("Your call dropped");
  h.page.onBridgeState(IDLE, 8, "run");
  expect(h.elements.get("notice-title")?.textContent).toBe("Your call dropped");
});

it("keeps a fresh page and pre-start idle state from canceling a new explicit attempt", async () => {
  const h = bootPage();
  h.page.onBridgeState(IDLE, 1, "run");
  expect(h.page.view.screen).toMatchObject({ kind: "start", label: "Start call" });
  await h.page.voice.start();
  h.page.onBridgeState(IDLE, 2, "run");
  expect(h.page.voice.state).toBe("connecting");
  h.latestChannel().message({ type: "session.started" });
  h.page.onBridgeState(LIVE, 3, "run");
  expect(h.page.voice.state).toBe("live");
});

it("keeps an explicit replacement isolated from old snapshots and released media events", async () => {
  const h = await openCall();
  h.channel.dispatchEvent(new Event("close"));
  h.page.onBridgeState(IDLE, 1, "new-run");
  await h.page.voice.start();
  h.page.onBridgeState(IDLE, 2, "new-run");
  expect(h.page.voice.state).toBe("connecting");
  h.latestChannel().message({ type: "session.started" });
  h.page.onBridgeState(LIVE, 3, "new-run");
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
  await h.page.voice.start();
  h.page.onBridgeState({ ...LIVE, call: { ...LIVE.call, media: "phone" } }, 2, "run");
  h.page.onBridgeState(IDLE, 3, "run");
  expect(h.page.voice.state).toBe("connecting");
});

it("does not let a different bridge run erase a genuine ended-call warning", async () => {
  const h = await openCall();
  h.channel.dispatchEvent(new Event("close"));
  h.page.onBridgeState({ ...IDLE, call: { ...IDLE.call, dropped: "expired" } }, 4, "run");
  h.page.onBridgeState(IDLE, 1, "new-run");
  expect(h.elements.get("notice-title")?.textContent).toBe("Your call dropped");
  expect(h.page.view.screen).toMatchObject({ detail: "The voice session expired. Press Call to start again." });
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
