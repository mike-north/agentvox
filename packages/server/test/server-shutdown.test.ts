/**
 * Bridge shutdown owns delivery cleanup, including work waiting on the session's inbox, and
 * refuses new calls from the moment shutdown begins. These tests use real listeners and a
 * synthetic session; only the voice transport and clock are replaced. Once close resolves,
 * delivery must leave neither deadlines nor observable work.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-idle-session-delivery.md
 * @see https://developers.openai.com/api/docs/guides/live-delegation
 */
import { mkdtempSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConnectClientEvent, ConnectServerEvent } from "openai/resources/live/sideband/sideband";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.js";
import type { SidebandEvents, SidebandLike } from "../src/openai/live-session.js";
import { AgentVoxServer, CallSetupCancelledError } from "../src/server.js";
import { postJson, postSocketJson, requireSocket } from "./http/helpers.js";
import { privateHome } from "./support/private-home.js";

/** Records outgoing event types without retaining request or reply text in test failures. */
class ShutdownSideband implements SidebandLike {
  isOpen = true;
  /** Lets a test keep shutdown inside the live session's close handshake. */
  holdClose = false;
  /** Whether the bridge has asked this live session to close. */
  closeRequested = false;
  readonly sent: string[] = [];
  readonly #events: ((event: ConnectServerEvent) => void)[] = [];
  readonly #closes: (() => void)[] = [];

  on<K extends keyof SidebandEvents>(event: K, listener: (...args: SidebandEvents[K]) => void): void {
    const callback: unknown = listener;
    if (event === "event") this.#events.push(callback as (event: ConnectServerEvent) => void);
    if (event === "close") this.#closes.push(callback as () => void);
  }

  send(event: ConnectClientEvent): void {
    this.sent.push(event.type);
    if (event.type === "session.close") {
      this.closeRequested = true;
      if (!this.holdClose) this.close();
    }
  }

