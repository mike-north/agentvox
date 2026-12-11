/**
 * The reply token on the assembled bridge, through its real routes: one token per call, minted
 * when the call becomes live and retired at hang-up, replacement and a bind to another session (a
 * bind to the same session keeps it); its public number in the plugin's polled state; every `say` checked
 * in the spec's order (session filter, no live call, token, then the voice handoff); a refusal
 * answered with HTTP 403 and the shared text; `POST /api/reply-token` answering only the bound
 * session while a call is live; and the token kept out of surface state, the event log and the
 * voice model.
 * @see ../../../docs/superpowers/specs/2026-11-09-reply-token.md
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConnectClientEvent, ConnectServerEvent } from "openai/resources/live/sideband/sideband";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SAY_PATH, SAY_REFUSAL_HTTP_STATUS, SAY_RESULT_TEXT, SAY_TOKEN_REFUSED_OUTCOME, type BridgeState } from "@agtvox/contracts";
import { DEFAULT_CONFIG } from "../src/config.js";
import { renderCallStartRow } from "../src/claude/envelope.js";
import type { SidebandEvents, SidebandLike } from "../src/openai/live-session.js";
import type { EmitInput, EventKind } from "../src/observability/events.js";
import { createVoiceToolsServer } from "../src/mcp/voice-tools.js";
import { socketFetch } from "../src/socket-http.js";
import { AgentVoxServer } from "../src/server.js";
import { postJson, postSocketJson, requireSocket, startCall } from "./http/helpers.js";
import { privateHome } from "./support/private-home.js";

/** A sideband the test drives: it records what the bridge sends and lets the test close it. */
class ScriptedSideband implements SidebandLike {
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
    this.isOpen = false;
    for (const l of this.#listeners.get("close") ?? []) l();
  }

  emit(event: ConnectServerEvent): void {
    for (const l of this.#listeners.get("event") ?? []) (l as (e: ConnectServerEvent) => void)(event);
  }
}

const BOUND = "sess-bound-1";
/** Obviously fake tokens of the real shape, one per call in mint order. */
const tokenNo = (n: number): string => `vrt_${String(n).padStart(32, "T")}`;

let dir: string;
let bridgeHome: string;
let inbox: NetServer;
let socketPath: string;
let server: AgentVoxServer;
let baseUrl: string;
let sidebands: ScriptedSideband[];
let events: EmitInput<EventKind>[];
let minted: number;
/** When set, OpenAI's session creation fails, as a refused key or a network error would. */
let failCreate: boolean;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "agentvox-token-"));
  socketPath = join(dir, "4242.sock");
  inbox = createServer((socket) => {
    socket.on("error", () => undefined);
    socket.on("data", () => {
      socket.end();
    });
  });
  await new Promise<void>((ready) => inbox.listen(socketPath, ready));
  sidebands = [];
  events = [];
  minted = 0;
  failCreate = false;
  bridgeHome = privateHome();
  server = new AgentVoxServer({
    home: bridgeHome,
    config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "test-key-not-real", openaiProjectId: "p" },
    publicDir: dir,
    emit: (event) => {
      events.push(event);
    },
    mintReplyToken: () => tokenNo(++minted),
    presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
    liveSessionDeps: {
      createSession: () =>
        failCreate
          ? Promise.reject(new Error("creation refused"))
          : Promise.resolve({ session: { id: `live_${String(sidebands.length + 1)}` }, transport: { type: "webrtc", sdp: "v=0 answer" } }),
      connect: () => {
        const sideband = new ScriptedSideband();
        sidebands.push(sideband);
        return sideband;
      },
    },
  });
  bind(BOUND);
  baseUrl = `http://127.0.0.1:${String(await server.listen())}`;
});

afterEach(async () => {
  await server.close();
  await new Promise<void>((done) => inbox.close(() => { done(); }));
  await rm(dir, { recursive: true, force: true });
});

function bind(sessionId: string | null): void {
  server.bindSession({ sessionId, socketPath, token: null, label: "proj", cwd: "/x/proj", interrupt: { kind: "none" } });
}

