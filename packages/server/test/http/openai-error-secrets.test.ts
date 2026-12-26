/**
 * OpenAI call-start diagnostics through the real OpenAI SDK, bridge, page socket and event log.
 * A fake HTTP response exercises parsing, while the event file and terminal output show which
 * provider fields survive. The page receives only the bridge's own actionable refusal.
 *
 * @see ../../../../AGENTS.md ("Secrets stay on the laptop")
 * @see https://platform.openai.com/docs/guides/error-codes
 */
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import OpenAI from "openai";
import type { ConnectClientEvent, ConnectServerEvent } from "openai/resources/live/sideband/sideband";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { SURFACE_SOCKET_PATH } from "../../src/http/surface-socket.js";
import { EventLog, humanLine, newRunId } from "../../src/observability/event-log.js";
import type { SidebandClose, SidebandEvents, SidebandLike } from "../../src/openai/live-session.js";
import { AgentVoxServer } from "../../src/server.js";
import { postSocketJson, requireSocket } from "./helpers.js";
import { privateHome } from "../support/private-home.js";

/** The masked key OpenAI's 401 echoes; its head and tail are part of a real key. */
const MASKED_KEY = "sk-...abcd";
/** The same refusal as OpenAI words it, with the masked key in the middle. */
const OPENAI_401_TEXT = `Incorrect API key provided: ${MASKED_KEY}. You can find your API key at https://platform.openai.com/account/api-keys.`;
const API_KEY = "test-key-not-real";
const PROJECT_ID = "fake-project-for-start-failure";
const ICE_PASSWORD = "fakeicepassword123456789";
const SDP_OFFER = `v=0\r\na=ice-pwd:${ICE_PASSWORD}\r\n`;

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
    this.disconnect({ code: 1000, reason: "", unsent: 0 });
  }

  disconnect(close: SidebandClose): void {
    // Listeners run once: the session closing its own sideband in response must not re-enter.
    const listeners = this.#listeners.get("close") ?? [];
    this.#listeners.delete("close");
    for (const l of listeners) (l as (event: SidebandClose) => void)(close);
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
    const ws = new WebSocket(url, { headers: { origin: new URL(url.replace(/^ws:/, "http:")).origin } });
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
let fetchResponse: () => Promise<Response>;
let failSideband: boolean;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "agentvox-openai-error-"));
  await mkdir(join(dir, "events"));
  terminal = [];
  log = new EventLog({ dir: join(dir, "events"), run: newRunId(), sinks: [(e) => terminal.push(humanLine(e))] });
  sideband = new FakeSideband();
  refusal = Response.json({
    error: { message: OPENAI_401_TEXT, type: "invalid_request_error", code: "invalid_api_key" },
  }, { status: 401 });
  failSideband = false;
  fetchResponse = () => {
    if (refusal === null) throw new Error("Expected no OpenAI request");
    return Promise.resolve(refusal);
  };
  page = null;
  await listen(API_KEY);
});

async function listen(apiKey: string | null): Promise<void> {
  const client = new OpenAI({
    apiKey: API_KEY,
    project: PROJECT_ID,
    baseURL: "https://example.invalid/v1",
    logLevel: "off",
    fetch: () => fetchResponse(),
  });
  server = new AgentVoxServer({
    config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: apiKey, openaiProjectId: PROJECT_ID },
    publicDir: dir,
    home: privateHome(),
    emit: log.emit,
    exit: () => undefined,
    presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) } },
    liveSessionDeps: {
      createSession: (params) =>
        refusal === null
          ? Promise.resolve({ session: { id: "live_1" }, transport: { type: "webrtc", sdp: "v=0 answer" } })
          : client.live.create(params),
      connect: () => {
        if (failSideband) throw new Error("fixture sideband error");
        return sideband;
      },
    },
  });
  wsUrl = `ws://127.0.0.1:${String(await server.listen())}${SURFACE_SOCKET_PATH}`;
}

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
  requestStart(page);
  const rejected = await page.until((frame) => frame.type === "rejected");
  await log.flush();
  return rejected;
}

function requestStart(socket: PageSocket, id = "start-1"): void {
  socket.send({ type: "command", id, name: "call.start", args: { bindingGeneration: null, sdpOffer: SDP_OFFER } });
}

async function startFailures(): Promise<unknown[]> {
  return (await eventFiles()).split("\n")
    .filter((line) => line.includes('"kind":"voice.start-failed"'))
    .map((line) => JSON.parse(line) as unknown);
}