  close(): void {
    this.isOpen = false;
    for (const callback of this.#closes.splice(0)) callback();
  }

  emit(event: ConnectServerEvent): void {
    for (const callback of this.#events) callback(event);
  }
}

const SESSION_ID = "session-shutdown";
let baseUrl: string;
let server: AgentVoxServer;
let inbox: Server;
let sideband: ShutdownSideband;
let eventKinds: string[];
let inboxSockets: Socket[];
let inboxReceived: boolean;
let voiceSessionsCreated: number;

beforeEach(async () => {
  // Real I/O continues while every application deadline, including presence checks, is counted.
  vi.useFakeTimers({ now: new Date("2026-01-01T00:00:00Z"), toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  sideband = new ShutdownSideband();
  eventKinds = [];
  inboxSockets = [];
  inboxReceived = false;
  voiceSessionsCreated = 0;
  const dir = mkdtempSync(join(tmpdir(), "vox-shutdown-"));
  const socketPath = join(dir, "inbox.sock");
  // A silent inbox keeps the post's reply window armed until its owner cancels it.
  inbox = createServer((socket) => {
    inboxSockets.push(socket);
    socket.on("data", () => { inboxReceived = true; });
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => inbox.listen(socketPath, resolve));
  server = new AgentVoxServer({
    config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "test-key-not-real", openaiProjectId: "test-project" },
    home: privateHome(),
    publicDir: dir,
    validateSessionSocket: () => Promise.resolve(process.pid),
    emit: (event) => { eventKinds.push(event.kind); },
    liveSessionDeps: {
      createSession: () => {
        voiceSessionsCreated += 1;
        return Promise.resolve({ session: { id: "live_shutdown" }, transport: { type: "webrtc", sdp: "v=0 answer" } });
      },
      connect: () => sideband,
    },
  });
  baseUrl = `http://127.0.0.1:${String(await server.listen())}`;
  server.bindSession({ sessionId: SESSION_ID, socketPath, token: null, label: "shutdown-test", cwd: null, interrupt: { kind: "none" } });
  // Call setup uses the companion origin. Close the client connection before measuring timers.
  expect((await postJson(`${baseUrl}/api/surface/commands`, {
    surface: { host: "page", role: "media", id: "shutdown-tab" },
    command: { type: "command", id: "start-shutdown", name: "call.start", args: { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 offer" } },
  }, { connection: "close" })).body).toMatchObject({ type: "ack" });
});

afterEach(async () => {
  await server.close();
  for (const socket of inboxSockets) socket.destroy();
  await new Promise<void>((resolve) => inbox.close(() => { resolve(); }));
  vi.useRealTimers();
});

/** Claims through the same private route the session's plugin uses. */
async function claim(): Promise<{ id: string } | null> {
  const response = await postSocketJson(requireSocket(server.socketPath), "/api/requests/claim", { sessionId: SESSION_ID });
  expect(response.status).toBe(200);
  return (response.body as { request: { id: string } | null }).request;
}

describe("bridge shutdown", () => {
  it("refuses a new call while shutdown is waiting for the old voice session to close", async () => {
    sideband.holdClose = true;
    const closing = server.close();
    // Shutdown first lets a shell caller's closing notice settle, then closes the live call.
    await vi.waitFor(() => { expect(sideband.closeRequested).toBe(true); });

    let startSettled = false;
    const starting = postJson(`${baseUrl}/api/surface/commands`, {
      surface: { host: "page", role: "media", id: "shutdown-racing-tab" },
      command: { type: "command", id: "start-during-shutdown", name: "call.start", args: { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 second offer" } },
    }).then((answer) => {
      startSettled = true;
      return answer;
    });
    await vi.waitFor(() => {
      expect(startSettled || server.stateStore.state.call.phase === "connecting").toBe(true);
    });

    sideband.holdClose = false;
    sideband.close();
    const answer = await starting;
    await closing;

    // Either wording tells the person to try again; shutdown abandons the pending answer first.
    expect(answer.body).toMatchObject({ type: "rejected", reason: "not-allowed-now" });
    expect((answer.body as { message: string }).message).toMatch(/^(The bridge is stopping\.|The connection to Agent Vox dropped while the call was being set up\. Start the call again\.)$/);
    expect(voiceSessionsCreated).toBe(1);
  });

  it("does not open a replacement whose predecessor was still closing when shutdown began", async () => {
    sideband.holdClose = true;
    const starting = server.createVoiceSession({ sdpOffer: "v=0 replacement", clientId: "replacement-tab", userName: null });
    const cancelled = expect(starting).rejects.toThrow(CallSetupCancelledError);
    let closing: Promise<void> | undefined;
    try {
      await vi.waitFor(() => { expect(sideband.closeRequested).toBe(true); });
      closing = server.close();
    } finally {
      sideband.holdClose = false;
      sideband.close();
      await Promise.all([closing, cancelled]);
    }

    expect(voiceSessionsCreated).toBe(1);
  });

  it.each(["confirmation", "busy-turn extension", "claimed-request start bound", "inbox reply"] as const)(
    "stopping the bridge cancels pending delivery timers: %s",
    async (pending) => {
      if (pending === "claimed-request start bound") {
        const session = server.boundSession;
        if (session === null) throw new Error("synthetic session missing");
        server.bindSession(session, { moduleReported: true });
      }
      if (pending !== "inbox reply") expect(await claim()).toBeNull();
      if (pending === "busy-turn extension") {
        expect((await postSocketJson(requireSocket(server.socketPath), "/hooks/user-prompt-submit", { session_id: SESSION_ID, prompt: "fixture running turn" })).status).toBe(200);
      }
      sideband.emit({ type: "session.input_transcript.delta", event_id: "input_shutdown", delta: "fixture request", start_ms: 100, end_ms: 600 });
      sideband.emit({ type: "session.delegation.created", event_id: "delegate_shutdown", offset_ms: 700, delegation: { id: "shutdown-request", target: "client", type: "delegation" } });
      await vi.advanceTimersByTimeAsync(400);
      if (pending === "inbox reply") {
        await vi.waitFor(() => { expect(inboxReceived).toBe(true); });
      } else {
        expect(server.stateStore.state.agent.requests).toEqual([{ id: "shutdown-request", delivery: "delivered" }]);
      }
      if (pending === "claimed-request start bound") expect(await claim()).toEqual(expect.objectContaining({ id: "shutdown-request" }));
      if (pending === "busy-turn extension" || pending === "claimed-request start bound") {
        await vi.advanceTimersByTimeAsync(10_000);
        expect(eventKinds).toContain("request.confirm-extended");
      }
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      await server.close();
      expect(eventKinds).not.toContain("request.post-failed");
      const eventsAfterClose = [...eventKinds];
      const voiceAfterClose = [...sideband.sent];
      // Zero before advancing proves cancellation, rather than callbacks merely hiding effects.
      expect.soft(vi.getTimerCount()).toBe(0);
      // Both delivery bounds are ten minutes; pass them and the confirmation and inbox windows.
      await vi.advanceTimersByTimeAsync(610_000);
      expect(eventKinds).toEqual(eventsAfterClose);
      expect(sideband.sent).toEqual(voiceAfterClose);
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});
