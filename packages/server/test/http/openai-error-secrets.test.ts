/**
 * OpenAI call-start diagnostics through the real OpenAI SDK, bridge, page socket and event log.
 * A fake HTTP response exercises parsing, while the event file and terminal output show which
 * provider fields survive. The page receives only the bridge's own actionable refusal.
 *
 * @see ../../../../AGENTS.md ("Secrets stay on the laptop")
 * @see https://platform.openai.com/docs/guides/error-codes
 */
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import OpenAI from "openai";
import type { ConnectClientEvent, ConnectServerEvent } from "openai/resources/live/sideband/sideband";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { SURFACE_SOCKET_PATH } from "../../src/http/surface-socket.js";
import { EventLog, humanLine, newRunId } from "../../src/observability/event-log.js";
import type { SidebandEvents, SidebandLike } from "../../src/openai/live-session.js";
import { AgentVoxServer } from "../../src/server.js";
import { privateHome } from "../support/private-home.js";

/** The masked key OpenAI's 401 echoes; its head and tail are part of a real key. */
const MASKED_KEY = "sk-...abcd";
/** The same refusal as OpenAI words it, with the masked key in the middle. */
const OPENAI_401_TEXT = `Incorrect API key provided: ${MASKED_KEY}. You can find your API key at https://platform.openai.com/account/api-keys.`;
const API_KEY = "test-key-not-real";
const PROJECT_ID = "fake-project-for-start-failure";
const SDP_OFFER = "v=0\r\na=ice-pwd:fixture-password\r\n";

/** A sideband the test drives: it lets the test emit server events and closes on request. */
class FakeSideband implements SidebandLike {
  /** The fake transport accepts appends immediately unless a test holds it connecting. */
  isOpen = true;
  readonly #listeners = new Map<keyof SidebandEvents, ((...args: never[]) => void)[]>();

  on<K extends keyof SidebandEvents>(event: K, listener: (...args: SidebandEvents[K]) => void): void {
    const list = this.#listeners.get(event) ?? [];
    list.push(listener as unknown as (...args: never[]) => void);
    this.#listeners.set(event, list);
  }

  send(event: ConnectClientEvent): void {
    if (event.type === "session.close") this.close();
  }

