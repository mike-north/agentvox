/**
 * A reply a dropped call left unheard, on the assembled bridge: a real {@link AgentVoxServer}
 * listening on loopback, with only OpenAI's network replaced (and S3, for the phone link, by the
 * in-memory store). Claude's reply goes through the real `say` route to the live call, the call
 * then ends one way or another, and the test reads what the next call's voice model is sent once
 * its session has started.
 *
 * The requirement, written by hand: a reply the call ended on before it was spoken is offered on
 * the next call, opening with the drop framing, when the user did not choose the ending: the
 * service or the connection closed it, the page holding it vanished past its grace period, or the
 * phone it was for never received its answer. A call ended because someone asked (a hang-up, even
 * one whose close timed out, or the bridge stopping) keeps nothing; a call already ending on its
 * own keeps the reason it began ending for, whatever is asked after, and so does a reply Claude has since replaced, even
 * with a reply sent while no call was up.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations ("mark a spoken message as delivered only after checking its playback")
 * @see https://developers.openai.com/api/docs/guides/voice-webrtc?api=live (SDP exchange shape)
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConnectClientEvent } from "openai/resources/live/sideband/sideband";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { SURFACE_COMMANDS_PATH } from "../../src/http/commands-api.js";
import { CLOSE_TIMEOUT_MS, type LiveSessionDeps, type SidebandClose, type SidebandEvents, type SidebandLike } from "../../src/openai/live-session.js";
import type { EmitInput, EventKind } from "../../src/observability/events.js";
import { DROPPED_REPLY_PHRASES } from "../../src/openai/prompt.js";
import { AgentVoxServer } from "../../src/server.js";
import { FAST_MAILBOX_TIMINGS, openOnPhone } from "../mailbox/fake-phone.js";
import { fakeStore, type FakeStore } from "../mailbox/fake-store.js";
import { privateHome } from "../support/private-home.js";
import { postJson, startCall, TEST_REPLY_TOKEN } from "./helpers.js";

/** A sideband the test drives: it starts the session, drops it, and closes when asked to. */
class ScriptedSideband implements SidebandLike {
  readonly #onClose: ((close: SidebandClose) => void)[] = [];
  readonly #messages: ((event: unknown) => void)[] = [];
  readonly sent: ConnectClientEvent[] = [];
  isOpen = true;
  /**
   * While true, the socket behaves as a real one whose service never answers `session.close`: a
   * close request is ignored, and releasing the socket closes it only later, when {@link lose} is
   * called, as a real websocket's close event arrives after its close call.
   */
  unanswered = false;

  on<K extends keyof SidebandEvents>(event: K, listener: (...args: SidebandEvents[K]) => void): void {
    // Only the close and event channels matter here; TypeScript cannot narrow K across the generic index.
    const l: unknown = listener;
    if (event === "close") this.#onClose.push(l as (close: SidebandClose) => void);
    if (event === "event") this.#messages.push(l as (event: unknown) => void);
  }

  send(event: ConnectClientEvent): void {
    this.sent.push(event);
    if (event.type === "session.close" && !this.unanswered) this.close();
  }

  close(): void {
    if (this.unanswered) return;
    this.lose({ code: 1000, reason: "", unsent: 0 });
  }

