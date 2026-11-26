/**
 * Regression coverage for credentials echoed by OpenAI error events. Secrets stay on the laptop,
 * so no part of an API key or project ID may reach a surface, the event file or the terminal. The
 * tests use the assembled server on loopback, a real page socket, the real event log (with terminal
 * lines formatted as the CLI prints them), and OpenAI's own error class for a refused key; every
 * credential fixture is obviously fake.
 *
 * @see ../../../../AGENTS.md ("Secrets stay on the laptop")
 * @see https://platform.openai.com/docs/guides/error-codes
 */
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APIError } from "openai";
import type { ConnectClientEvent, ConnectServerEvent } from "openai/resources/live/sideband/sideband";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { SURFACE_SOCKET_PATH } from "../../src/http/surface-socket.js";
import { EventLog, humanLine, newRunId } from "../../src/observability/event-log.js";
import type { SidebandClose, SidebandEvents, SidebandLike } from "../../src/openai/live-session.js";
import { AgentVoxServer } from "../../src/server.js";
import { privateHome } from "../support/private-home.js";

/** The masked key OpenAI's 401 echoes; its head and tail are part of a real key. */
const MASKED_KEY = "sk-...abcd";
/** The same refusal as OpenAI words it, with the masked key in the middle. */
const OPENAI_401_TEXT = `Incorrect API key provided: ${MASKED_KEY}. You can find your API key at https://platform.openai.com/account/api-keys.`;
/** A fake configured project ID distinctive enough to detect in every error sink. */
const PROJECT_ID = "fake-configured-project.0123456789abcdef";
const API_KEY = "fake-configured-key+0123456789abcdef";
/** Anything that would show a piece of the key, or OpenAI's own words. */
const LEAKS = [/sk-/, /abcd/, /Incorrect API key/];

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
let refuseKey: boolean;
let page: PageSocket | null;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "agentvox-openai-error-"));
  terminal = [];
  log = new EventLog({ dir: join(dir, "events"), run: newRunId(), sinks: [(e) => terminal.push(humanLine(e))] });
  sideband = new FakeSideband();
  refuseKey = true;
  page = null;
  server = new AgentVoxServer({
    config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: API_KEY, openaiProjectId: PROJECT_ID },
    publicDir: dir,
    home: privateHome(),
    emit: log.emit,
    presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) } },
    liveSessionDeps: {
      createSession: () =>
        refuseKey
          ? Promise.reject(APIError.generate(401, { error: { message: OPENAI_401_TEXT, type: "invalid_request_error", code: "invalid_api_key" } }, undefined, new Headers()))
          : Promise.resolve({ session: { id: "live_1" }, transport: { type: "webrtc", sdp: "v=0 answer" } }),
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

/** Asserts that no frame, file line or terminal line shows any part of the key or OpenAI's text. */
async function expectNoLeak(): Promise<void> {
  await log.flush();
  const everything = { frames: page?.raw.join("\n") ?? "", file: await eventFiles(), terminal: terminal.join("\n") };
  for (const [where, text] of Object.entries(everything)) {
    for (const leak of LEAKS) expect(text, `${where} shows ${String(leak)}`).not.toMatch(leak);
  }
}

describe("OpenAI's error text never reaches a surface or a log (401 echo of a masked key)", () => {
  it("answers a start refused with 401 in our own words, naming the setting to check", async () => {
    page = await PageSocket.open(wsUrl);
    page.send({ type: "command", id: "start-1", name: "call.start", args: { sdpOffer: "v=0 offer" } });
    const rejected = await page.until((frame) => frame.type === "rejected");
    expect(rejected).toMatchObject({
      reason: "failed",
      message: "The OpenAI key was refused (401): check OPENAI_API_KEY in .env, then press Call again.",
    });
    await expectNoLeak();
    // The log still says what happened: the status, without OpenAI's words.
    expect(await eventFiles()).toMatch(/"kind":"voice\.start-failed"[^\n]*"data":\{"status":401\}/);
  });

  it("keeps a masked key in a mid-call error away from the page and the log", async () => {
    refuseKey = false;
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

  it.each([
    { kind: "recognized credential shapes", projectId: "proj_test_not_real_0123456789abcdef", apiKey: "sk-fake_0123456789abcdef" },
    { kind: "exact configured credentials", projectId: PROJECT_ID, apiKey: API_KEY },
  ])("redacts $kind from a sideband error in the page and logs", async ({ projectId, apiKey }) => {
    refuseKey = false;
    page = await PageSocket.open(wsUrl);
    page.send({ type: "command", id: "start-1", name: "call.start", args: { sdpOffer: "v=0 offer" } });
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

  it("keeps an unrecognized session close reason out of diagnostics and still ends the call", async () => {
    refuseKey = false;
    page = await PageSocket.open(wsUrl);
    page.send({ type: "command", id: "start-1", name: "call.start", args: { sdpOffer: "v=0 offer" } });
    const { rev: startRev } = await page.until((frame) => frame.type === "ack");

    sideband.emit({
      type: "session.closed",
      event_id: "e-close",
      reason: `Refused ${API_KEY} for ${PROJECT_ID}`,
    } as unknown as ConnectServerEvent);
    const ended = await page.until((frame) =>
      frame.type === "state" && typeof frame["rev"] === "number" && typeof startRev === "number" && frame["rev"] > startRev,
    );
    expect(ended).toMatchObject({ state: { call: { phase: "idle" } } });
    await log.flush();

    const file = await eventFiles();
    expect(file).toContain('"reason":"unknown"');
    expect(file.includes(API_KEY)).toBe(false);
    expect(file.includes(PROJECT_ID)).toBe(false);
    expect(terminal.some((line) => line.includes(API_KEY))).toBe(false);
    expect(terminal.some((line) => line.includes(PROJECT_ID))).toBe(false);
  });

  it("redacts configured credentials from the sideband's close reason before logging it", async () => {
    refuseKey = false;
    page = await PageSocket.open(wsUrl);
    page.send({ type: "command", id: "start-1", name: "call.start", args: { sdpOffer: "v=0 offer" } });
    await page.until((frame) => frame.type === "ack");

    sideband.disconnect({ code: 1011, reason: `Refused ${API_KEY} for ${PROJECT_ID}`, unsent: 0 });
    await log.flush();

    const file = await eventFiles();
    expect(file).not.toContain(API_KEY);
    expect(file).not.toContain(PROJECT_ID);
    expect(file).toContain('"closeReason":"Refused [redacted:openai-key] for [redacted:openai-project]"');
  });
});
