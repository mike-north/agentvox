/**
 * The bridge's event log is the only durable record of a call, so the assembled server must emit
 * an event for every hop that is otherwise silent: the inbox socket taking the envelope, the first
 * hook from the bound session, and the voice session's creation, each with the correlation ids in
 * scope. Real routes on loopback, a real Unix socket standing in for the Claude Code inbox, and a
 * scripted sideband in place of OpenAI.
 *
 * @see ../../../docs/superpowers/specs/2026-11-02-observability-design.md (§3.4, the silent hops)
 * @see https://code.claude.com/docs/en/cross-session-messaging
 */
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConnectClientEvent, ConnectServerEvent } from "openai/resources/live/sideband/sideband";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.js";
import type { SidebandEvents, SidebandLike } from "../src/openai/live-session.js";
import type { EmitInput, EventKind } from "../src/observability/events.js";
import { AgentVoxServer } from "../src/server.js";
import { postJson, postSocketJson, requireSocket, startCall, TEST_REPLY_TOKEN } from "./http/helpers.js";
import { privateHome } from "./support/private-home.js";

/**
 * A sideband the test drives: it records what the bridge sends, lets the test emit events, and
 * drops as soon as the session asks to close, the way the real socket ends after `session.close`.
 */
class ScriptedSideband implements SidebandLike {
  /** The fake transport accepts appends immediately unless a test holds it connecting. */
  isOpen = true;
  readonly sent: ConnectClientEvent[] = [];
  readonly #listeners = new Map<keyof SidebandEvents, ((...args: never[]) => void)[]>();

  on<K extends keyof SidebandEvents>(event: K, listener: (...args: SidebandEvents[K]) => void): void {
    const list = this.#listeners.get(event) ?? [];
    list.push(listener as unknown as (...args: never[]) => void);
    this.#listeners.set(event, list);
  }

  send(event: ConnectClientEvent): void {
    this.sent.push(event);
    if (event.type === "session.close") this.close();
  }

  close(): void {
    for (const l of this.#listeners.get("close") ?? []) (l)();
  }

  emit(event: ConnectServerEvent): void {
    for (const l of this.#listeners.get("event") ?? []) (l as (e: ConnectServerEvent) => void)(event);
  }
}

const BOUND_SESSION = "sess-bound-1";

let dir: string;
let inbox: NetServer;
let socketPath: string;
let server: AgentVoxServer;
let baseUrl: string;
let sideband: ScriptedSideband;
let events: EmitInput<EventKind>[];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "agentvox-log-"));
  socketPath = join(dir, "4242.sock");
  inbox = createServer((socket) => {
    socket.on("error", () => undefined);
    socket.on("data", () => {
      socket.end();
    });
  });
  await new Promise<void>((ready) => inbox.listen(socketPath, ready));

  events = [];
  sideband = new ScriptedSideband();
  server = new AgentVoxServer({
    validateSessionSocket: () => Promise.resolve(process.pid),
    mintReplyToken: () => TEST_REPLY_TOKEN,
    config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "test-key-not-real", openaiProjectId: "p" },
    publicDir: dir,
    home: privateHome(),
    emit: (event) => {
      events.push(event);
    },
    // The stand-in socket's name carries no live pid; report the session present so its
    // presence watch adds no events of its own.
    presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) } },
    liveSessionDeps: {
      createSession: () =>
        Promise.resolve({ session: { id: "live_1" }, transport: { type: "webrtc", sdp: "v=0 answer" } }),
      connect: () => sideband,
    },
  });
  server.bindSession({ sessionId: BOUND_SESSION, socketPath, token: null, label: "proj", cwd: "/x/proj", interrupt: { kind: "none" } });
  baseUrl = `http://127.0.0.1:${String(await server.listen())}`;
});

afterEach(async () => {
  await server.close();
  await new Promise<void>((done) => inbox.close(() => { done(); }));
  await rm(dir, { recursive: true, force: true });
});

/** The events of `kind` recorded so far. */
const ofKind = (kind: EventKind): EmitInput<EventKind>[] => events.filter((e) => e.kind === kind);

