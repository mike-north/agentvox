/**
 * A reply held behind a permission question when the call dropped, on the assembled bridge: a real
 * {@link AgentVoxServer} bound to a session, with only OpenAI's network replaced. A permission
 * question waits for the user's spoken answer, Claude's reply goes through the real `say` route
 * and is held, the call then drops, and the test reads what the route answered and what the next
 * call's voice model is sent.
 *
 * The requirement, written by hand: the held reply's answer to Claude stays the held outcome, whose
 * text says a drop may still lead to an offer on the next call; a drop keeps the reply, which the
 * next call offers once, opening with the drop framing; a hang-up keeps nothing.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations ("mark a spoken message as delivered only after checking its playback")
 */
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConnectClientEvent } from "openai/resources/live/sideband/sideband";
import { SAY_RESULT_TEXT } from "@agtvox/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { SURFACE_COMMANDS_PATH } from "../../src/http/commands-api.js";
import type { SidebandEvents, SidebandLike } from "../../src/openai/live-session.js";
import { DROPPED_REPLY_PHRASES } from "../../src/openai/prompt.js";
import { AgentVoxServer } from "../../src/server.js";
import { socketFetch } from "../../src/socket-http.js";
import { privateHome } from "../support/private-home.js";
import { postJson, startCall, TEST_REPLY_TOKEN } from "./helpers.js";

/** A sideband the test drives: it records what the bridge sends, starts the session and drops it. */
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
    for (const l of this.#listeners.get("close") ?? []) (l as (c: { code: number; reason: string; unsent: number }) => void)({ code: 1000, reason: "", unsent: 0 });
  }

  emit(event: unknown): void {
    for (const l of this.#listeners.get("event") ?? []) (l as (e: unknown) => void)(event);
  }

  start(): void {
    this.emit({ type: "session.started", event_id: "e0", session: { id: "live_started" } });
  }

  /** The service closes the session without anyone asking: the connection was lost. */
  drop(): void {
    this.emit({ type: "session.closed", reason: "connection_lost" });
  }

  commentary(): string[] {
    return this.sent.flatMap((e) => (e.type === "session.commentary.append" ? [e.content] : []));
  }
}

const BOUND_SESSION = "sess-bound-1";
const REPLY = "The parser is fixed, and its tests pass.";

let dir: string;
let inbox: NetServer;
let server: AgentVoxServer;
let baseUrl: string;
let home: string;
let sidebands: ScriptedSideband[];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "agentvox-held-drop-"));
  const socketPath = join(dir, "4242.sock");
  inbox = createServer((socket) => {
    socket.on("error", () => undefined);
    socket.on("data", () => {
      socket.end();
    });
  });
  await new Promise<void>((ready) => inbox.listen(socketPath, ready));
  sidebands = [];
  server = new AgentVoxServer({
    mintReplyToken: () => TEST_REPLY_TOKEN,
    config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "test-key-not-real", openaiProjectId: "p" },
    publicDir: dir,
    home: (home = privateHome()),
    presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) } },
    liveSessionDeps: {
      createSession: () => Promise.resolve({ session: { id: "live_1" }, transport: { type: "webrtc", sdp: "v=0 answer" } }),
      connect: () => {
        const sideband = new ScriptedSideband();
        sidebands.push(sideband);
        return sideband;
      },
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

async function callStarted(clientId: string): Promise<ScriptedSideband> {
  const before = sidebands.length;
  await startCall(baseUrl, { clientId });
  const sideband = sidebands[before];
  if (sideband === undefined) throw new Error("the call attached no sideband");
  sideband.start();
  return sideband;
}

/** A permission question the user has not yet answered; its hook stays open until the test ends. */
function permissionWaits(): void {
  void fetch(`${baseUrl}/hooks/permission-request`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ session_id: BOUND_SESSION, hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "ls" } }),
  }).catch(() => undefined);
}

/** Claude's reply through the real `say` route, as the bound session; resolves with the answer's outcome. */
async function claudeSays(text: string): Promise<unknown> {
  const res = await postJson(`${baseUrl}/api/tools/say`, { sessionId: BOUND_SESSION, replyToken: TEST_REPLY_TOKEN, text });
  return (res.body as { outcome?: unknown }).outcome;
}

async function heldBehindQuestion(): Promise<ScriptedSideband> {
  const first = await callStarted("tab-1");
  permissionWaits();
  // A held hook has no response yet; the surface state tells us when the question is registered.
  await expect.poll(async () => {
    const res = await fetch(`${baseUrl}/api/surface/snapshot?host=cli&role=launcher&surfaceId=test`);
    const snapshot = (await res.json()) as { state: { permission: { toolName: string } | null } };
    return snapshot.state.permission?.toolName;
  }, { message: "permission question was not registered", interval: 10, timeout: 3000 }).toBe("Bash");
  expect(await claudeSays(REPLY)).toBe("held-for-permission");
  return first;
}