/** Starts a call and reports its sideband ready, as the page and GPT-Live would. */
async function call(): Promise<ScriptedSideband> {
  await startCall(baseUrl, { clientId: "tab-1" });
  const sideband = sidebands.at(-1);
  if (sideband === undefined) throw new Error("no sideband attached");
  sideband.emit({ type: "session.started", event_id: "e0", session: { id: "live" } } as ConnectServerEvent);
  return sideband;
}

function say(body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
  return postJson(`${baseUrl}/api/tools/say`, { sessionId: BOUND, ...body });
}

/** What the bridge handed `sideband` to speak (commentary appends). */
function spoken(sideband: ScriptedSideband): string[] {
  return sideband.sent.flatMap((e) => (e.type === "session.commentary.append" ? [String((e as { content: unknown }).content)] : []));
}

/**
 * A trace of a token long enough to matter: `vrt_` (or `vrt%5F`) and 8 or more token characters.
 * Cutting a token anywhere past its eighth character still gives most of it away.
 */
const TOKEN_TRACE = /vrt(?:_|%5[Ff])[A-Za-z0-9_-]{8,}/u;

/** Ordinary shapes of a Bash command that carries the token, each as Claude might write it. */
const COMMAND_SHAPES: readonly (readonly [string, string])[] = [
  ["plain `vox say`", `vox say --reply-token ${tokenNo(1)} "Tests pass."`],
  ["`vox say` continued onto a second line", `vox say \\\n  --reply-token ${tokenNo(1)} "Tests pass."`],
  ["`vox say` after `cd … &&`", `cd /x/proj && vox say --reply-token ${tokenNo(1)} "Tests pass."`],
  ["`vox say` under `env`", `env vox say --reply-token ${tokenNo(1)} "Tests pass."`],
  ["`vox say` with `VOX_PORT` set", `VOX_PORT=7471 vox say --reply-token ${tokenNo(1)} "Tests pass."`],
  [
    "`curl -d` JSON body",
    `curl -d '{"replyToken":"${tokenNo(1)}","sessionId":"${BOUND}","text":"Tests pass."}' "$VOX_URL/api/tools/say"`,
  ],
  ["query string with the underscore URL-encoded", `curl -s "$VOX_URL/api/tools/say?replyToken=${tokenNo(1).replace("_", "%5F")}"`],
];

/** Commentary and instructions appends the bridge sent `sideband`, oldest first. */
function appended(sideband: ScriptedSideband): string[] {
  return sideband.sent.flatMap((e) =>
    e.type === "session.commentary.append" || e.type === "session.instructions.append" || e.type === "session.thinking.append"
      ? [String((e as { content: unknown }).content)]
      : [],
  );
}

/** Waits up to two seconds for `done`. */
async function until(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!done() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
}

/**
 * Speaks request `id` in the call on `sideband` and has the bound session's plugin claim it and
 * take it up, as GPT-Live, the plugin and the UserPromptSubmit hook would: tool steps after this
 * are reported to the voice model as progress on it.
 */
async function takeUpSpokenRequest(sideband: ScriptedSideband, id: string): Promise<void> {
  const claim = async (): Promise<{ text: string } | null> =>
    ((await postSocketJson(requireSocket(server.socketPath), "/api/requests/claim", { sessionId: BOUND })).body as { request: { text: string } | null }).request;
  expect(await claim()).toBeNull();
  sideband.emit({ type: "session.input_transcript.delta", event_id: `in_${id}`, delta: "run the tests", start_ms: 100, end_ms: 600 });
  sideband.emit({
    type: "session.delegation.created",
    event_id: `ev_${id}`,
    offset_ms: 700,
    delegation: { id, target: "client", type: "delegation" },
  });
  let request: { text: string } | null = null;
  for (let i = 0; i < 200 && request === null; i++) {
    request = await claim();
    if (request === null) await new Promise((r) => setTimeout(r, 10));
  }
  if (request === null) throw new Error(`request ${id} was never offered`);
  await postJson(`${baseUrl}/hooks/user-prompt-submit`, { session_id: BOUND, prompt: request.text });
}

const REFUSED = { status: 403, body: { ok: false, outcome: "reply-token-refused", error: SAY_RESULT_TEXT[SAY_TOKEN_REFUSED_OUTCOME] } };

