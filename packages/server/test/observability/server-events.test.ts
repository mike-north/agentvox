/**
 * The assembled bridge's events carry the correlation ids in scope: a real `AgentVoxServer` with
 * the OpenAI network seams faked and a recording sink. Assertions are on `kind` and ids, never on
 * message text, since reports match on those.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-observability-design.md (§3.1, correlation ids)
 * @see ../../../../docs/superpowers/specs/2026-11-02-observability-design.md (§3.4, the silent hops)
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Tasks 5 and 6)
 * @see https://developers.openai.com/api/docs/guides/live-conversations
 */
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ConnectClientEvent, ConnectServerEvent } from "openai/resources/live/sideband/sideband";
import type { LiveCreateParams } from "openai/resources/live/live";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sendTerminalNote } from "../../e2e/scenarios/standby-note.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import type { EmitInput, EventKind } from "../../src/observability/events.js";
import { DEFAULT_REPLY_HEARD_WINDOW_MS } from "../../src/core/reply-tracker.js";
import { CLOSE_TIMEOUT_MS, type SidebandEvents, type SidebandLike } from "../../src/openai/live-session.js";
import { AgentVoxServer } from "../../src/server.js";
import { socketFetch } from "../../src/socket-http.js";
import { TEST_REPLY_TOKEN } from "../http/helpers.js";
import { privateHome } from "../support/private-home.js";

/** A sideband the test drives: it lets the test emit server events and closes on request. */
class FakeSideband implements SidebandLike {
  /** The fake transport accepts appends immediately unless a test holds it connecting. */
  isOpen = true;
  delayClose = false;
  readonly sent: ConnectClientEvent[] = [];
  readonly #listeners = new Map<keyof SidebandEvents, ((...args: never[]) => void)[]>();

  on<K extends keyof SidebandEvents>(event: K, listener: (...args: SidebandEvents[K]) => void): void {
    const list = this.#listeners.get(event) ?? [];
    list.push(listener as unknown as (...args: never[]) => void);
    this.#listeners.set(event, list);
  }

  send(event: ConnectClientEvent): void {
    this.sent.push(event);
    if (event.type === "session.close" && !this.delayClose) this.close();
  }

  close(): void {
    if (!this.delayClose) this.disconnect();
  }

  disconnect(): void {
    for (const l of this.#listeners.get("close") ?? []) l({ code: 1000, reason: "", unsent: 0 } as never);
  }

  emit(event: ConnectServerEvent): void {
    for (const l of this.#listeners.get("event") ?? []) (l as (e: ConnectServerEvent) => void)(event);
  }
}

const SESSION_ID = "sess-fixture-1";

let dir: string;
let home: string;
let inbox: NetServer;
let socketPath: string;
let server: AgentVoxServer;
let sideband: FakeSideband;
let events: EmitInput<EventKind>[];
let requestedSessions: LiveCreateParams["session"][];

/** Builds the bridge under test; `logTranscript: false` is the `VOX_LOG_TRANSCRIPT=off` policy. */
function makeServer(opts: { logTranscript?: boolean; standbyEnabled?: boolean } = {}): AgentVoxServer {
  return new AgentVoxServer({
    validateSessionSocket: () => Promise.resolve(process.pid),
    mintReplyToken: () => TEST_REPLY_TOKEN,
    config: {
      ...DEFAULT_CONFIG,
      port: 0,
      openBrowser: false,
      openaiApiKey: "sk-test-not-real",
      openaiProjectId: "p",
      ...(opts.logTranscript === undefined ? {} : { logTranscript: opts.logTranscript }),
      standbyEnabled: opts.standbyEnabled ?? false,
    },
    publicDir: dir,
    home,
    run: "r_0a1b2c",
    emit: (event) => {
      events.push(event);
    },
    presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) } },
    liveSessionDeps: {
      createSession: ({ session }) => {
        requestedSessions.push(session);
        return Promise.resolve({ session: { id: "live_1" }, transport: { type: "webrtc", sdp: "v=0 answer" } });
      },
      connect: () => sideband,
    },
  });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "agentvox-events-"));
  home = privateHome();
  socketPath = join(dir, "4242.sock");
  inbox = createServer((socket) => {
    socket.on("error", () => undefined);
    socket.on("data", () => {
      socket.end();
    });
  });
  await new Promise<void>((ready) => inbox.listen(socketPath, ready));
  events = [];
  requestedSessions = [];
  sideband = new FakeSideband();
  server = makeServer();
});

