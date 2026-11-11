/**
 * A reply a dropped call left unheard, on the assembled bridge: a real {@link AgentVoxServer}
 * listening on loopback, with only OpenAI's network replaced. Claude's reply goes through the real
 * `say` route to the live call, the call then ends, and the test reads what the next call's voice
 * model is sent once its session has started.
 *
 * The requirement, written by hand: a reply the call dropped on before it was spoken is offered on
 * the next call, opening with the drop framing ("Before the call dropped"); a call that ended
 * because someone asked (a hang-up) keeps nothing, so the next call is sent no such reply.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations ("mark a spoken message as delivered only after checking its playback")
 * @see https://developers.openai.com/api/docs/guides/voice-webrtc?api=live (SDP exchange shape)
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConnectClientEvent } from "openai/resources/live/sideband/sideband";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { SURFACE_COMMANDS_PATH } from "../../src/http/commands-api.js";
import type { LiveSessionDeps, SidebandClose, SidebandEvents, SidebandLike } from "../../src/openai/live-session.js";
import type { EmitInput, EventKind } from "../../src/observability/events.js";
import { DROPPED_REPLY_OPENING } from "../../src/openai/prompt.js";
import { AgentVoxServer } from "../../src/server.js";
import { privateHome } from "../support/private-home.js";
import { postJson, startCall, TEST_REPLY_TOKEN } from "./helpers.js";

/** A sideband the test drives: it starts the session, drops it, and closes when asked to. */
class ScriptedSideband implements SidebandLike {
  readonly #onClose: ((close: SidebandClose) => void)[] = [];
  readonly #messages: ((event: unknown) => void)[] = [];
  readonly sent: ConnectClientEvent[] = [];
  isOpen = true;

  on<K extends keyof SidebandEvents>(event: K, listener: (...args: SidebandEvents[K]) => void): void {
    // Only the close and event channels matter here; TypeScript cannot narrow K across the generic index.
    const l: unknown = listener;
    if (event === "close") this.#onClose.push(l as (close: SidebandClose) => void);
    if (event === "event") this.#messages.push(l as (event: unknown) => void);
  }

  send(event: ConnectClientEvent): void {
    this.sent.push(event);
    if (event.type === "session.close") this.close();
  }

  close(): void {
    this.#lose({ code: 1000, reason: "", unsent: 0 });
  }

  /** Delivers `session.started`, as the service does once the session takes appends. */
  start(): void {
    for (const listener of this.#messages) listener({ type: "session.started", session: { id: "live_started" } });
  }

  /** The service closes the session without anyone asking: the connection was lost. */
  drop(): void {
    for (const listener of this.#messages) listener({ type: "session.closed", reason: "connection_lost" });
  }

  /** What the bridge sent to be spoken, in order. */
  commentary(): string[] {
    return this.sent.flatMap((e) => (e.type === "session.commentary.append" ? [e.content] : []));
  }

  #lose(close: SidebandClose): void {
    this.isOpen = false;
    for (const l of this.#onClose.splice(0)) l(close);
  }
}

const REPLY = "The parser is fixed, and its tests pass.";

let server: AgentVoxServer;
let baseUrl: string;
let sidebands: ScriptedSideband[];
let events: EmitInput<EventKind>[];

beforeEach(async () => {
  sidebands = [];
  events = [];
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
  server = new AgentVoxServer({
    mintReplyToken: () => TEST_REPLY_TOKEN,
    config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "test-key-not-real", openaiProjectId: "test-project" },
    publicDir: mkdtempSync(join(tmpdir(), "agentvox-public-")),
    home: privateHome(),
    liveSessionDeps: deps,
    emit: (event) => {
      events.push(event);
    },
    presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
  });
  baseUrl = `http://127.0.0.1:${String(await server.listen())}`;
});

afterEach(async () => {
  await server.close();
});

/** Starts a call from the page and its voice session, returning that call's sideband. */
async function callStarted(): Promise<ScriptedSideband> {
  const before = sidebands.length;
  await startCall(baseUrl, { clientId: "tab-1" });
  const sideband = sidebands[before];
  if (sideband === undefined) throw new Error("the call attached no sideband");
  sideband.start();
  return sideband;
}

/** Claude's reply reaches the live call through the real `say` route. */
async function claudeSays(text: string): Promise<void> {
  expect(await postJson(`${baseUrl}/api/tools/say`, { replyToken: TEST_REPLY_TOKEN, text })).toEqual({ status: 200, body: { ok: true, outcome: "sent" } });
}

describe("a reply the call ended on before it was spoken", () => {
  it("is offered on the next call when the call dropped, framed as left by the drop", async () => {
    const first = await callStarted();
    await claudeSays(REPLY);
    expect(first.commentary()).toEqual([REPLY]);
    first.drop();
    expect(events.filter((e) => e.kind === "request.reply-kept")).toHaveLength(1);

    const next = await callStarted();
    const offered = next.commentary();
    expect(offered).toHaveLength(1);
    expect(offered[0]?.startsWith(`${DROPPED_REPLY_OPENING}, Claude answered the user's request`)).toBe(true);
    expect(offered[0]?.endsWith(`Claude's result: ${REPLY}`)).toBe(true);
  });

  it("is not kept when the call was hung up, so the next call is not sent it (a requested close is no drop)", async () => {
    const first = await callStarted();
    await claudeSays(REPLY);
    const hungUp = await postJson(`${baseUrl}${SURFACE_COMMANDS_PATH}`, {
      surface: { host: "page", role: "media", id: "tab-1" },
      command: { type: "command", id: "hang-up-1", name: "call.hangUp", args: {} },
    });
    expect(hungUp.status).toBe(200);
    expect(first.isOpen).toBe(false);
    expect(events.filter((e) => e.kind === "request.reply-unheard").map((e) => e.data)).toEqual([{ why: "call-ended", reoffered: false }]);
    expect(events.filter((e) => e.kind === "request.reply-kept")).toEqual([]);

    const next = await callStarted();
    expect(next.commentary()).toEqual([]);
  });
});