  /** Delivers `session.started`, as the service does once the session takes appends. */
  start(): void {
    for (const listener of this.#messages) listener({ type: "session.started", session: { id: "live_started" } });
  }

  /** The service closes the session without anyone asking: the connection was lost. */
  drop(): void {
    for (const listener of this.#messages) listener({ type: "session.closed", reason: "connection_lost" });
  }

  /** The socket closes, with no `session.closed` before it. */
  lose(close: SidebandClose): void {
    this.isOpen = false;
    for (const l of this.#onClose.splice(0)) l(close);
  }

  /** What the bridge sent to be spoken, in order. */
  commentary(): string[] {
    return this.sent.flatMap((e) => (e.type === "session.commentary.append" ? [e.content] : []));
  }
}

const REPLY = "The parser is fixed, and its tests pass.";
/** The launcher that mints a phone link, as `vox link` does. */
const LAUNCHER = { host: "cli", role: "launcher", id: "link-run-1" } as const;

let server: AgentVoxServer;
let baseUrl: string;
let sidebands: ScriptedSideband[];
let events: EmitInput<EventKind>[];
let fake: FakeStore;
/** Surface sockets a test opened, closed after it. */
let sockets: WebSocket[];
/** Whether the test itself stopped the bridge. */
let stopped: boolean;

beforeEach(async () => {
  sidebands = [];
  events = [];
  sockets = [];
  stopped = false;
  fake = fakeStore();
  let created = 0;
  const deps: LiveSessionDeps = {
    createSession: () => {
      created += 1;
      return Promise.resolve({ session: { id: `live_${String(created)}` }, transport: { type: "webrtc", sdp: "v=0 answer" } });
    },
    connect: () => {
      const sideband = new ScriptedSideband();
      sidebands.push(sideband);
      return sideband;
    },
  };
  const publicDir = mkdtempSync(join(tmpdir(), "agentvox-public-"));
  writeFileSync(join(publicDir, "remote.html"), "<!doctype html><html><head></head><body></body></html>");
  server = new AgentVoxServer({
    mintReplyToken: () => TEST_REPLY_TOKEN,
    config: {
      ...DEFAULT_CONFIG,
      port: 0,
      openBrowser: false,
      openaiApiKey: "test-key-not-real",
      openaiProjectId: "test-project",
      mailbox: { bucket: "fake-bucket-not-real", region: "us-test-1" },
    },
    publicDir,
    home: privateHome(),
    liveSessionDeps: deps,
    mailboxStore: fake.store,
    mailboxTimings: FAST_MAILBOX_TIMINGS,
    emit: (event) => {
      events.push(event);
    },
    presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
  });
  baseUrl = `http://127.0.0.1:${String(await server.listen())}`;
});

afterEach(async () => {
  vi.useRealTimers();
  for (const ws of sockets.splice(0)) ws.close();
  if (!stopped) await server.close();
});

/** Starts a call from page `clientId` and its voice session, returning that call's sideband. */
async function callStarted(clientId = "tab-1"): Promise<ScriptedSideband> {
  const before = sidebands.length;
  await startCall(baseUrl, { clientId });
  const sideband = sidebands[before];
  if (sideband === undefined) throw new Error("the call attached no sideband");
  sideband.start();
  return sideband;
}

/** Claude's reply goes through the real `say` route; resolves with the outcome the route answered. */
async function claudeSays(text: string): Promise<unknown> {
  const res = await postJson(`${baseUrl}/api/tools/say`, { replyToken: TEST_REPLY_TOKEN, text });
  return (res.body as { outcome?: unknown }).outcome;
}

function kinds(kind: EventKind): EmitInput<EventKind>[] {
  return events.filter((e) => e.kind === kind);
}

/** Holds a surface socket open as page `id`, as the companion page does while it holds the call. */
async function pageSocket(id: string): Promise<WebSocket> {
  const ws = new WebSocket(`${baseUrl.replace("http", "ws")}/api/surface`);
  sockets.push(ws);
  const greeted = new Promise<void>((resolve) => {
    ws.addEventListener("message", () => {
      resolve();
    }, { once: true });
  });
  await new Promise<void>((resolve) => {
    ws.addEventListener("open", () => {
      resolve();
    });
  });
  ws.send(JSON.stringify({ type: "hello", protocol: 1, surface: { host: "page", role: "media", id } }));
  await greeted;
  return ws;
}

/**
 * The page holding the call closes its surface socket and the grace period runs out, so the bridge
 * begins ending the call as lost; the voice service never answers that close, so it stays ending.
 */
async function pageVanishes(owner: WebSocket, sideband: ScriptedSideband): Promise<void> {
  sideband.unanswered = true;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  owner.close();
  await vi.waitFor(() => {
    expect(kinds("page.socket.closed").some((e) => e.ids?.surface === "tab-1")).toBe(true);
  });
  vi.advanceTimersByTime(5_000);
  vi.useRealTimers();
  await vi.waitFor(() => {
    expect(kinds("call.ended").map((e) => e.data)).toEqual([{ by: "page-lost" }]);
  });
}

/** The next call starts and is ready; the first thing it is sent to say must be the drop-framed reply. */
async function nextCallOffersTheReply(clientId = "tab-2"): Promise<void> {
  const offered = (await callStarted(clientId)).commentary();
  expect(offered).toHaveLength(1);
  expect(offered[0]?.startsWith(`${DROPPED_REPLY_PHRASES.opening}, Claude answered the user's request`)).toBe(true);
  expect(offered[0]?.endsWith(`Claude's result: ${REPLY}`)).toBe(true);
}

describe("a reply the call ended on before it was spoken", () => {
  it("is offered on the next call when the call dropped, framed as left by the drop", async () => {
    const first = await callStarted();
    expect(await claudeSays(REPLY)).toBe("sent");
    expect(first.commentary()).toEqual([REPLY]);
    first.drop();
    expect(kinds("request.reply-kept")).toHaveLength(1);
    await nextCallOffersTheReply();
  });

  it("is not kept when the call was hung up, so the next call is not sent it (a requested close is no drop)", async () => {
    const first = await callStarted();
    expect(await claudeSays(REPLY)).toBe("sent");
    const hungUp = await postJson(`${baseUrl}${SURFACE_COMMANDS_PATH}`, {
      surface: { host: "page", role: "media", id: "tab-1" },
      command: { type: "command", id: "hang-up-1", name: "call.hangUp", args: {} },
    });
    expect(hungUp.status).toBe(200);
    expect(first.isOpen).toBe(false);
    expect(kinds("request.reply-unheard").map((e) => e.data)).toEqual([{ why: "call-ended", reoffered: false }]);
    expect(kinds("request.reply-kept")).toEqual([]);
    expect((await callStarted()).commentary()).toEqual([]);
  });

  // A reply Claude sent while no call was up never reached the router, so it did not replace the
  // kept one, and the next call offered the older reply.
  it("is not offered after Claude sends a newer reply while no call is up (bug: the older reply was offered)", async () => {
    const first = await callStarted();
    expect(await claudeSays(REPLY)).toBe("sent");
    first.drop();
    expect(await claudeSays("The docs are updated too.")).toBe("no-live-call");
    expect(kinds("request.reply-released").map((e) => e.data)).toEqual([{ why: "newer-reply" }]);
    expect((await callStarted()).commentary()).toEqual([]);
  });

  // A hang-up the service never answered timed out, and the socket's close came after the bridge
  // had stopped waiting: the ending read as a lost connection, shown as a dropped call, and the
  // reply was kept as if the call had dropped.
  it("is not kept, and no drop is shown, when a hang-up's close times out before the socket closes (bug: read as a lost connection)", async () => {
    const first = await callStarted();
    expect(await claudeSays(REPLY)).toBe("sent");
    first.unanswered = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const ending = server.endVoice();
    await vi.advanceTimersByTimeAsync(CLOSE_TIMEOUT_MS);
    expect(await ending).toBe(true);
    vi.useRealTimers();
    first.lose({ code: 1006, reason: "", unsent: 0 });
    expect(kinds("voice.ended").map((e) => (e.data as { reason: string }).reason)).toEqual(["disconnected"]);
    expect(server.stateStore.state.call.dropped).toBeUndefined();
    expect(kinds("request.reply-kept")).toEqual([]);
    expect((await callStarted()).commentary()).toEqual([]);
  });

  // The page holding the call vanished (its tab closed, the laptop slept) and the bridge hung up
  // after the grace period: counted as a hang-up, the reply was lost with the call.
  it("is offered on the next call when the call ended because its page vanished (bug: counted as a hang-up)", async () => {
    const owner = await pageSocket("tab-1");
    await callStarted("tab-1");
    expect(await claudeSays(REPLY)).toBe("sent");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    owner.close();
    await vi.waitFor(() => {
      expect(kinds("page.socket.closed").some((e) => e.ids?.surface === "tab-1")).toBe(true);
    });
    vi.advanceTimersByTime(5_000);
    vi.useRealTimers();
    await vi.waitFor(() => {
      expect(kinds("voice.ended")).toHaveLength(1);
    });
    expect(kinds("call.ended").map((e) => e.data)).toEqual([{ by: "page-lost" }]);
    expect(kinds("request.reply-kept")).toHaveLength(1);
    await nextCallOffersTheReply();
  });

  // The phone's answer could not be stored, so the bridge ended the call the phone never joined:
  // counted as a hang-up, the reply sent to it was lost with it.
  it("is offered on the next call when the call ended because the phone never received its answer (bug: counted as a hang-up)", async () => {
    const mint = await postJson(`${baseUrl}${SURFACE_COMMANDS_PATH}`, { surface: LAUNCHER, command: { type: "command", id: "mint-1", name: "remoteLink.mint", args: {} } });
    const link = (mint.body as { result: { link: string } }).result.link;
    const phone = await openOnPhone(fake, link);
    let failUpload = (): void => undefined;
    const uploadHeld = new Promise<void>((resolve) => {
      failUpload = resolve;
    });
    const realPut = fake.store.putObject.bind(fake.store);
    const put = vi.spyOn(fake.store, "putObject").mockImplementation(async (key, body, contentType) => {
      if (!key.endsWith("/answer")) return realPut(key, body, contentType);
      await uploadHeld;
      throw new Error("bucket unavailable");
    });
    const exchange = phone.exchange("v=0 phone-offer", "phone-client-1").catch(() => undefined);
    try {
      await vi.waitFor(() => {
        expect(put.mock.calls.some(([key]) => key.endsWith("/answer"))).toBe(true);
      });
      expect(server.stateStore.state.call.phase).toBe("connecting");
      sidebands[0]?.start();
      expect(await claudeSays(REPLY)).toBe("sent");
      failUpload();
      await vi.waitFor(() => {
        expect(kinds("voice.ended")).toHaveLength(1);
      });
    } finally {
      failUpload();
      await phone.elapseAnswerWait();
      await exchange;
      put.mockRestore();
    }
    expect(kinds("call.ended").map((e) => e.data)).toEqual([{ by: "phone-link-failed" }]);
    expect(kinds("request.reply-kept")).toHaveLength(1);
    await nextCallOffersTheReply();
  });

  // The bridge began ending the call as lost; a hang-up asked for while it was still ending must
  // not turn it into one the user chose: the first reason the bridge closed the call stands.
  it("keeps the reply when a hang-up arrives while a call ended for a vanished page is still ending", async () => {
    const owner = await pageSocket("tab-1");
    const first = await callStarted("tab-1");
    expect(await claudeSays(REPLY)).toBe("sent");
    await pageVanishes(owner, first);
    expect(server.stateStore.state.call.phase).toBe("ending");
    const hangUp = postJson(`${baseUrl}${SURFACE_COMMANDS_PATH}`, {
      surface: { host: "claude-code", role: "control", id: "band-1" },
      command: { type: "command", id: "hang-up-late", name: "call.hangUp", args: {} },
    });
    await vi.waitFor(() => {
      expect(kinds("call.ended").map((e) => e.data)).toEqual([{ by: "page-lost" }, { by: "terminal" }]);
    });
    first.lose({ code: 1000, reason: "", unsent: 0 });
    await hangUp;
    expect(kinds("voice.ended")).toHaveLength(1);
    expect(kinds("request.reply-kept")).toHaveLength(1);
    await nextCallOffersTheReply();
  });

  it("is not kept, and no drop is shown, when the bridge stops during the call", async () => {
    const first = await callStarted();
    expect(await claudeSays(REPLY)).toBe("sent");
    stopped = true;
    await server.close();
    expect(first.isOpen).toBe(false);
    expect(kinds("voice.ended")).toHaveLength(1);
    expect(server.stateStore.state.call.dropped).toBeUndefined();
    expect(kinds("request.reply-unheard").map((e) => e.data)).toEqual([{ why: "call-ended", reoffered: false }]);
    expect(kinds("request.reply-kept")).toEqual([]);
  });
});