afterEach(async () => {
  await server.close();
  await new Promise<void>((done) => inbox.close(() => { done(); }));
  await rm(dir, { recursive: true, force: true });
});

function bindFixture(): void {
  server.bindSession({ sessionId: SESSION_ID, socketPath, token: null, label: "proj", cwd: "/x/proj", interrupt: { kind: "none" } });
}

/** Starts a voice call on the bound fixture session and hands one spoken request to Claude. */
async function handOverRequest(): Promise<void> {
  bindFixture();
  await server.createVoiceSession({ sdpOffer: "v=0 offer", clientId: "tab-1", userName: null });
  sideband.emit({ type: "session.input_transcript.delta", event_id: "e1", delta: "list the files", start_ms: 100, end_ms: 600 });
  sideband.emit({
    type: "session.delegation.created",
    event_id: "e2",
    offset_ms: 700,
    delegation: { id: "item_1", target: "client", type: "delegation" },
  });
  await until("request.handed-over");
}

/** Listens on a free loopback port and returns the bridge's base URL. */
async function baseUrl(): Promise<string> {
  return `http://127.0.0.1:${String(await server.listen())}`;
}

async function postJson(url: string, body: unknown): Promise<number> {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  await res.arrayBuffer();
  return res.status;
}

async function until(kind: EventKind): Promise<EmitInput<EventKind>> {
  const deadline = Date.now() + 2000;
  for (;;) {
    const found = events.find((e) => e.kind === kind);
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`no ${kind} event; got ${events.map((e) => e.kind).join(", ")}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("the bridge's events carry the ids in scope", () => {
  it("publishes its state under the run id it was given", () => {
    expect(server.stateStore.run).toBe("r_0a1b2c");
  });

  it("emits session.bound with the bound session's id", () => {
    bindFixture();
    expect(events.filter((e) => e.kind === "session.bound")).toEqual([
      expect.objectContaining({ level: "info", src: "bridge", ids: { session: SESSION_ID } }),
    ]);
  });

  it("emits voice.started with the call's id", async () => {
    bindFixture();
    await server.createVoiceSession({ sdpOffer: "v=0 offer", clientId: "tab-1", userName: null });
    expect(events.find((e) => e.kind === "voice.started")?.ids).toMatchObject({ call: "live_1", session: SESSION_ID, surface: "tab-1" });
    expect(events.find((e) => e.kind === "call.summary-coverage")?.ids).toMatchObject({ call: "live_1", session: SESSION_ID });
  });

  it("emits request.handed-over with the request and call ids for a delegation with no plugin attached", async () => {
    bindFixture();
    await server.createVoiceSession({ sdpOffer: "v=0 offer", clientId: "tab-1", userName: null });
    sideband.emit({ type: "session.input_transcript.delta", event_id: "e1", delta: "list the files", start_ms: 100, end_ms: 600 });
    sideband.emit({
      type: "session.delegation.created",
      event_id: "e2",
      offset_ms: 700,
      delegation: { id: "item_1", target: "client", type: "delegation" },
    });
    expect((await until("request.handed-over")).ids).toMatchObject({ request: "item_1", call: "live_1", session: SESSION_ID });
  });
});

describe("the hops that were silent", () => {
  it("records where the transcript stood when the delegation arrived, against the request and call", async () => {
    await handOverRequest();
    const timing = await until("request.delegation-timing");
    expect(timing.ids).toMatchObject({ request: "item_1", call: "live_1", session: SESSION_ID });
    expect(timing.data).toEqual({ offsetMs: 700, latestEndMinusOffsetMs: -100 });
  });


  it("reports how long the inbox connect took on inbox.post.done", async () => {
    await handOverRequest();
    const done = await until("inbox.post.done");
    expect(done.ids).toMatchObject({ request: "item_1", session: SESSION_ID });
    expect(done.data).toMatchObject({ connectMs: expect.any(Number) as unknown, totalMs: expect.any(Number) as unknown });
  });

  it("records a say from the bound session against the request its turn took up, with the text's length", async () => {
    await handOverRequest();
    const url = await baseUrl();
    // A say belongs to the turn that took the request up (architecture plan, Task 27).
    expect(await postJson(`${url}/hooks/user-prompt-submit`, { session_id: SESSION_ID, prompt: "[agentvox · request item_1] list the files" })).toBe(200);
    expect(await postJson(`${url}/api/tools/say`, { replyToken: TEST_REPLY_TOKEN, text: "Found three files.", sessionId: SESSION_ID })).toBe(200);
    const received = events.filter((e) => e.kind === "tool.say.received");
    expect(received).toEqual([
      expect.objectContaining({ level: "info", src: "tool", ids: expect.objectContaining({ request: "item_1", session: SESSION_ID }) as unknown, data: { chars: 18, outcome: "sent" } }) as unknown,
    ]);
  });

  // Regression: the reply verdicts given as a call ends were logged after the bridge had let go of
  // the call, so they carried no call id and could not be counted per call from the log.
  it("records a reply unheard because the call ended against that call, so verdicts can be counted per call", async () => {
    await handOverRequest();
    const url = await baseUrl();
    expect(await postJson(`${url}/hooks/user-prompt-submit`, { session_id: SESSION_ID, prompt: "[agentvox · request item_1] list the files" })).toBe(200);
    expect(await postJson(`${url}/api/tools/say`, { replyToken: TEST_REPLY_TOKEN, text: "Found three files.", sessionId: SESSION_ID })).toBe(200);
    sideband.close();
    const unheard = await until("request.reply-unheard");
    expect(unheard.ids).toMatchObject({ call: "live_1", request: "item_1", session: SESSION_ID });
    expect(unheard.data).toEqual({ why: "call-ended", reoffered: false });
    expect(await until("request.notice-issued")).toMatchObject({ ids: { call: "live_1", request: "item_1", session: SESSION_ID }, data: { reason: "kept-for-next-call" } });
  });

  it("records a say heard before the request was taken up against no request: it is an earlier turn's", async () => {
    await handOverRequest();
    const url = await baseUrl();
    // The Q2 answer (queue): a request still waiting behind a turn is never a say's target.
    expect(await postJson(`${url}/api/tools/say`, { replyToken: TEST_REPLY_TOKEN, text: "Earlier work done.", sessionId: SESSION_ID })).toBe(200);
    const received = events.filter((e) => e.kind === "tool.say.received");
    expect(received).toHaveLength(1);
    expect(received[0]?.ids).not.toHaveProperty("request");
  });

  it("records hooks from a session the bridge is not bound to, by that session's id", async () => {
    bindFixture();
    const url = await baseUrl();
    expect(await postJson(`${url}/hooks/stop`, { session_id: "sess-elsewhere-9", hook_event_name: "Stop" })).toBe(200);
    expect(await until("hooks.received")).toMatchObject({ src: "hooks", ids: { session: "sess-elsewhere-9" }, data: { hook: "stop", bound: false } });
  });

  it("records a hook from the bound session as bound", async () => {
    bindFixture();
    const url = await baseUrl();
    await postJson(`${url}/hooks/stop`, { session_id: SESSION_ID, hook_event_name: "Stop", last_assistant_message: "" });
    expect(await until("hooks.received")).toMatchObject({ ids: { session: SESSION_ID }, data: { hook: "stop", bound: true } });
  });

  it("joins a voice model error to the command it answered", async () => {
    await handOverRequest();
    sideband.emit({
      type: "error",
      event_id: "e9",
      client_event_id: "vc_1",
      error: { type: "invalid_request_error", code: "delegation_not_found", message: "no such delegation" },
    });
    expect((await until("voice.error")).data).toMatchObject({ code: "delegation_not_found", clientEventId: "vc_1" });
  });

  it("settles a standby say when the sideband reports its rejection with a nested client event ID", async () => {
    await server.close();
    server = makeServer({ standbyEnabled: true });
    bindFixture();
    const url = await baseUrl();
    await server.createVoiceSession({ sdpOffer: "v=0 offer", clientId: "tab-1", userName: null, standbyCues: true });
    sideband.emit({ type: "session.paused", event_id: "pause" });
    expect(await postJson(`${url}/api/tools/say`, { replyToken: TEST_REPLY_TOKEN, text: "Standby reply.", sessionId: SESSION_ID })).toBe(200);
    sideband.emit({
      type: "error",
      event_id: "reject",
      error: { client_event_id: "vc_1", type: "invalid_request_error", code: "delegation_not_found", message: "no such delegation" },
    });
    expect(await until("request.reply-unheard")).toMatchObject({
      ids: { call: "live_1", session: SESSION_ID },
      data: { why: "append-rejected", rejectionCode: "delegation_not_found", reoffered: false },
    });
    expect((await until("voice.error")).data).toMatchObject({ clientEventId: "vc_1" });
    expect(server.stateStore.state.call.standby).toMatchObject({ paused: true, waitingNotes: 0, undeliveredNotes: 1 });
    const fetchPrivate = socketFetch(Number(new URL(url).port), home);
    const response = await fetchPrivate(`${url}/api/surface/snapshot?host=claude-code&role=control&surfaceId=notice-band`, {
      headers: { "x-agentvox-session-id": SESSION_ID },
    });
    expect(await response.json()).toMatchObject({ notices: [
      { outcome: "sent", sessionId: SESSION_ID, text: "Standby reply." },
      { outcome: "append-rejected", sessionId: SESSION_ID, text: "Standby reply." },
    ] });
    sideband.disconnect();
    sideband = new FakeSideband();
    await server.createVoiceSession({ sdpOffer: "v=0 offer", clientId: "tab-1", userName: null });
    sideband.emit({ type: "session.started", event_id: "restart", session: { id: "live_1" } } as ConnectServerEvent);
    expect(sideband.sent.some((event) => event.type === "session.commentary.append" && event.content.includes("Standby reply."))).toBe(true);
  });

  it("bug #247: tells the Claude session once when both offers of a reply are rejected outside standby", async () => {
    bindFixture();
    const url = await baseUrl();
    await server.createVoiceSession({ sdpOffer: "v=0 offer", clientId: "tab-1", userName: null });
    const text = "The build is ready.";
    expect(await postJson(`${url}/api/tools/say`, { replyToken: TEST_REPLY_TOKEN, text, sessionId: SESSION_ID })).toBe(200);
    const offers = () => sideband.sent.filter((event) => event.type === "session.commentary.append" && event.content === text);
    const rejectLatest = () => {
      sideband.emit({
        type: "error",
        event_id: "reject",
        error: { client_event_id: offers().at(-1)?.event_id ?? "", type: "invalid_request_error", code: "invalid_event", message: "refused" },
      });
    };
    expect(offers()).toHaveLength(1);
    rejectLatest();
    expect(offers()).toHaveLength(2);
    rejectLatest();
    rejectLatest();
    expect(offers()).toHaveLength(2);
    expect(await until("request.reply-unheard")).toMatchObject({ data: { why: "append-rejected", rejectionCode: "invalid_event", reoffered: true } });
    const fetchPrivate = socketFetch(Number(new URL(url).port), home);
    const response = await fetchPrivate(`${url}/api/surface/snapshot?host=claude-code&role=control&surfaceId=notice-band`, {
      headers: { "x-agentvox-session-id": SESSION_ID },
    });
    expect((await response.json() as { notices: unknown }).notices).toEqual([
      { outcome: "sent", sessionId: SESSION_ID, text },
      { outcome: "append-rejected", sessionId: SESSION_ID, text },
    ]);
  });

  it("records the reason the voice model's session closed", async () => {
    bindFixture();
    await server.createVoiceSession({ sdpOffer: "v=0 offer", clientId: "tab-1", userName: null });
    sideband.emit({ type: "session.closed", event_id: "e7", reason: "expired", session: { id: "live_1" }, usage: {} } as unknown as ConnectServerEvent);
    expect(await until("voice.closed")).toMatchObject({ src: "voice", ids: { call: "live_1" }, data: { reason: "expired" } });
  });

  it("records GPT-Live's standby transitions against their call", async () => {
    await server.createVoiceSession({ sdpOffer: "v=0 offer", clientId: "tab-1", userName: null });
    sideband.emit({ type: "session.paused", event_id: "p1" });
    sideband.emit({ type: "session.resumed", event_id: "r1", client_event_id: "c1" });
    expect(events.filter((event) => event.kind === "voice.paused" || event.kind === "voice.resumed")).toMatchObject([
      { kind: "voice.paused", src: "voice", ids: { call: "live_1" }, data: { eventId: "p1", clientEventId: null } },
      { kind: "voice.resumed", src: "voice", ids: { call: "live_1" }, data: { eventId: "r1", clientEventId: "c1" } },
    ]);
  });

  it("keeps standby off by default", async () => {
    await server.createVoiceSession({ sdpOffer: "v=0 offer", clientId: "tab-1", userName: null });
    expect(requestedSessions).toHaveLength(1);
    expect(requestedSessions[0]).not.toHaveProperty("idle_timeout_s");
    expect(requestedSessions[0]).not.toHaveProperty("wake_policy");
  });

  it.each([false, true])("counts an open pause only with a confirmed provider close (%s)", async (confirmed) => {
    const clock = vi.spyOn(performance, "now");
    try {
      clock.mockReturnValue(0);
      await server.close();
      server = makeServer({ standbyEnabled: true });
      await server.createVoiceSession({ sdpOffer: "v=0 offer", clientId: "tab-1", userName: null, standbyCues: true });
      sideband.emit({ type: "session.paused", event_id: "pause-1" });
      clock.mockReturnValue(10_000);
      sideband.emit({ type: "session.resumed", event_id: "resume" });
      sideband.emit({ type: "session.paused", event_id: "pause-2" });
      clock.mockReturnValue(30_000);
      if (confirmed) sideband.emit({ type: "session.closed", event_id: "end", reason: "expired", session: { id: "live_1" }, usage: {} } as ConnectServerEvent);
      else sideband.disconnect();
      expect((await until("call.standby-savings")).data).toMatchObject({ mode: "measured", milliseconds: confirmed ? 30_000 : 10_000 });
    } finally {
      clock.mockRestore();
    }
  });

  it("opts in with 60 seconds and keeps a waiting reply visible until transcript evidence", async () => {
    await server.close();
    server = makeServer({ standbyEnabled: true });
    bindFixture();
    const port = await server.listen();
    await server.createVoiceSession({ sdpOffer: "v=0 offer", clientId: "tab-1", userName: null, standbyCues: true });
    expect(requestedSessions[0]).toMatchObject({ wake_policy: { type: "speech" }, idle_timeout_s: 60 });
    sideband.emit({ type: "session.paused", event_id: "pause" });
    const note = "The work is ready.";
    const terminal = { checkout: resolve(import.meta.dirname, "../../../.."), cwd: dir, home, port, sessionId: SESSION_ID };
    await expect(sendTerminalNote({ ...terminal, sessionId: "other-session" }, note)).rejects.toThrow("did not receive its call's reply token");
    expect(server.stateStore.state.call.standby).toMatchObject({ paused: true, waitingNotes: 0 });
    await sendTerminalNote(terminal, note);
    expect((await until("tool.say.received")).data).toMatchObject({ outcome: "sent" });
    expect(sideband.sent).toContainEqual(expect.objectContaining({ type: "session.commentary.append", content: note }));
    expect(server.stateStore.state.call.standby).toMatchObject({ paused: true, waitingNotes: 1 });
    sideband.emit({ type: "session.resumed", event_id: "resume" });
    sideband.emit({ type: "session.commentary.appended", event_id: "ack-note", client_event_id: "vc_1", start_ms: 1000, end_ms: 1000 });
    expect(server.stateStore.state.call.standby).toMatchObject({ paused: false, waitingNotes: 1 });
    sideband.emit({ type: "session.output_transcript.delta", event_id: "other", delta: "Hello again. ", start_ms: 1000, end_ms: 1800 });
    expect(server.stateStore.state.call.standby).toMatchObject({ paused: false, waitingNotes: 1 });
    sideband.emit({ type: "session.output_transcript.delta", event_id: "note", delta: note + " ", start_ms: 2100, end_ms: 3000 });
    expect(server.stateStore.state.call.standby).toMatchObject({ paused: false, waitingNotes: 1 });
    await until("request.reply-voiced");
    expect(server.stateStore.state.call.standby).toMatchObject({ paused: false, waitingNotes: 0 });
    expect(server.stateStore.state.call.standby).not.toHaveProperty("undeliveredNotes");
  });

  it("reports a waiting reply whose two offers both go unvoiced", async () => {
    await server.close();
    server = makeServer({ standbyEnabled: true });
    bindFixture();
    const url = await baseUrl();
    await server.createVoiceSession({ sdpOffer: "v=0 offer", clientId: "tab-1", userName: null, standbyCues: true });
    sideband.emit({ type: "session.paused", event_id: "pause" });
    const text = "The latest build is ready.";
    expect(await postJson(`${url}/api/tools/say`, { replyToken: TEST_REPLY_TOKEN, text, sessionId: SESSION_ID })).toBe(200);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      sideband.emit({ type: "session.resumed", event_id: "resume" });
      await vi.advanceTimersByTimeAsync(DEFAULT_REPLY_HEARD_WINDOW_MS);
      expect(events.filter((e) => e.kind === "request.reply-reoffered")).toHaveLength(1);
      expect(server.stateStore.state.call.standby).toMatchObject({ paused: false, waitingNotes: 1 });
      await vi.advanceTimersByTimeAsync(DEFAULT_REPLY_HEARD_WINDOW_MS);
      expect(server.stateStore.state.call.standby).toMatchObject({ paused: false, waitingNotes: 0, undeliveredNotes: 1 });
    } finally {
      vi.useRealTimers();
    }
    const fetchPrivate = socketFetch(Number(new URL(url).port), home);
    const response = await fetchPrivate(`${url}/api/surface/snapshot?host=claude-code&role=control&surfaceId=notice-band`, {
      headers: { "x-agentvox-session-id": SESSION_ID },
    });
    expect(await response.json()).toMatchObject({ notices: [
      { outcome: "sent", sessionId: SESSION_ID, text },
      { outcome: "not-heard", sessionId: SESSION_ID, text },
    ] });
  });

  it("excludes quiet time from a replacement call that starts with a request still pending", async () => {
    await handOverRequest();
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      sideband = new FakeSideband();
      await server.createVoiceSession({ sdpOffer: "v=0 replacement", clientId: "tab-1", userName: null, standbyCues: true });
      expect(server.stateStore.state.agent.requests).toHaveLength(1);
      clock.mockReturnValue(90_000);
      sideband.disconnect();
      expect(server.stateStore.state.call.standby?.savings?.milliseconds).toBe(0);
    } finally {
      clock.mockRestore();
    }
  });

  it("does not carry a standby reply into a replacement when the old socket closes late", async () => {
    await server.close();
    server = makeServer({ standbyEnabled: true });
    bindFixture();
    const url = await baseUrl();
    const call = { sdpOffer: "v=0 offer", clientId: "tab-1", userName: null, standbyCues: true };
    await server.createVoiceSession(call);
    const old = sideband;
    old.emit({ type: "session.paused", event_id: "pause" });
    expect(await postJson(`${url}/api/tools/say`, { replyToken: TEST_REPLY_TOKEN, text: "Original reply.", sessionId: SESSION_ID })).toBe(200);
    await until("voice.append-while-paused");
    old.delayClose = true;
    sideband = new FakeSideband();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const replacing = server.createVoiceSession(call);
      await vi.waitFor(() => {
        expect(old.sent.some((event) => event.type === "session.close")).toBe(true);
      });
      await vi.advanceTimersByTimeAsync(CLOSE_TIMEOUT_MS);
      await replacing;
      old.emit({ type: "session.closed", event_id: "late-close", reason: "close_requested", session: { id: "live_1" }, usage: {} } as unknown as ConnectServerEvent);
      old.disconnect();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(events.filter((event) => event.kind === "voice.ended")).toHaveLength(1);
      expect(events.filter((event) => event.kind === "voice.closed")).toMatchObject([
        { data: { reason: "close_requested" } },
      ]);
      expect(events.filter((event) => event.kind === "request.reply-unheard").map((event) => event.data)).toEqual([
        { why: "call-ended", reoffered: false },
      ]);
      expect(sideband.sent.filter((event) => event.type === "session.commentary.append")).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a malformed transition from changing production reply timing", async () => {
    await server.close();
    server = makeServer({ standbyEnabled: true });
    bindFixture();
    const url = await baseUrl();
    await server.createVoiceSession({ sdpOffer: "v=0 offer", clientId: "tab-1", userName: null, standbyCues: true });
    sideband.emit({ type: "session.paused", event_id: "" });
    expect(await postJson(`${url}/api/tools/say`, { replyToken: TEST_REPLY_TOKEN, text: "Active reply.", sessionId: SESSION_ID })).toBe(200);
    expect(events.filter((event) => event.kind === "voice.append-while-paused")).toEqual([]);
    sideband.emit({ type: "session.paused", event_id: "valid" });
    expect(events.filter((event) => event.kind === "voice.append-crossed-pause")).toMatchObject([
      { data: { purpose: "say", clientEventId: "vc_1" } },
    ]);
  });

  it("records what the voice model said, in full by default", async () => {
    bindFixture();
    await server.createVoiceSession({ sdpOffer: "v=0 offer", clientId: "tab-1", userName: null });
    sideband.emit({ type: "session.output_transcript.delta", event_id: "o1", delta: "Sure, Claude's on it. ", start_ms: 0, end_ms: 900 });
    expect(await until("voice.said")).toMatchObject({ ids: { call: "live_1" }, data: { text: "Sure, Claude's on it." } });
  });

  it("keeps only the length of what the voice model said when the transcript is off", async () => {
    await server.close();
    server = makeServer({ logTranscript: false });
    bindFixture();
    await server.createVoiceSession({ sdpOffer: "v=0 offer", clientId: "tab-1", userName: null });
    sideband.emit({ type: "session.output_transcript.delta", event_id: "o1", delta: "Sure, Claude's on it. ", start_ms: 0, end_ms: 900 });
    const said = await until("voice.said");
    expect(said.data).toEqual({ chars: 21 });
    expect(said.msg).not.toContain("Claude's on it");
  });

  it("keeps the user's words out of the handover's message when the transcript is off", async () => {
    await server.close();
    server = makeServer({ logTranscript: false });
    await handOverRequest();
    const text = JSON.stringify(events);
    expect(text).not.toContain("list the files");
  });
});