describe("a say needs the live call's reply token", () => {
  it("speaks a say carrying the call's token, any number of times", async () => {
    const sideband = await call();
    expect(await say({ text: "Tests pass.", replyToken: tokenNo(1) })).toEqual({ status: 200, body: { ok: true, outcome: "sent" } });
    expect(await say({ text: "Lint is clean.", replyToken: tokenNo(1) })).toEqual({ status: 200, body: { ok: true, outcome: "sent" } });
    expect(spoken(sideband)).toEqual(["Tests pass.", "Lint is clean."]);
  });

  it("refuses a say with no token, or a wrong one, with a 403 and the shared text, and speaks nothing", async () => {
    const sideband = await call();
    expect(await say({ text: "No token." })).toEqual(REFUSED);
    expect(await say({ text: "Wrong token.", replyToken: tokenNo(99) })).toEqual(REFUSED);
    expect(await say({ text: "Not a token.", replyToken: "hello" })).toEqual(REFUSED);
    expect(spoken(sideband)).toEqual([]);
  });

  it("uses the shared token refusal on the private say route and the real MCP tool", async () => {
    const sideband = await call();
    const outcome = SAY_TOKEN_REFUSED_OUTCOME;
    const message = SAY_RESULT_TEXT[outcome];
    expect.soft(await postSocketJson(requireSocket(server.socketPath), SAY_PATH, {
      sessionId: BOUND,
      text: "No token.",
    })).toEqual({
      status: SAY_REFUSAL_HTTP_STATUS[outcome],
      body: { ok: false, outcome, error: message },
    });

    const port = Number(new URL(baseUrl).port);
    const mcp = createVoiceToolsServer({ port, sessionId: BOUND }, socketFetch(port, bridgeHome));
    const client = new Client({ name: "reply-token-test", version: "0.0.0" });
    const [host, tool] = InMemoryTransport.createLinkedPair();
    try {
      await mcp.connect(tool);
      await client.connect(host);
      expect.soft(await client.callTool({ name: "say", arguments: { text: "Still no token." } })).toEqual({
        isError: false,
        content: [{ type: "text", text: message }],
      });
      expect(spoken(sideband)).toEqual([]);
      expect(events.filter((event) => event.kind === "request.notice-issued").map((event) => event.data)).toEqual([
        { reason: "reply-token-refused" },
        { reason: "reply-token-refused" },
      ]);
    } finally {
      await client.close();
      await mcp.close();
    }
  });

  it("filters by session first: another session's say is not-bound-session, token or not", async () => {
    await call();
    expect(await say({ sessionId: "sess-other", text: "Mine?" })).toEqual({
      status: 200,
      body: { ok: true, outcome: "not-bound-session" },
    });
  });

  it("answers no-live-call before checking the token when no call is up", async () => {
    expect(await say({ text: "Anyone there?" })).toEqual({ status: 200, body: { ok: true, outcome: "no-live-call" } });
  });

  it("retires the token at hang-up: the old one reads no-live-call, then is refused in the next call", async () => {
    const first = await call();
    first.close();
    expect(await say({ text: "After hang-up.", replyToken: tokenNo(1) })).toEqual({
      status: 200,
      body: { ok: true, outcome: "no-live-call" },
    });
    const second = await call();
    expect(await say({ text: "Old token.", replyToken: tokenNo(1) })).toEqual(REFUSED);
    expect(await say({ text: "New token.", replyToken: tokenNo(2) })).toEqual({ status: 200, body: { ok: true, outcome: "sent" } });
    expect(spoken(second)).toEqual(["New token."]);
  });

  it("gives a replacing call a new token and refuses the replaced call's", async () => {
    await call();
    const replacing = await call();
    expect(await say({ text: "Old.", replyToken: tokenNo(1) })).toEqual(REFUSED);
    expect(await say({ text: "New.", replyToken: tokenNo(2) })).toEqual({ status: 200, body: { ok: true, outcome: "sent" } });
    expect(spoken(replacing)).toEqual(["New."]);
  });

  it("retires the token on a re-bind and gives the still-live call a fresh one for the new session", async () => {
    await call();
    bind("sess-bound-2");
    expect(await say({ sessionId: "sess-bound-2", text: "Old.", replyToken: tokenNo(1) })).toEqual(REFUSED);
    expect(await say({ sessionId: "sess-bound-2", text: "New.", replyToken: tokenNo(2) })).toEqual({
      status: 200,
      body: { ok: true, outcome: "sent" },
    });
  });
});