/** Waits (up to 2 s) for an event of `kind`, and returns the first. */
async function untilEmitted(kind: EventKind): Promise<EmitInput<EventKind>> {
  const deadline = Date.now() + 2000;
  for (;;) {
    const found = events.find((e) => e.kind === kind);
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`no ${kind} event; got:\n${events.map((e) => e.kind).join("\n")}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("the bridge logs the hops that were silent", () => {
  it("records the voice session's creation with the page that asked and whether it named a user", async () => {
    await startCall(baseUrl, { clientId: "tab-1", user: "Ada" });
    const [started] = ofKind("voice.started");
    expect(started).toMatchObject({
      level: "info",
      src: "voice",
      ids: { call: "live_1", surface: "tab-1", session: BOUND_SESSION },
      data: { user: "named", boundTo: "proj" },
    });
    expect((started?.data as { createMs: number }).createMs).toBeGreaterThanOrEqual(0);

    sideband.emit({ type: "session.started", event_id: "e1", session: { id: "live_1" } } as ConnectServerEvent);
    expect(ofKind("voice.ready")).toEqual([
      expect.objectContaining({ level: "info", ids: expect.objectContaining({ call: "live_1" }) as unknown, data: { sinceCreateMs: expect.any(Number) as unknown } }),
    ]);
  });

  it("records the inbox socket accepting a delegation's envelope, with size and timing", async () => {
    await startCall(baseUrl, { clientId: "tab-1" });
    sideband.emit({
      type: "session.input_transcript.delta",
      event_id: "e2",
      delta: "list the files",
      start_ms: 100,
      end_ms: 600,
    });
    sideband.emit({
      type: "session.delegation.created",
      event_id: "e3",
      offset_ms: 700,
      delegation: { id: "item_1", target: "client", type: "delegation" },
    });

    await untilEmitted("request.handed-over");
    const [post] = ofKind("inbox.post.done");
    expect(post).toMatchObject({
      level: "info",
      src: "inbox",
      ids: { request: "item_1", session: BOUND_SESSION, call: "live_1" },
      data: { what: "request", replyBytes: 0 },
    });
    expect(post?.msg).toContain(socketPath);
    const data = post?.data as { bytes: number; totalMs: number };
    expect(data.bytes).toBeGreaterThan("list the files".length);
    expect(data.totalMs).toBeGreaterThanOrEqual(0);
    expect(ofKind("request.posted")).toEqual([expect.objectContaining({ ids: expect.objectContaining({ request: "item_1" }) as unknown })]);
  });

  it("records the plugin attaching, the offer, and the claim with how long the request waited", async () => {
    // The plugin's first poll attaches it; polls that find nothing leave no further events.
    for (let i = 0; i < 3; i++) await postSocketJson(requireSocket(server.socketPath), "/api/requests/claim", { sessionId: BOUND_SESSION });
    expect(ofKind("request.plugin-attached")).toEqual([
      expect.objectContaining({ level: "info", ids: expect.objectContaining({ session: BOUND_SESSION }) as unknown, data: {} }),
    ]);

    await startCall(baseUrl, { clientId: "tab-1" });
    sideband.emit({
      type: "session.input_transcript.delta",
      event_id: "e2",
      delta: "list the files",
      start_ms: 100,
      end_ms: 600,
    });
    sideband.emit({
      type: "session.delegation.created",
      event_id: "e3",
      offset_ms: 700,
      delegation: { id: "item_2", target: "client", type: "delegation" },
    });
    expect(await untilEmitted("request.offered")).toMatchObject({ ids: { request: "item_2" }, data: { waiting: 1 } });
    expect(ofKind("inbox.post.done")).toEqual([]);

    const claimed = await postSocketJson(requireSocket(server.socketPath), "/api/requests/claim", { sessionId: BOUND_SESSION });
    expect(claimed.body).toMatchObject({ request: { id: "item_2" } });
    const [claim] = ofKind("request.claimed");
    expect(claim).toMatchObject({ ids: { request: "item_2", session: BOUND_SESSION } });
    expect((claim?.data as { waitedMs: number }).waitedMs).toBeGreaterThanOrEqual(0);

    await postSocketJson(requireSocket(server.socketPath), "/api/requests/delivered", { sessionId: BOUND_SESSION, requestId: "item_2" });
    expect(ofKind("request.entered")).toEqual([
      expect.objectContaining({
        src: "router",
        ids: expect.objectContaining({ request: "item_2", call: "live_1", session: BOUND_SESSION }) as unknown,
        data: expect.objectContaining({ via: "plugin" }) as unknown,
      }),
    ]);
  });

  it("records the first hook from the bound session, and nothing for other sessions", async () => {
    await postJson(`${baseUrl}/hooks/stop`, { session_id: "sess-other", last_assistant_message: "x" });
    expect(ofKind("session.first-hook")).toEqual([]);

    await postJson(`${baseUrl}/hooks/stop`, { session_id: BOUND_SESSION, last_assistant_message: "x" });
    await postJson(`${baseUrl}/hooks/stop`, { session_id: BOUND_SESSION, last_assistant_message: "y" });
    expect(ofKind("session.first-hook")).toEqual([
      expect.objectContaining({ level: "info", ids: expect.objectContaining({ session: BOUND_SESSION }) as unknown }),
    ]);
    expect(ofKind("session.turn-ended")).not.toEqual([]);
  });

  it("say-no-call: records the real tool outcome and no request.said after the call drops", async () => {
    await startCall(baseUrl, { clientId: "tab-1" });
    sideband.close();
    expect(await postJson(`${baseUrl}/api/tools/say`, { replyToken: TEST_REPLY_TOKEN, text: "Test reply.", sessionId: BOUND_SESSION })).toEqual({
      status: 200, body: { ok: true, outcome: "no-live-call" },
    });
    expect(ofKind("tool.say.received")).toMatchObject([{ data: { chars: 11, outcome: "no-live-call" } }]);
    expect(ofKind("request.said")).toEqual([]);
    // With no live call the bridge answers before any handoff, so nothing is offered to a
    // transport that is gone (reply token spec, order of the checks: no-live-call comes second).
    expect(ofKind("voice.command.dropped")).toEqual([]);
  });

  it("records a request the bridge refused for its cross-site Origin, and a say from another session", async () => {
    const refused = await fetch(`${baseUrl}/api/tools/say`, {
      method: "POST",
      headers: { "content-type": "text/plain", origin: "https://evil.example" },
      body: JSON.stringify({ text: "hello" }),
    });
    expect(refused.status).toBe(403);
    expect(ofKind("http.refused")).toEqual([
      expect.objectContaining({
        level: "warn",
        msg: 'refused POST /api/tools/say: cross-site Origin "https://evil.example"',
        data: { method: "POST", path: "/api/tools/say", reason: "origin" },
      }),
    ]);

    await postJson(`${baseUrl}/api/tools/say`, { replyToken: TEST_REPLY_TOKEN, text: "not mine", sessionId: "sess-other" });
    expect(ofKind("tool.say.received")).toEqual([
      expect.objectContaining({
        level: "info",
        src: "tool",
        ids: expect.objectContaining({ session: "sess-other" }) as unknown,
        data: { chars: 8, outcome: "not-bound-session" },
      }),
    ]);
  });

  it("records a page's surface socket connecting and closing", async () => {
    const socket = new WebSocket(`${baseUrl.replace(/^http/, "ws")}/api/surface`);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => {
        resolve();
      });
      socket.addEventListener("error", () => {
        reject(new Error("the surface socket did not open"));
      });
    });
    socket.send(JSON.stringify({ type: "hello", protocol: 1, surface: { host: "page", role: "media", id: "tab-9" } }));
    expect(await untilEmitted("surface.connected")).toMatchObject({
      src: "surface",
      ids: { surface: "tab-9" },
      data: { host: "page", role: "media" },
    });
    socket.close(1000);
    expect(await untilEmitted("surface.closed")).toMatchObject({ src: "surface", ids: { surface: "tab-9" }, data: { code: 1000 } });
  });
});
