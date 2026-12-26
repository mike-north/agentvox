/**
 * The companion page applies bridge-confirmed mute state to the microphone when media becomes
 * live, including confirmation that arrived while WebRTC was still connecting. It also asks the
 * bridge for the call state it draws, and writes that state to the visualiser, the standby line
 * and the debug details, including across a dropped socket. The real page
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
  readonly update: (patch: { readonly speaking: "user" | "assistant" | null }) => void;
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
  readonly children: Element[] = [];
  hidden = false;
  open = false;
  disabled = false;
  textContent = "";
  setAttribute(): void { return; }
  removeAttribute(): void { return; }
  toggleAttribute(): void { return; }
  append(): void { return; }
  replaceChildren(...children: Element[]): void { this.children.splice(0, this.children.length, ...children); }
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

/** The page's end of a bridge socket, whose frames the test delivers. */
class Socket {
  readonly readyState = 1;
  readonly sent: { readonly type: string; readonly id?: string; readonly name?: string }[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { readonly data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(readonly url: string) {}
  send(data: string): void { this.sent.push(JSON.parse(data) as Socket["sent"][number]); }
  close(): void { return; }
  frame(frame: unknown): void { this.onmessage?.({ data: JSON.stringify(frame) }); }
}

let bundle: string;
/** The same page with its real bridge connection, for what depends on the order of its callbacks. */
let connectedBundle: string;
beforeAll(async () => {
  [bundle, connectedBundle] = await Promise.all([bundlePage("stubbed"), bundlePage("real")]);
});

async function bundlePage(connection: "stubbed" | "real"): Promise<string> {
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
            contents: `${readFileSync(args.path, "utf8")}\nexport { facts, muteControl, onBridgeEvent, onBridgeState, transcript, update, voice };`,
            loader: "ts",
          }));
          if (connection === "stubbed") builder.onLoad({ filter: /\/web\/bridge-connection\.ts$/ }, () => ({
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
                resume() {} attach() {} cue() {} levels() { return { mic: 0, output: 0 }; }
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
  return output.text;
}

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
function bootPage(source = bundle): {
  /** The page's clock, which the test moves. */
  readonly clock: { now: number };
  /** Every bridge socket the page opened; none with the stubbed connection. */
  readonly sockets: readonly Socket[];
  /** Runs the page's latest timer set for `ms`. */
  readonly fireTimer: (ms: number) => void;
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
  const clock = { now: 100_000 };
  const sockets: Socket[] = [];
  const timers: { readonly fn: () => void; readonly ms: number }[] = [];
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
  runInNewContext(source, {
    WebSocket: class extends Socket {
      constructor(url: string) {
        super(url);
        sockets.push(this);
      }
    },
    module,
    pageOffers: offers,
    crypto,
    performance,
    URL,
    URLSearchParams,
    AbortController,
    Date: class extends Date {
      static override now(): number { return clock.now; }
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
    setTimeout: (fn: () => void, ms: number) => { timers.push({ fn, ms }); return 0; },
    clearTimeout,
    console: { warn: () => undefined },
    fetch: () => Promise.reject(new Error("a page mute test must not open the network")),
  });
  return {
    page: module.exports as Page,
    clock,
    sockets,
    fireTimer: (ms) => {
      const timer = timers.findLast((t) => t.ms === ms);
      if (timer === undefined) throw new Error(`the page set no ${String(ms)} ms timer`);
      timer.fn();
    },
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

const STANDBY = { enabled: true, paused: false, waitingNotes: 0, savings: null } as const;
const PERMISSION = { id: "p-1", toolName: "Bash", description: "ls" } as const;

/** A live laptop call with `call` patched, as a fresh object like each state the bridge sends. */
function liveState(call: Partial<BridgeState["call"]>, patch: Partial<BridgeState> = {}): BridgeState {
  return { ...LIVE, ...patch, call: { ...LIVE.call, standby: STANDBY, ...call } };
}

/** The latest socket the page opened. */
function latestSocket(sockets: readonly Socket[]): Socket {
  const socket = sockets.at(-1);
  if (socket === undefined) throw new Error("the page opened no bridge socket");
  return socket;
}

/** Boots the page on its real connection and brings its call live, with the link open. */
async function bootConnectedCall(): Promise<ReturnType<typeof bootPage>> {
  const h = bootPage(connectedBundle);
  const socket = latestSocket(h.sockets);
  socket.onopen?.();
  socket.frame({ type: "state", run: "run", rev: 1, state: IDLE });
  const starting = h.page.voice.start();
  await vi.waitFor(() => { expect(socket.sent.some((sent) => sent.name === "call.start")).toBe(true); });
  socket.frame({ type: "state", run: "run", rev: 2, state: CONNECTING });
  const start = socket.sent.find((sent) => sent.name === "call.start");
  socket.frame({ type: "ack", commandId: start?.id, rev: 2, result: { sdpAnswer: "v=0 answer" } });
  await starting;
  h.channel().message({ type: "session.started" });
  expect(h.page.voice.state).toBe("live");
  return h;
}

/** The details list's value for `label`. */
function detail(h: ReturnType<typeof bootPage>, label: string): string | undefined {
  const cells = h.elements.get("call-details-list")?.children ?? [];
  return cells[cells.findIndex((cell) => cell.textContent === label) + 1]?.textContent;
}

it("asks the bridge to report a pending move to the phone", () => {
  const h = bootPage(connectedBundle);
  expect(new URL(latestSocket(h.sockets).url).searchParams.get("phoneHandover")).toBe("1");
});

it("writes the call's inference and activity to the visualiser", async () => {
  const h = await bootConnectedCall();
  const socket = latestSocket(h.sockets);
  const viz = h.elements.get("viz");
  socket.frame({ type: "state", run: "run", rev: 3, state: liveState({ standby: { ...STANDBY, paused: true } }) });
  expect(viz?.dataset).toMatchObject({ inference: "standby", activity: "listening" });
  socket.frame({ type: "state", run: "run", rev: 4, state: liveState({ phoneHandover: "pending" }) });
  expect(viz?.dataset).toMatchObject({ inference: "active", activity: "moving" });
  socket.frame({ type: "state", run: "run", rev: 5, state: liveState({ phoneHandover: "pending" }, { permission: PERMISSION }) });
  expect(viz?.dataset).toMatchObject({ inference: "active", activity: "permission" });
});

it("regression: a state that changed while the socket was down gives the details a lower bound, not an exact time", async () => {
  const h = await bootConnectedCall();
  const details = h.elements.get("call-details");
  if (details === undefined) throw new Error("details are missing");
  details.open = true;
  const first = latestSocket(h.sockets);
  first.frame({ type: "state", run: "run", rev: 3, state: liveState({}) });
  h.clock.now += 5_000;
  first.frame({ type: "state", run: "run", rev: 4, state: liveState({ standby: { ...STANDBY, paused: true } }) });
  // This change arrived on an open link, so its time is exact.
  expect(detail(h, "Voice model")).toBe("standby for 0 s");

  first.onclose?.();
  h.clock.now += 30_000;
  h.fireTimer(1_000);
  const second = latestSocket(h.sockets);
  expect(second).not.toBe(first);
  second.onopen?.();
  second.frame({ type: "state", run: "run", rev: 9, state: liveState({}) });
  expect(detail(h, "Voice model")).toBe("active for at least 0 s");
});

it("regression: hides the standby line while the user speaks to resume, unless a note is waiting", async () => {
  const h = await bootConnectedCall();
  const socket = latestSocket(h.sockets);
  const line = h.elements.get("standby-status");
  socket.frame({ type: "state", run: "run", rev: 3, state: liveState({ standby: { ...STANDBY, paused: true } }) });
  h.page.update({ speaking: "user" });
  expect(h.elements.get("status-text")?.textContent).toBe("Hearing you");
  expect(line?.hidden).toBe(true);
  socket.frame({ type: "state", run: "run", rev: 4, state: liveState({ standby: { ...STANDBY, paused: true, waitingNotes: 1 } }) });
  expect(line?.hidden).toBe(false);
  expect(line?.textContent).toBe("Note waiting. Speak to resume.");
});

it("bug: stops claiming standby once the laptop link is lost, since the model may have woken", async () => {
  const h = await bootConnectedCall();
  const socket = latestSocket(h.sockets);
  socket.frame({ type: "state", run: "run", rev: 3, state: liveState({ standby: { ...STANDBY, paused: true, waitingNotes: 1 } }) });
  expect(h.elements.get("standby-status")?.hidden).toBe(false);
  socket.onclose?.();
  expect(h.elements.get("standby-status")?.hidden).toBe(true);
});

it("updates the details in place while their rows hold", async () => {
  const h = await bootConnectedCall();
  const details = h.elements.get("call-details");
  if (details === undefined) throw new Error("details are missing");
  details.open = true;
  const socket = latestSocket(h.sockets);
  socket.frame({ type: "state", run: "run", rev: 3, state: liveState({}) });
  const before = [...(h.elements.get("call-details-list")?.children ?? [])];
  expect(before.length).toBeGreaterThan(0);
  socket.frame({ type: "state", run: "run", rev: 4, state: liveState({}, { permission: PERMISSION }) });
  expect(detail(h, "Permission pending")).toBe("yes");
  const after = h.elements.get("call-details-list")?.children ?? [];
  expect(after.every((cell, i) => cell === before[i])).toBe(true);
});
