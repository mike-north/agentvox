/**
 * The bridge's log is the only durable record of a call, so the assembled server must leave a
 * line for every hop that is otherwise silent: the inbox socket taking the envelope, the first
 * hook from the bound session, and the voice session's creation. Real routes on loopback, a real
 * Unix socket standing in for the Claude Code inbox, and a scripted sideband in place of OpenAI.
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
import { AgentVoxServer } from "../src/server.js";
import { postJson } from "./http/helpers.js";

/**
 * A sideband the test drives: it records what the bridge sends, lets the test emit events, and
 * drops as soon as the session asks to close, the way the real socket ends after `session.close`.
 */
class ScriptedSideband implements SidebandLike {
  readonly sent: ConnectClientEvent[] = [];
  readonly #listeners = new Map<keyof SidebandEvents, ((...args: never[]) => void)[]>();

  on<K extends keyof SidebandEvents>(event: K, listener: (...args: SidebandEvents[K]) => void): void {
    const list = this.#listeners.get(event) ?? [];
    list.push(listener as (...args: never[]) => void);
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
let logs: { level: string; message: string }[];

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

  logs = [];
  sideband = new ScriptedSideband();
  server = new AgentVoxServer({
    config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "test-key-not-real", openaiProjectId: "p" },
    publicDir: dir,
    log: (level, message) => {
      logs.push({ level, message });
    },
    // The stand-in socket's name carries no live pid; report the session present so its
    // presence watch adds no lines of its own.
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

const logged = (level: string, fragment: string): boolean => logs.some((l) => l.level === level && l.message.includes(fragment));

async function untilLogged(fragment: string): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!logs.some((l) => l.message.includes(fragment))) {
    if (Date.now() > deadline) throw new Error(`no log line containing "${fragment}"; got:\n${logs.map((l) => l.message).join("\n")}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("the bridge logs the hops that were silent", () => {
  it("records the voice session's creation with the page that asked and whether it named a user", async () => {
    await postJson(`${baseUrl}/api/session`, { sdp: "v=0 offer", clientId: "tab-1", user: "Ada" });
    expect(logged("info", "voice session live_1 started: created in")).toBe(true);
    expect(logged("info", "for page tab-1, user named, bound to proj")).toBe(true);

    sideband.emit({ type: "session.started", event_id: "e1", session: { id: "live_1" } } as ConnectServerEvent);
    expect(logged("info", "voice session live_1: session.started after")).toBe(true);
  });

  it("records the inbox socket accepting a delegation's envelope, with size and timing", async () => {
    await postJson(`${baseUrl}/api/session`, { sdp: "v=0 offer", clientId: "tab-1" });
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

    await untilLogged("router: delegation item_1: handed over in");
    expect(logs.find((l) => l.message.startsWith("inbox:"))?.message).toMatch(
      new RegExp(`^inbox: ${socketPath} accepted delegation item_1 \\(\\d+ bytes\\) in \\d+ ms \\(0 reply bytes\\)$`),
    );
    expect(logged("info", "delegation item_1: posted to the inbox socket (no plugin polling)")).toBe(true);
  });

  it("records the plugin attaching, the offer, and the claim with how long the request waited", async () => {
    // The plugin's first poll attaches it; polls that find nothing leave no further lines.
    for (let i = 0; i < 3; i++) await postJson(`${baseUrl}/api/requests/claim`, { sessionId: BOUND_SESSION });
    expect(logs.filter((l) => l.message === `the plugin in session ${BOUND_SESSION} is polling for spoken requests`)).toHaveLength(1);

    await postJson(`${baseUrl}/api/session`, { sdp: "v=0 offer", clientId: "tab-1" });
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
    await untilLogged("delegation item_2: offered to the session's plugin (1 waiting to be claimed)");
    expect(logs.some((l) => l.message.startsWith("inbox:"))).toBe(false);

    const claimed = await postJson(`${baseUrl}/api/requests/claim`, { sessionId: BOUND_SESSION });
    expect(claimed.body).toMatchObject({ request: { id: "item_2" } });
    expect(logs.find((l) => l.message.includes("claimed by"))?.message).toMatch(
      /^delegation item_2: claimed by the session's plugin \d+ ms after it was offered$/,
    );

    await postJson(`${baseUrl}/api/requests/delivered`, { sessionId: BOUND_SESSION, requestId: "item_2" });
    expect(logs.find((l) => l.message.includes("entered the session"))?.message).toMatch(
      /^router: delegation item_2: entered the session \d+ ms after handover, per its plugin$/,
    );
  });

  it("records the first hook from the bound session, and nothing for other sessions", async () => {
    await postJson(`${baseUrl}/hooks/stop`, { session_id: "sess-other", last_assistant_message: "x" });
    expect(logged("info", "first hook from the bound session")).toBe(false);

    await postJson(`${baseUrl}/hooks/stop`, { session_id: BOUND_SESSION, last_assistant_message: "x" });
    await postJson(`${baseUrl}/hooks/stop`, { session_id: BOUND_SESSION, last_assistant_message: "y" });
    expect(logs.filter((l) => l.message === `first hook from the bound session ${BOUND_SESSION}`)).toHaveLength(1);
    expect(logged("info", "router: Claude finished a turn with no delegation open")).toBe(true);
  });

  it("records a request the bridge refused for its cross-site Origin, and a say from another session", async () => {
    const refused = await fetch(`${baseUrl}/api/tools/say`, {
      method: "POST",
      headers: { "content-type": "text/plain", origin: "https://evil.example" },
      body: JSON.stringify({ text: "hello" }),
    });
    expect(refused.status).toBe(403);
    expect(logs).toContainEqual({ level: "warn", message: 'http: refused POST /api/tools/say: cross-site Origin "https://evil.example"' });

    await postJson(`${baseUrl}/api/tools/say`, { text: "not mine", sessionId: "sess-other" });
    expect(logs).toContainEqual({ level: "info", message: "say from session sess-other ignored: not the bound session" });
  });

  it("records a page's event stream opening and closing", async () => {
    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/api/events?client=tab-9`, { signal: controller.signal });
    expect(res.ok).toBe(true);
    await untilLogged("page tab-9: event stream opened");
    controller.abort();
    await untilLogged("page tab-9: event stream closed");
  });
});