/**
 * The notices the bridge holds for the bound session, collected once as its plugin's poll does:
 * over the private socket, the only listener that hands notices out.
 */
async function notices(): Promise<unknown> {
  const query = new URLSearchParams({ host: "claude-code", role: "control", surfaceId: "notice-band" });
  const get = socketFetch(Number(new URL(baseUrl).port), home);
  const res = await get(`${baseUrl}/api/surface/snapshot?${query.toString()}`, { headers: { "x-agentvox-session-id": BOUND_SESSION } });
  return ((await res.json()) as Record<string, unknown>)["notices"];
}

async function hangUp(): Promise<void> {
  const res = await postJson(`${baseUrl}${SURFACE_COMMANDS_PATH}`, {
    surface: { host: "page", role: "media", id: "tab-1" },
    command: { type: "command", id: "hang-up-1", name: "call.hangUp", args: {} },
  });
  expect(res.status).toBe(200);
}

describe("the notice for a reply a dropped call kept for the next one (bug: it read Not spoken, no-live-call)", () => {
  // Spec: a drop keeps the reply, so the user is told it may be offered; every other ending keeps
  // nothing, so a held reply that one drops reads no-live-call as before.
  it("tells the session the reply may be offered on the next call, when a held reply is kept by a drop", async () => {
    const first = await heldBehindQuestion();
    expect(await notices()).toBeUndefined();
    first.drop();
    expect(await notices()).toEqual([{ sessionId: BOUND_SESSION, text: REPLY, outcome: "kept-for-next-call" }]);
    expect(await notices()).toBeUndefined();
  });

  it("tells the session so for a reply sent to the call and left unheard by a drop, after its sent notice", async () => {
    const first = await callStarted("tab-1");
    expect(await claudeSays(REPLY)).toBe("sent");
    expect(await notices()).toEqual([{ sessionId: BOUND_SESSION, text: REPLY, outcome: "sent" }]);
    first.drop();
    expect(await notices()).toEqual([{ sessionId: BOUND_SESSION, text: REPLY, outcome: "kept-for-next-call" }]);
  });

  it("gives the kept reply the kept notice and an earlier held reply no-live-call, one notice each", async () => {
    const first = await heldBehindQuestion();
    expect(await claudeSays("A second held reply.")).toBe("held-for-permission");
    first.drop();
    const shown = (await notices()) as { text: string; outcome: string; sessionId: string }[];
    expect(shown).toHaveLength(2);
    expect(shown).toEqual(
      expect.arrayContaining([
        { sessionId: BOUND_SESSION, text: REPLY, outcome: "no-live-call" },
        { sessionId: BOUND_SESSION, text: "A second held reply.", outcome: "kept-for-next-call" },
      ]),
    );
  });

  it("keeps no-live-call for a held reply a hang-up drops", async () => {
    await heldBehindQuestion();
    await hangUp();
    expect(await notices()).toEqual([{ sessionId: BOUND_SESSION, text: REPLY, outcome: "no-live-call" }]);
  });

  it("gives no kept notice for a reply sent to the call and left unheard by a hang-up", async () => {
    await callStarted("tab-1");
    expect(await claudeSays(REPLY)).toBe("sent");
    await notices();
    await hangUp();
    expect(await notices()).toBeUndefined();
  });
});

describe("a reply held behind a permission question when the call ended", () => {
  it("is answered with the held outcome, whose text promises only what can hold", () => {
    // Held-for-permission is all Claude is told, since the answer is given when the reply is held.
    expect(SAY_RESULT_TEXT["held-for-permission"]).toContain("may be offered on the user's next call");
  });

  it("is offered once on the next call, framed as left by the drop, when the call dropped (bug: it was dropped unheard)", async () => {
    const first = await heldBehindQuestion();
    expect(first.commentary().filter((c) => c.includes(REPLY))).toEqual([]);
    first.drop();
    const offered = (await callStarted("tab-2")).commentary();
    const dropFramed = offered.filter((c) => c.startsWith(DROPPED_REPLY_PHRASES.opening));
    expect(dropFramed).toHaveLength(1);
    expect(dropFramed[0]?.endsWith(`Claude's result: ${REPLY}`)).toBe(true);
  });

  it("is not offered when the call was hung up", async () => {
    const first = await heldBehindQuestion();
    const hungUp = await postJson(`${baseUrl}${SURFACE_COMMANDS_PATH}`, {
      surface: { host: "page", role: "media", id: "tab-1" },
      command: { type: "command", id: "hang-up-1", name: "call.hangUp", args: {} },
    });
    expect(hungUp.status).toBe(200);
    expect(first.isOpen).toBe(false);
    const offered = (await callStarted("tab-2")).commentary();
    expect(offered.filter((c) => c.includes(REPLY))).toEqual([]);
  });
});