/** The call as the bound session's plugin polls it, asking for the token's public number. */
async function polledCall(): Promise<BridgeState["call"]> {
  const res = await fetch(`${baseUrl}/api/surface/snapshot?host=claude-code&role=control&surfaceId=band-1`, {
    headers: { "x-agentvox-token-generation": "1" },
  });
  return ((await res.json()) as { state: BridgeState }).state.call;
}

function tokenAnswer(): Promise<{ status: number; body: unknown }> {
  return postSocketJson(requireSocket(server.socketPath), "/api/reply-token", { sessionId: BOUND });
}

const SENT = { status: 200, body: { ok: true, outcome: "sent" } };

describe("the token's public number, which tells the plugin a new token is owed", () => {
  it("counts each token minted, and is sent only to a client that asks for it", async () => {
    expect((await polledCall()).tokenGeneration).toBe(0);
    await call();
    expect(await polledCall()).toEqual({ phase: "live", media: "laptop", placement: null, tokenGeneration: 1 });
    const plain = await fetch(`${baseUrl}/api/surface/snapshot?host=claude-code&role=control&surfaceId=band-2`);
    expect(((await plain.json()) as { state: BridgeState }).state.call).toEqual({ phase: "live", media: "laptop", placement: null });
  });

  // Regression: a call replaced in place stayed "live" to every poll, so the plugin never fetched
  // the replacing call's token and Claude's replies were refused until the next spoken request.
  it("changes when a call replaces the live one, though the call never stops being live", async () => {
    await call();
    await startCall(baseUrl, { clientId: "tab-2" });
    expect(await polledCall()).toMatchObject({ phase: "live", tokenGeneration: 2 });
    expect(await tokenAnswer()).toEqual({ status: 200, body: { token: tokenNo(2), handoff: renderCallStartRow(tokenNo(2)) } });
  });

  // Regression: the phone taking over the laptop's call is a replacement too.
  it("changes when the phone takes the call over from the laptop, and the phone's token speaks", async () => {
    await call();
    await server.createVoiceSession({ sdpOffer: "v=0 phone-offer\r\n", clientId: "mailbox:phone-1", userName: null });
    expect(await polledCall()).toEqual({ phase: "live", media: "phone", placement: null, tokenGeneration: 2 });
    expect(await tokenAnswer()).toEqual({ status: 200, body: { token: tokenNo(2), handoff: renderCallStartRow(tokenNo(2)) } });
    expect(await say({ text: "Still on the laptop's token.", replyToken: tokenNo(1) })).toEqual(REFUSED);
    expect(await say({ text: "Tests pass.", replyToken: tokenNo(2) })).toEqual(SENT);
  });

  it("changes when the bridge is bound to another session during the call", async () => {
    await call();
    bind("sess-bound-2");
    expect((await polledCall()).tokenGeneration).toBe(2);
  });

  // Regression: binding the same session again during a call re-minted its token, which the plugin
  // could not see (nothing in state changed), so every reply after it was refused.
  it("keeps the token when the same session is bound again: its conversation already holds it", async () => {
    await call();
    bind(BOUND);
    expect((await polledCall()).tokenGeneration).toBe(1);
    expect(await tokenAnswer()).toEqual({ status: 200, body: { token: tokenNo(1), handoff: renderCallStartRow(tokenNo(1)) } });
    expect(await say({ text: "Tests pass.", replyToken: tokenNo(1) })).toEqual(SENT);
  });

  // Two binds whose session id is unknown may be two different conversations, so the second must
  // not inherit the first's token: only a known, equal id is the same session.
  it("re-mints when a session of unknown id is bound twice during the call", async () => {
    bind(null);
    await call();
    expect((await polledCall()).tokenGeneration).toBe(1);
    bind(null);
    expect((await polledCall()).tokenGeneration).toBe(2);
  });
});