async function expectStartFailure(data: unknown): Promise<string> {
  const events = await startFailures();
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ surface: "tab-1" });
  expect(events.map((event) => (event as { data: unknown }).data)).toEqual([data]);
  const lines = terminal.filter((line) => line.includes("voice.start-failed"));
  expect(lines).toHaveLength(1);
  return lines.join("");
}

async function diagnosticOutput(): Promise<string> {
  return [await eventFiles(), ...terminal, ...(page?.raw ?? [])].join("\n");
}

describe("OpenAI call-start diagnostics", () => {
  it("keeps free text out of every sink and explains a recognised model code in the terminal", async () => {
    refusal = Response.json({
      error: {
        type: "invalid_request_error",
        code: "model_not_found",
        param: "session.model",
        message: `ice-pwd:${ICE_PASSWORD}\nx-request-id: fixture-echoed-request`,
      },
      request_headers: { Authorization: "fixture-header-kept-private" },
    }, { status: 400, headers: { "x-request-id": "fixture-response-header" } });

    expect(await startCall()).toMatchObject({ reason: "failed", message: "OpenAI refused the call (400)." });
    const line = await expectStartFailure({
      status: 400,
      detail: { type: "invalid_request_error", code: "model_not_found" },
    });
    expect(line).toContain("the call could not start at OpenAI (HTTP 400)");
    expect(line).toContain('"type":"invalid_request_error"');
    expect(line).toContain('"code":"model_not_found"');
    expect(line).toContain("The requested model was not found or is not enabled for this project.");
    expect(page?.raw.join("\n")).not.toContain("model_not_found");
    expect(await diagnosticOutput()).not.toMatch(/session\.model|ice-pwd|fakeicepassword123456789|x-request-id|fixture-echoed-request|fixture-header-kept-private|fixture-response-header/);
  });

  it.each([
    ["invalid_parameter", "OpenAI rejected a call parameter."],
    ["rate_limit_exceeded", "OpenAI reached a rate or concurrency limit. Try again in a moment."],
    ["concurrency_limit_exceeded", "OpenAI reached a rate or concurrency limit. Try again in a moment."],
  ])("explains %s in the bridge terminal", async (code, hint) => {
    refusal = Response.json({ error: { code } }, { status: 400 });
    await startCall();
    expect(await expectStartFailure({ status: 400, detail: { code } })).toContain(hint);
  });

  it.each([
    ["unknown identifier", "constructor"],
    ["ICE password", ICE_PASSWORD],
    ["masked key echo", `echo_${MASKED_KEY}`],
  ])("omits an unrecognized provider code carrying %s", async (_kind, code) => {
    refusal = Response.json({ error: { type: "invalid_request_error", code } }, { status: 400 });
    await startCall();
    await expectStartFailure({ status: 400, detail: { type: "invalid_request_error" } });
    expect(await diagnosticOutput()).not.toContain(code);
  });

  it("omits an unrecognized provider type while preserving an allowed code", async () => {
    refusal = Response.json({ error: { type: "fixture_unknown_type", code: "model_not_found" } }, { status: 400 });
    await startCall();
    await expectStartFailure({ status: 400, detail: { code: "model_not_found" } });
    expect(await diagnosticOutput()).not.toContain("fixture_unknown_type");
  });

  it("omits identifier-shaped credential echoes", async () => {
    refusal = Response.json({ error: { type: PROJECT_ID, code: API_KEY } }, { status: 400 });
    await startCall();
    expect(await expectStartFailure({ status: 400 })).toMatch(/\(HTTP 400\)$/);
    expect(await diagnosticOutput()).not.toMatch(/test-key-not-real|fake-project-for-start-failure/);
  });

  it.each(["invalid code!", "code\n", "a".repeat(65)])("omits an invalid identifier (%j)", async (code) => {
    refusal = Response.json({ error: { type: "invalid_request_error", code } }, { status: 400 });
    await startCall();
    const line = await expectStartFailure({ status: 400, detail: { type: "invalid_request_error" } });
    expect(line).not.toContain('"code"');
  });

  it("keeps a non-JSON response body out of diagnostics and records the HTTP status", async () => {
    refusal = new Response("fixture gateway error page", { status: 400 });
    expect(await startCall()).toMatchObject({ message: "OpenAI refused the call (400)." });
    expect(await expectStartFailure({ status: 400 })).toMatch(/\(HTTP 400\)$/);
    expect(await diagnosticOutput()).not.toContain("fixture gateway error page");
  });

  it("records only status for a 401 that echoes a masked key", async () => {
    expect(await startCall()).toMatchObject({
      reason: "failed",
      message: "The OpenAI key was refused (401): check OPENAI_API_KEY in .env, then press Call again.",
    });
    expect(await expectStartFailure({ status: 401 })).toMatch(/\(HTTP 401\)$/);
    expect(await diagnosticOutput()).not.toMatch(/sk-|abcd|Incorrect API key|invalid_api_key|invalid_request_error/);
  });

  it("records only status for an HTTP 403", async () => {
    refusal = Response.json({ error: { type: "invalid_request_error", code: "model_not_found" } }, { status: 403 });
    await startCall();
    expect(await expectStartFailure({ status: 403 })).toMatch(/\(HTTP 403\)$/);
    expect(await diagnosticOutput()).not.toMatch(/invalid_request_error|model_not_found/);
  });

  it("refuses Call without an API key without recording a start failure", async () => {
    await server.close();
    await listen(null);
    expect(await startCall()).toMatchObject({ reason: "unavailable" });
    expect(await startFailures()).toHaveLength(0);
    expect(terminal.some((line) => line.includes("voice.start-failed"))).toBe(false);
  });

  it("blocks new starts and omits late failures when the signal handler closes the bridge", async () => {
    let requested = (): void => undefined;
    let respond = (_response: Response): void => undefined;
    const entered = new Promise<void>((resolve) => { requested = resolve; });
    const response = new Promise<Response>((resolve) => { respond = resolve; });
    let requests = 0;
    fetchResponse = () => {
      requests += 1;
      requested();
      return response;
    };

    const call = { sdpOffer: SDP_OFFER, clientId: "tab-1", userName: null };
    const pending = server.createVoiceSession(call);
    await entered;
    // SIGINT and SIGTERM both enter shutdown through close().
    const closing = server.close();
    const late = server.createVoiceSession(call);
    const settled = Promise.allSettled([pending, late, closing]);
    respond(Response.json({ error: { code: "model_not_found" } }, { status: 400 }));
    const [cancelled, refused, closed] = await settled;
    await log.flush();
    expect(await startFailures()).toHaveLength(0);
    expect(terminal.some((line) => line.includes("voice.start-failed"))).toBe(false);
    expect(cancelled).toMatchObject({ status: "rejected", reason: { name: "CallSetupCancelledError" } });
    expect(refused).toMatchObject({ status: "rejected", reason: { message: "The bridge is stopping." } });
    expect(closed).toMatchObject({ status: "fulfilled" });
    expect(requests).toBe(1);
  });

  it("records a sideband construction failure once with bridge attribution", async () => {
    refusal = null;
    failSideband = true;
    expect(await startCall()).toMatchObject({ reason: "failed", message: "The call couldn't start. Try again." });
    const line = await expectStartFailure({ status: null });
    expect(line).toContain("the bridge could not start the call");
    expect(line).not.toContain("at OpenAI");
    expect(await diagnosticOutput()).not.toContain("fixture sideband error");
  });

  it.each(["Hang up", "stop --hang-up"])("omits a late OpenAI rejection after %s cancels the start", async (action) => {
    let requested = (): void => undefined;
    let respond = (_response: Response): void => undefined;
    const entered = new Promise<void>((resolve) => { requested = resolve; });
    const response = new Promise<Response>((resolve) => { respond = resolve; });
    fetchResponse = () => {
      requested();
      return response;
    };
    page = await PageSocket.open(wsUrl);
    requestStart(page);
    try {
      await entered;
      if (action === "Hang up") {
        page.send({ type: "command", id: "hang-up", name: "call.hangUp", args: {} });
        expect(await page.until((frame) => frame["commandId"] === "hang-up")).toMatchObject({ type: "ack" });
      } else {
        expect(await postSocketJson(requireSocket(server.socketPath), "/api/bridge/stop", { hangUp: true })).toMatchObject({
          body: { ok: true, outcome: "stopping" },
        });
        requestStart(page, "start-while-stopping");
        expect(await page.until((frame) => frame["commandId"] === "start-while-stopping")).toMatchObject({ type: "rejected", reason: "not-allowed-now" });
      }
    } finally {
      respond(Response.json({ error: { code: "model_not_found" } }, { status: 400 }));
    }
    const rejected = await page.until((frame) => frame["commandId"] === "start-1");
    await log.flush();
    expect(await startFailures()).toHaveLength(0);
    expect(terminal.filter((line) => line.includes("voice.start-failed"))).toHaveLength(0);
    expect(rejected).toMatchObject({ type: "rejected", reason: "not-allowed-now" });
  });

  it("keeps a masked key in a mid-call error away from the page and the log", async () => {
    refusal = null;
    page = await PageSocket.open(wsUrl);
    page.send({ type: "command", id: "start-1", name: "call.start", args: { bindingGeneration: null, sdpOffer: "v=0 offer" } });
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

  it.each([
    { kind: "recognized credential shapes", projectId: "proj_test_not_real_0123456789abcdef", apiKey: "sk-fake_0123456789abcdef" },
    { kind: "exact configured credentials", projectId: PROJECT_ID, apiKey: API_KEY },
  ])("redacts $kind from a sideband error in the page and logs", async ({ projectId, apiKey }) => {
    refusal = null;
    page = await PageSocket.open(wsUrl);
    page.send({ type: "command", id: "start-1", name: "call.start", args: { bindingGeneration: null, sdpOffer: "v=0 offer" } });
    await page.until((frame) => frame.type === "ack");
    sideband.emit({
      type: "error",
      event_id: "e-project",
      error: {
        type: "invalid_request_error",
        code: `refused_${projectId}: ${apiKey}`,
        message: `OpenAI project ${projectId} was refused for ${apiKey} (project ${projectId})`,
      },
      client_event_id: `answering ${apiKey} / ${projectId}`,
    });
    await page.until((frame) => frame.type === "event" && JSON.stringify(frame).includes("voice:"));
    await log.flush();

    const outputs = {
      frames: page.raw.join("\n"),
      file: await eventFiles(),
      terminal: terminal.join("\n"),
    };
    for (const [where, text] of Object.entries(outputs)) {
      expect(text, `${where} exposes the project ID`).not.toContain(projectId);
      expect(text, `${where} exposes the API key`).not.toContain(apiKey);
      expect(text, `${where} does not show redaction`).toContain("[redacted:openai-project]");
      expect(text, `${where} does not show redaction`).toContain("[redacted:openai-key]");
    }
  });

  it("ends the call without exposing its unrecognized service close reason", async () => {
    refusal = null;
    page = await PageSocket.open(wsUrl);
    page.send({ type: "command", id: "start-1", name: "call.start", args: { bindingGeneration: null, sdpOffer: "v=0 offer" } });
    const { rev: startRev } = await page.until((frame) => frame.type === "ack");

    const close = { type: "session.closed", event_id: "e-close", reason: `Refused ${API_KEY} for ${PROJECT_ID}` };
    sideband.emit(close as unknown as ConnectServerEvent);
    // The call turns live once its answer is written, so wait for the state that follows the close.
    const ended = await page.until((frame) =>
      frame.type === "state" && typeof frame["rev"] === "number" && typeof startRev === "number" && frame["rev"] > startRev
        && (frame["state"] as { call: { phase: string } }).call.phase === "idle",
    );
    expect(ended).toMatchObject({ state: { call: { phase: "idle" } } });
    await log.flush();

    const file = await eventFiles();
    expect(file).toContain('"kind":"voice.closed"');
    expect(file).toContain('"data":{"reason":"unknown"}');
    for (const text of [file, terminal.join("\n"), page.raw.join("\n")]) {
      expect(text).not.toContain(API_KEY);
      expect(text).not.toContain(PROJECT_ID);
    }
  });

  it("redacts configured credentials from the sideband's close reason before logging it", async () => {
    refusal = null;
    page = await PageSocket.open(wsUrl);
    page.send({ type: "command", id: "start-1", name: "call.start", args: { bindingGeneration: null, sdpOffer: "v=0 offer" } });
    await page.until((frame) => frame.type === "ack");

    sideband.disconnect({ code: 1011, reason: `Refused ${API_KEY} for ${PROJECT_ID}`, unsent: 0 });
    await log.flush();

    const file = await eventFiles();
    expect(file).not.toContain(API_KEY);
    expect(file).not.toContain(PROJECT_ID);
    expect(file).toContain("[redacted:openai-key]");
  });
});