  close(): void {
    for (const l of this.#listeners.get("close") ?? []) l();
  }

  emit(event: ConnectServerEvent): void {
    for (const l of this.#listeners.get("event") ?? []) (l as (e: ConnectServerEvent) => void)(event);
  }
}

/** A page's socket to the bridge: every frame it was sent, as received. */
class PageSocket {
  readonly raw: string[] = [];
  readonly #ws: WebSocket;

  private constructor(ws: WebSocket) {
    this.#ws = ws;
    ws.addEventListener("message", (event) => {
      this.raw.push(String(event.data));
    });
  }

  static async open(url: string): Promise<PageSocket> {
    const ws = new WebSocket(url);
    const socket = new PageSocket(ws);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => {
        resolve();
      });
      ws.addEventListener("error", () => {
        reject(new Error("websocket failed to open"));
      });
    });
    ws.send(JSON.stringify({ type: "hello", protocol: 1, surface: { host: "page", role: "media", id: "tab-1" } }));
    await socket.until((frame) => frame.type === "state");
    return socket;
  }

  send(value: unknown): void {
    this.#ws.send(JSON.stringify(value));
  }

  /** Waits (up to 2 s) for a frame `match` accepts, and returns it. */
  async until(match: (frame: { type?: string; [k: string]: unknown }) => boolean): Promise<Record<string, unknown>> {
    const deadline = Date.now() + 2000;
    for (;;) {
      for (const text of this.raw) {
        const frame = JSON.parse(text) as Record<string, unknown>;
        if (match(frame)) return frame;
      }
      if (Date.now() > deadline) throw new Error(`no matching frame; got ${JSON.stringify(this.raw)}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  close(): void {
    this.#ws.close();
  }
}

let dir: string;
let log: EventLog;
let terminal: string[];
let server: AgentVoxServer;
let wsUrl: string;
let sideband: FakeSideband;
let refusal: Response | null;
let page: PageSocket | null;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "agentvox-openai-error-"));
  terminal = [];
  log = new EventLog({ dir: join(dir, "events"), run: newRunId(), sinks: [(e) => terminal.push(humanLine(e))] });
  sideband = new FakeSideband();
  refusal = Response.json({
    error: { message: OPENAI_401_TEXT, type: "invalid_request_error", code: "invalid_api_key" },
  }, { status: 401 });
  const client = new OpenAI({
    apiKey: API_KEY,
    project: PROJECT_ID,
    baseURL: "https://example.invalid/v1",
    fetch: () => {
      if (refusal === null) throw new Error("Expected no OpenAI request");
      return Promise.resolve(refusal);
    },
  });
  page = null;
  server = new AgentVoxServer({
    config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: API_KEY, openaiProjectId: PROJECT_ID },
    publicDir: dir,
    home: privateHome(),
    emit: log.emit,
    presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) } },
    liveSessionDeps: {
      createSession: (params) =>
        refusal === null
          ? Promise.resolve({ session: { id: "live_1" }, transport: { type: "webrtc", sdp: "v=0 answer" } })
          : client.live.create(params),
      connect: () => sideband,
    },
  });
  wsUrl = `ws://127.0.0.1:${String(await server.listen())}${SURFACE_SOCKET_PATH}`;
});

afterEach(async () => {
  page?.close();
  await server.close();
  await log.close();
  await rm(dir, { recursive: true, force: true });
});

/** Everything the event log wrote to its files. */
async function eventFiles(): Promise<string> {
  const names = await readdir(join(dir, "events"));
  const texts = await Promise.all(names.map((name) => readFile(join(dir, "events", name), "utf8")));
  return texts.join("");
}

async function startCall(): Promise<Record<string, unknown>> {
  page = await PageSocket.open(wsUrl);
  page.send({ type: "command", id: "start-1", name: "call.start", args: { sdpOffer: SDP_OFFER } });
  const rejected = await page.until((frame) => frame.type === "rejected");
  await log.flush();
  return rejected;
}

async function startFailureData(): Promise<unknown> {
  const line = (await eventFiles()).split("\n").find((text) => text.includes('"kind":"voice.start-failed"'));
  if (line === undefined) throw new Error("No voice.start-failed event was recorded");
  return (JSON.parse(line) as { data: unknown }).data;
}

describe("OpenAI call-start diagnostics", () => {
  it("records the JSON error from an HTTP 400 in the event file and terminal, with bridge copy on the page", async () => {
    refusal = Response.json({
      error: {
        type: "invalid_request_error",
        code: "unsupported_value",
        param: "session.model",
        message: "This model does not support WebRTC.",
      },
      request_headers: { Authorization: "fixture-header-kept-private" },
    }, { status: 400, headers: { "x-request-id": "fixture-response-header" } });

    expect(await startCall()).toMatchObject({ reason: "failed", message: "OpenAI refused the call (400)." });
    expect(await startFailureData()).toEqual({
      status: 400,
      detail: {
        type: "invalid_request_error",
        code: "unsupported_value",
        param: "session.model",
        message: "This model does not support WebRTC.",
      },
    });
    expect(terminal.find((line) => line.includes("voice.start-failed"))).toContain(
      'the call could not start at OpenAI (HTTP 400) {"type":"invalid_request_error","code":"unsupported_value","param":"session.model","message":"This model does not support WebRTC."}',
    );
    expect(page?.raw.join("\n")).not.toMatch(/unsupported_value|does not support WebRTC/);
    expect(`${await eventFiles()}${terminal.join("\n")}`).not.toMatch(/fixture-header-kept-private|fixture-response-header/);
  });

  it("redacts credential and SDP echoes before bounding provider text and strips terminal controls", async () => {
    const fakeKey = "sk-" + "fakefixture".repeat(4);
    refusal = Response.json({
      error: {
        type: `Key: ${API_KEY}`,
        code: `Project: ${PROJECT_ID}`,
        param: "Offer line: a=ice-pwd:fixture-password",
        message: `bad\x1b\n${"x".repeat(470)} ${fakeKey} ${"y".repeat(300)}`,
      },
    }, { status: 400 });

    await startCall();
    const expectedMessage = `bad  ${"x".repeat(470)} [redacted:openai-key]  …`;
    expect(expectedMessage).toHaveLength(500);
    expect(await startFailureData()).toEqual({
      status: 400,
      detail: { type: "[redacted]", code: "[redacted]", param: "[redacted]", message: expectedMessage },
    });
    expect(terminal.find((line) => line.includes("voice.start-failed"))).toContain(expectedMessage);
    expect(`${await eventFiles()}${terminal.join("\n")}${page?.raw.join("\n") ?? ""}`)
      .not.toMatch(/test-key-not-real|fake-project-for-start-failure|fixture-password|fakefixture/);
  });

  it("keeps a non-JSON response body out of diagnostics and records the HTTP status", async () => {
    refusal = new Response("fixture gateway error page", { status: 400 });
    expect(await startCall()).toMatchObject({ message: "OpenAI refused the call (400)." });
    expect(await startFailureData()).toEqual({ status: 400 });
    expect(terminal.find((line) => line.includes("voice.start-failed"))).toMatch(/\(HTTP 400\)$/);
    expect(`${await eventFiles()}${terminal.join("\n")}${page?.raw.join("\n") ?? ""}`).not.toContain("fixture gateway error page");
  });

  it("redacts the masked key in a JSON 401 and names the setting to check on the page", async () => {
    expect(await startCall()).toMatchObject({
      reason: "failed",
      message: "The OpenAI key was refused (401): check OPENAI_API_KEY in .env, then press Call again.",
    });
    expect(await startFailureData()).toEqual({
      status: 401,
      detail: {
        type: "invalid_request_error",
        code: "invalid_api_key",
        message: "Incorrect API key provided: [redacted:openai-key] You can find your API key at https://platform.openai.com/account/api-keys.",
      },
    });
    expect(page?.raw.join("\n")).not.toContain("Incorrect API key");
    expect(`${await eventFiles()}${terminal.join("\n")}${page?.raw.join("\n") ?? ""}`).not.toMatch(/sk-|abcd/);
  });

  it("keeps a masked key in a mid-call error away from the page and the log", async () => {
    refusal = null;
    page = await PageSocket.open(wsUrl);
    page.send({ type: "command", id: "start-1", name: "call.start", args: { sdpOffer: "v=0 offer" } });
    await page.until((frame) => frame.type === "ack");
    sideband.emit({
      type: "error",
      event_id: "e1",
      error: { type: "invalid_request_error", code: "invalid_api_key", message: OPENAI_401_TEXT.replace(/\. You can find.*$/, "") },
    });
    await page.until((frame) => frame.type === "event" && JSON.stringify(frame).includes("voice:"));
    for (const leak of [/sk-/, /abcd/]) {
      expect(page.raw.join("\n")).not.toMatch(leak);
      await log.flush();
      expect(await eventFiles()).not.toMatch(leak);
      expect(terminal.join("\n")).not.toMatch(leak);
    }
  });
});