describe("POST /api/reply-token", () => {
  it("answers the bound session with the live call's token and its call-start row", async () => {
    await call();
    expect(await postSocketJson(requireSocket(server.socketPath), "/api/reply-token", { sessionId: BOUND })).toEqual({
      status: 200,
      body: { token: tokenNo(1), handoff: renderCallStartRow(tokenNo(1)) },
    });
  });

  it("answers nulls to another session, and to the bound one while no call is live", async () => {
    const nulls = { status: 200, body: { token: null, handoff: null } };
    expect(await postSocketJson(requireSocket(server.socketPath), "/api/reply-token", { sessionId: BOUND })).toEqual(nulls);
    await call();
    expect(await postSocketJson(requireSocket(server.socketPath), "/api/reply-token", { sessionId: "sess-other" })).toEqual(nulls);
  });

  it("answers nulls once the call has hung up", async () => {
    // A retired token must not stay readable after its call: the next call only overwrites it.
    const sideband = await call();
    sideband.close();
    expect(await postSocketJson(requireSocket(server.socketPath), "/api/reply-token", { sessionId: BOUND })).toEqual({
      status: 200,
      body: { token: null, handoff: null },
    });
  });

  it("answers nulls when a replacing call fails to start after the old one closed", async () => {
    await call();
    failCreate = true;
    await startCall(baseUrl, { clientId: "tab-1" });
    expect(await postSocketJson(requireSocket(server.socketPath), "/api/reply-token", { sessionId: BOUND })).toEqual({
      status: 200,
      body: { token: null, handoff: null },
    });
  });

  it("refuses a request without a session id", async () => {
    expect((await postSocketJson(requireSocket(server.socketPath), "/api/reply-token", {})).status).toBe(400);
  });
});

describe("the token stays where it belongs", () => {
  it("never reaches the voice model, the event log or surface state", async () => {
    const sideband = await call();
    await say({ text: "Done.", replyToken: tokenNo(1) });
    await say({ text: "Refused." });
    await postSocketJson(requireSocket(server.socketPath), "/api/reply-token", { sessionId: BOUND });
    const snapshot = await fetch(`${baseUrl}/api/surface/snapshot?host=cli&role=launcher&surfaceId=diagnostic`).then((r) => r.text());
    expect(JSON.stringify(sideband.sent)).not.toContain("vrt_");
    expect(JSON.stringify(events)).not.toContain("vrt_");
    expect(snapshot).not.toContain("vrt_");
  });

  // Regression: a user on CLI orchestration who has not allowed `vox say` is asked about each
  // say's Bash call, and the bridge put the command, token and all, in the question and the
  // instructions it sent the voice model. Then, the bridge masked only after cutting the command to
  // one short line, so any command whose token ran past the cut left most of it behind. Every shape
  // here is one Claude writes; each runs the token past the cut but the first.
  describe.each(COMMAND_SHAPES)("in a %s", (_shape, command) => {
    it("is masked in what the voice model is told about a permission for it", async () => {
      const sideband = await call();
      const held = postJson(`${baseUrl}/hooks/permission-request`, {
        session_id: BOUND,
        hook_event_name: "PermissionRequest",
        tool_name: "Bash",
        tool_input: { command },
      });
      await until(() => appended(sideband).some((text) => text.includes("Claude wants to")));
      expect(appended(sideband).filter((text) => text.includes("Claude wants to run")).length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(sideband.sent)).not.toMatch(TOKEN_TRACE);
      sideband.close();
      await held;
    });

    it("is masked in the progress step the voice model is given after it runs", async () => {
      const sideband = await call();
      await takeUpSpokenRequest(sideband, "d_step");
      sideband.sent.length = 0;
      await postJson(`${baseUrl}/hooks/post-tool-use`, { session_id: BOUND, tool_name: "Bash", tool_input: { command } });
      expect(appended(sideband).some((text) => text.includes("Claude ran"))).toBe(true);
      expect(JSON.stringify(sideband.sent)).not.toMatch(TOKEN_TRACE);
    });
  });
});
