/**
 * Integration of spoken-request delivery through the assembled bridge: a real
 * {@link AgentVoxServer} on loopback, a scripted voice sideband standing in for GPT-Live, and a
 * Unix socket standing in for the bound session's inbox. It checks the one-path-per-request rule:
 * a session whose plugin is polling gets the request through `/api/requests/claim` and nothing on
 * its inbox socket; a session with no plugin polling gets it on the inbox socket and nothing to
 * claim. Either way the request's UserPromptSubmit confirms it and its Stop ends the delegation.
 * Claimed delivery remains under observation across retirement until lifecycle evidence proves
 * loss or makes the request eligible for a successor conversation.
 *
 * Design: docs/superpowers/specs/2026-11-02-idle-session-delivery.md.
 *
 * @see https://developers.openai.com/api/docs/guides/live-delegation (session.delegation.created)
 * @see https://code.claude.com/docs/en/hooks (UserPromptSubmit and Stop payloads)
 */
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConnectClientEvent, ConnectServerEvent } from "openai/resources/live/sideband/sideband";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as claudeAdapter from "../src/claude/adapter.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import type { LiveSessionDeps, SidebandEvents, SidebandLike } from "../src/openai/live-session.js";
import { AgentVoxServer } from "../src/server.js";
import { postJson, postSocketJson, requireSocket, startCall, TEST_REPLY_TOKEN } from "./http/helpers.js";
import type { BridgeState, SpokenRequest } from "@agtvox/contracts";
import { privateHome } from "./support/private-home.js";

const adapters: claudeAdapter.ClaudeCodeAdapter[] = [];
vi.mock("../src/claude/adapter.js", async (importOriginal) => {
  const original = await importOriginal<typeof claudeAdapter>();
  return {
    ...original,
    ClaudeCodeAdapter: class extends original.ClaudeCodeAdapter {
      constructor(...args: ConstructorParameters<typeof original.ClaudeCodeAdapter>) {
        super(...args);
        adapters.push(this);
      }
    },
  };
});

const SESSION_ID = "sess-delivery";

/** A sideband the test drives: it records what the bridge sends and replays scripted server events. */
class ScriptedSideband implements SidebandLike {
  /** The fake transport accepts appends immediately unless a test holds it connecting. */
  isOpen = true;
  readonly sent: ConnectClientEvent[] = [];
  readonly #onEvent: ((event: ConnectServerEvent) => void)[] = [];
  readonly #onClose: (() => void)[] = [];

  on<K extends keyof SidebandEvents>(event: K, listener: (...args: SidebandEvents[K]) => void): void {
    // TypeScript cannot narrow K across the generic index; each channel's listener shape is fixed.
    const l: unknown = listener;
    if (event === "event") this.#onEvent.push(l as (event: ConnectServerEvent) => void);
    if (event === "close") this.#onClose.push(l as () => void);
  }

  send(event: ConnectClientEvent): void {
    this.sent.push(event);
    if (event.type === "session.close") this.close();
  }

  close(): void {
    for (const l of this.#onClose.splice(0)) l();
  }

  /** The SDK parses JSON before delivering an event, without validating nested fields. */
  emit(event: unknown): void {
    for (const l of this.#onEvent) l(event as ConnectServerEvent);
  }
}

/**
 * How the stand-in inbox treats a connection: `hang-up` closes it as soon as a line arrives;
 * `hold-open` keeps it open and silent, as the real inbox does, so the bridge's post resolves only
 * when its own reply window runs out (claude/inbox.DEFAULT_REPLY_WINDOW_MS).
 */
type InboxBehavior = "hang-up" | "hold-open";

let inboxBehavior: InboxBehavior;
/** Called for each line the inbox receives, while the posting connection is still open. */
let onInboxLine: ((line: string) => void) | null;
/** How many posting connections the bridge has closed (its post has resolved). */
let inboxPostsFinished: number;

/** A stand-in inbox socket that records every line written to it; see {@link InboxBehavior}. */
async function listenInbox(path: string, lines: string[]): Promise<Server> {
  const inbox = createServer((socket) => {
    let buffered = "";
    socket.on("close", () => {
      inboxPostsFinished += 1;
    });
    socket.on("data", (chunk: Buffer) => {
      buffered += chunk.toString("utf8");
      const parts = buffered.split("\n");
      buffered = parts.pop() ?? "";
      const received = parts.filter((line) => line !== "");
      lines.push(...received);
      for (const line of received) onInboxLine?.(line);
      if (inboxBehavior === "hang-up") socket.end();
    });
  });
  await new Promise<void>((resolve) => {
    inbox.listen(path, resolve);
  });
  return inbox;
}

let server: AgentVoxServer;
let baseUrl: string;
let sideband: ScriptedSideband;
let sessionInstructions: string | undefined;
/** Lower bound for this call's epoch, captured before its asynchronous setup begins. */
let callStartedAt: number;
let inbox: Server;
/** Lines the bridge wrote to the bound session's inbox socket. */
let inboxLines: string[];
/** Every event the bridge recorded, by kind. */
let eventKinds: string[];
/** Test-controlled socket presence lets lifecycle cases observe discovery without wall-clock waits. */
let presenceSocketExists: (path: string) => Promise<boolean>;

beforeEach(async () => {
  sideband = new ScriptedSideband();
  adapters.length = 0;
  sessionInstructions = undefined;
  inboxLines = [];
  eventKinds = [];
  inboxBehavior = "hang-up";
  onInboxLine = null;
  inboxPostsFinished = 0;
  presenceSocketExists = () => Promise.resolve(true);
  const socketPath = join(mkdtempSync(join(tmpdir(), "vox-inbox-")), "s.sock");
  inbox = await listenInbox(socketPath, inboxLines);
  const deps: LiveSessionDeps = {
    createSession: (params) => {
      sessionInstructions = params.session.instructions ?? undefined;
      return Promise.resolve({ session: { id: "live_1" }, transport: { type: "webrtc", sdp: "v=0 answer" } });
    },
    connect: () => sideband,
  };
  server = new AgentVoxServer({
    validateSessionSocket: () => Promise.resolve(process.pid),
    mintReplyToken: () => TEST_REPLY_TOKEN,
    config: {
      ...DEFAULT_CONFIG,
      port: 0,
      openBrowser: false,
      openaiApiKey: "test-key-not-real",
      openaiProjectId: "test-project",
    },
    publicDir: mkdtempSync(join(tmpdir(), "agentvox-public-")),
    home: privateHome(),
    liveSessionDeps: deps,
    presence: {
      probe: { processAlive: () => true, socketExists: (path) => presenceSocketExists(path) },
      intervalMs: 20,
    },
    emit: (event) => {
      eventKinds.push(event.kind);
    },
    // Another session, for a call placed from elsewhere; its inbox is never written to here.
    resolveBoundSession: (sessionId) =>
      Promise.resolve({
        sessionId,
        socketPath: join(tmpdir(), "vox-other-session-not-listening.sock"),
        token: null,
        label: "other-session",
        cwd: null,
        interrupt: { kind: "none" },
      }),
  });
  baseUrl = `http://127.0.0.1:${String(await server.listen())}`;
  server.bindSession({
    sessionId: SESSION_ID,
    socketPath,
    token: null,
    label: "delivery-test",
    cwd: null,
    interrupt: { kind: "none" },
  });
  callStartedAt = Date.now();
  const call = await startCall(baseUrl, { clientId: "tab-1" });
  expect(call.body).toMatchObject({ type: "ack" });
});

afterEach(async () => {
  await server.close();
  await new Promise<void>((resolve) => {
    inbox.close(() => {
      resolve();
    });
  });
});

/** The user says `words`, then the voice model hands them to Claude as delegation `id`. */
function speakAndDelegate(id: string, words: string): void {
  // Speech belongs after the current binding even when setup or I/O ran slowly. A call offset
  // is measured from voice start, never from when this helper happened to be invoked.
  const start = Date.now() - callStartedAt + 100;
  sideband.emit({
    type: "session.input_transcript.delta",
    event_id: `in_${id}`,
    delta: words,
    start_ms: start,
    end_ms: start + 500,
  });
  sideband.emit({
    type: "session.delegation.created",
    event_id: `ev_${id}`,
    offset_ms: start + 600,
    delegation: { id, target: "client", type: "delegation" },
  });
}

/** One poll by the bound session's plugin. */
async function claim(): Promise<SpokenRequest | null> {
  const res = await postSocketJson(requireSocket(server.socketPath), "/api/requests/claim", { sessionId: SESSION_ID });
  expect(res.status).toBe(200);
  return (res.body as { request: SpokenRequest | null }).request;
}

/** The bridge's published state, read from its store: the one record every surface renders. */
function state(): BridgeState {
  return server.stateStore.state;
}

/** Polls `probe` until it returns something other than undefined, or fails after `ms`. */
async function eventually<T>(probe: () => Promise<T | undefined> | T | undefined, ms = 3_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function delegationEnded(): true | undefined {
  return state().agent.requests.length === 0 ? true : undefined;
}

/** The request's own turn: its UserPromptSubmit, then its Stop, as Claude Code's hooks report them. */
async function runTurn(prompt: string): Promise<void> {
  const submitted = await postJson(`${baseUrl}/hooks/user-prompt-submit`, { session_id: SESSION_ID, prompt });
  expect(submitted.status).toBe(200);
  const stopped = await postJson(`${baseUrl}/hooks/stop`, {
    session_id: SESSION_ID,
    last_assistant_message: "Done.",
    stop_hook_active: false,
  });
  expect(stopped.status).toBe(200);
}

describe("spoken-request delivery through the assembled bridge", () => {
  it.each([
    ["omitted", {}],
    ["explicit", { type: "delegation" }],
  ] as const)("regression: a client delegation with %s object type reaches the request router", async (_form, objectType) => {
    expect(await claim()).toBeNull();
    const start = Date.now() - callStartedAt + 100;
    sideband.emit({
      type: "session.input_transcript.delta",
      event_id: "in_branch",
      delta: "what branch are we on?",
      start_ms: start,
      end_ms: start + 500,
    });
    sideband.emit({
      type: "session.delegation.created",
      event_id: "ev_branch",
      offset_ms: start + 600,
      delegation: { id: "d_branch", target: "client", ...objectType },
    });

    const request = await eventually(async () => (await claim()) ?? undefined);
    expect(request.id).toBe("d_branch");
    expect(request.text).toContain('"what branch are we on?"');
  });

  it("hands the request to a polling plugin, not the inbox socket, and ends the delegation at its Stop", async () => {
    expect(await claim()).toBeNull(); // the plugin's first poll attaches it

    speakAndDelegate("d_pull", "run the tests");

    const request = await eventually(async () => (await claim()) ?? undefined);
    expect(request.id).toBe("d_pull");
    // The envelope tag and the user's words (contracts.renderDelegationEnvelope).
    expect(request.text).toMatch(/^\[agentvox · request d_pull\] Spoken request from the user:/);
    expect(request.text).toContain('"run the tests"');
    expect(await claim()).toBeNull(); // handed out once
    expect(state().agent.requests.map((r) => r.id)).toEqual(["d_pull"]);

    await runTurn(request.text);

    await eventually(delegationEnded);
    expect(inboxLines).toEqual([]);
  });

  // Regression: progress notes made the voice model say "still in progress" every few seconds.
  // GPT-Live's `session.thinking.append` is the silent channel ("does not directly request
  // speech"), so this is what the bridge must send for a tool step: that event, never the
  // speakable commentary, and no event that requests a response.
  // @see https://developers.openai.com/api/docs/guides/live-delegation
  it("sends a tool step to the sideband as silent thinking, with no commentary and no response request", async () => {
    expect(await claim()).toBeNull();
    speakAndDelegate("d_prog", "run the tests");
    const request = await eventually(async () => (await claim()) ?? undefined);
    expect((await postJson(`${baseUrl}/hooks/user-prompt-submit`, { session_id: SESSION_ID, prompt: request.text })).status).toBe(200);
    sideband.sent.length = 0;

    const tool = await postJson(`${baseUrl}/hooks/post-tool-use`, {
      session_id: SESSION_ID,
      tool_name: "Bash",
      tool_input: { command: "pnpm test" },
    });
    expect(tool.status).toBe(200);

    const types = sideband.sent.map((event) => event.type);
    expect(types).toEqual(["session.thinking.append"]);
    const [note] = sideband.sent;
    expect(note).toMatchObject({ type: "session.thinking.append", delegation_id: "d_prog" });
    const content = note !== undefined && "content" in note && typeof note.content === "string" ? note.content : "";
    // The step is outside text, set in as a description: its backticks read as plain quotes.
    expect(content).toContain("ran 'pnpm test'");
    expect(content).not.toMatch(/still working/i);
    expect(content).toMatch(/step, not the result/);
  });

  it("posts the request to the inbox socket when no plugin is polling, leaving nothing to claim", async () => {
    speakAndDelegate("d_push", "check the build");

    const line = await eventually(() => inboxLines[0]);
    // The inbox wire format: one JSON user message per line (claude/inbox.encodeInboxUserMessage).
    expect(line).toContain("[agentvox · request d_push]");
    expect(line).toContain("check the build");
    expect(await claim()).toBeNull();
    expect(state().agent.requests.map((r) => r.id)).toEqual(["d_push"]);

    await runTurn('[agentvox · request d_push] Spoken request from the user:\n"check the build"');

    await eventually(delegationEnded);
  });

  // B4: the real inbox holds the connection open, so the post resolves about a second after the
  // line was written; Claude Code takes the message up and its UserPromptSubmit arrives well inside
  // that second. The confirmation used to be dropped, and the request's own Stop then read as some
  // earlier turn's, leaving the delegation open and later reporting a finished request as lost.
  it("B4: counts a UserPromptSubmit that arrives while the inbox post is still in flight", async () => {
    inboxBehavior = "hold-open";
    const submitted: Promise<unknown>[] = [];
    onInboxLine = () => {
      submitted.push(
        postJson(`${baseUrl}/hooks/user-prompt-submit`, {
          session_id: SESSION_ID,
          prompt: '[agentvox · request d_held] Spoken request from the user:\n"check the build"',
        }),
      );
    };
    speakAndDelegate("d_held", "check the build");

    await eventually(() => (inboxPostsFinished > 0 ? true : undefined));
    expect(submitted).toHaveLength(1);
    expect(await submitted[0]).toEqual({ status: 200, body: {} });

    const stopped = await postJson(`${baseUrl}/hooks/stop`, {
      session_id: SESSION_ID,
      last_assistant_message: "Build is green.",
      stop_hook_active: false,
    });
    expect(stopped.status).toBe(200);
    await eventually(delegationEnded);
    const lost = sideband.sent.filter(
      (event) => "content" in event && typeof event.content === "string" && event.content.includes("did not reach Claude"),
    );
    expect(lost).toEqual([]);
  });

  it("keeps the delegation open across a Stop that came before the request entered the session", async () => {
    expect(await claim()).toBeNull();
    speakAndDelegate("d_late", "summarize the diff");
    await eventually(async () => (await claim()) ?? undefined);

    // The previous turn's Stop arrives first, as when a claimed request waits for a running turn.
    const stopped = await postJson(`${baseUrl}/hooks/stop`, {
      session_id: SESSION_ID,
      last_assistant_message: "Earlier work done.",
      stop_hook_active: false,
    });
    expect(stopped.status).toBe(200);
    expect(state().agent.requests.map((r) => r.id)).toEqual(["d_late"]);

    const delivered = await postSocketJson(requireSocket(server.socketPath), "/api/requests/delivered", {
      sessionId: SESSION_ID,
      requestId: "d_late",
    });
    expect(delivered).toEqual({ status: 200, body: { ok: true } });
    await runTurn('[agentvox · request d_late] Spoken request from the user:\n"summarize the diff"');

    await eventually(delegationEnded);
  });
});

// The Q2 answer (queue): a second spoken request queues behind the first instead of replacing
// it, and each is followed to its own end (architecture plan, Task 27).
describe("queued spoken requests through the assembled bridge", () => {
  /** The user speaks `words` at `aheadMs` after now in this call, then delegates them as `id`. */
  function speakAt(id: string, words: string, aheadMs: number): void {
    const start = Date.now() - callStartedAt + aheadMs;
    sideband.emit({ type: "session.input_transcript.delta", event_id: `in_${id}`, delta: words, start_ms: start, end_ms: start + 500 });
    sideband.emit({
      type: "session.delegation.created",
      event_id: `ev_${id}`,
      offset_ms: start + 600,
      delegation: { id, target: "client", type: "delegation" },
    });
  }

  const published = (): BridgeState["agent"] => server.stateStore.state.agent;

  async function hook(name: "user-prompt-submit" | "stop", body: Record<string, unknown>): Promise<void> {
    expect((await postJson(`${baseUrl}/hooks/${name}`, { session_id: SESSION_ID, ...body })).status).toBe(200);
  }

  /** The commentary appends sent to the voice model, as `[delegation id, text]`. */
  function commentary(): [unknown, unknown][] {
    return sideband.sent
      .filter((event) => event.type === "session.commentary.append")
      .map((event) => [(event as { delegation_id?: unknown }).delegation_id, (event as { content?: unknown }).content]);
  }

  it("say-no-call: a dropped reply leaves no spoken record while Stop ends the request as an agent answer", async () => {
    speakAt("d_drop", "check", 100);
    await eventually(() => (published().requests[0]?.delivery === "delivered" ? true : undefined));
    await hook("user-prompt-submit", { prompt: "[agentvox · request d_drop] Test request." });
    sideband.close();
    expect(await postJson(`${baseUrl}/api/tools/say`, { replyToken: TEST_REPLY_TOKEN, text: "Test reply.", sessionId: SESSION_ID })).toEqual({
      status: 200, body: { ok: true, outcome: "no-live-call" },
    });
    expect(published().requests).toEqual([{ id: "d_drop", delivery: "taken-up" }]);
    expect(eventKinds).not.toContain("request.said");
    await hook("stop", { last_assistant_message: "Test reply.", stop_hook_active: false });
    expect(published().requests).toEqual([]);
    // Answered describes the agent turn, not the user's hearing. Undelivered would falsely
    // claim that the request never reached the agent, which this prompt hook proved it did.
    expect(published().lastEnded).toEqual({ id: "d_drop", delivery: "answered" });
    expect(eventKinds).toContain("request.answered");
  });

  it("publishes both requests until each ends, attributes A's say to A, and answers each at its own Stop", async () => {
    speakAt("d_a", "fix the parser", 100);
    speakAt("d_b", "then update the docs", 5_000);
    await eventually(() => (inboxLines.length === 2 ? true : undefined));
    await eventually(() => (published().requests.every((r) => r.delivery === "delivered") ? true : undefined));
    expect(published().requests).toEqual([
      { id: "d_a", delivery: "delivered" },
      { id: "d_b", delivery: "delivered" },
    ]);

    await hook("user-prompt-submit", { prompt: '[agentvox · request d_a] Spoken request from the user:\n"fix the parser"' });
    expect((await postJson(`${baseUrl}/api/tools/say`, { replyToken: TEST_REPLY_TOKEN, text: "Parser fixed.", sessionId: SESSION_ID })).status).toBe(200);
    // Claude wrote A's reply before it saw B, which still waits; the reply reaches the voice model
    // keyed to A, framed with B's words so the model says only what still applies.
    const forA = commentary().filter(([id]) => id === "d_a").map(([, text]) => String(text));
    expect(forA).toHaveLength(1);
    expect(forA[0]).toContain('saying: "then update the docs"');
    expect(forA[0]?.endsWith("Claude's result: Parser fixed.")).toBe(true);
    expect(published().requests).toEqual([
      { id: "d_a", delivery: "taken-up" },
      { id: "d_b", delivery: "delivered" },
    ]);

    await hook("stop", { last_assistant_message: "Parser fixed.", stop_hook_active: false });
    expect(published().lastEnded).toEqual({ id: "d_a", delivery: "answered" });
    expect(published().requests).toEqual([{ id: "d_b", delivery: "delivered" }]);

    await hook("user-prompt-submit", { prompt: '[agentvox · request d_b] Spoken request from the user:\n"then update the docs"' });
    await hook("stop", { last_assistant_message: "Docs updated.", stop_hook_active: false });
    expect(published().lastEnded).toEqual({ id: "d_b", delivery: "answered" });
    expect(published().requests).toEqual([]);
  });
});

describe("re-binding replaces the bound session's adapter", () => {
  const NEW_SESSION = "sess-rebound";
  let newInbox: Server;
  let newInboxLines: string[];
  let newSocketPath: string;

  beforeEach(async () => {
    newInboxLines = [];
    newSocketPath = join(mkdtempSync(join(tmpdir(), "vox-inbox-")), "s.sock");
    newInbox = await listenInbox(newSocketPath, newInboxLines);
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => {
      newInbox.close(() => {
        resolve();
      });
    });
  });

  function rebind(sessionId: string | null = NEW_SESSION, cwd: string | null = null): void {
    server.bindSession({ sessionId, socketPath: newSocketPath, token: null, label: "rebound", cwd, interrupt: { kind: "none" } });
  }

  it.each([
    {
      claimed: false, outcome: "request.undelivered", status: "withdrawn",
      type: "session.commentary.append",
      content: "Agent Vox was re-attached to a Claude Code session, so it no longer follows the request in progress; it may not have run. Tell the user and offer to send it again.",
    },
    {
      claimed: true, outcome: "request.stopped-following", status: "handed-over",
      type: "session.thinking.append",
      content: "Background only, nothing to say now. Agent Vox has stopped following this request. Claude already has it waiting in its session and picks it up there after its current work; its result appears only in that session's terminal, not on this call. Mention it only if the user asks about it.",
    },
  ])("asks the previous adapter to classify a pending request as $status", async ({ claimed, outcome, status, type, content }) => {
    const previous = adapters[0];
    if (previous === undefined) throw new Error("Expected the bound adapter");
    const classify = vi.spyOn(previous.deliveryPolicy, "onRebind");
    const retire = vi.spyOn(previous, "stopFollowing");
    expect(await claim()).toBeNull();
    const id = "d_rebound";
    speakAndDelegate(id, "run the tests");
    if (claimed) {
      expect((await eventually(async () => (await claim()) ?? undefined)).id).toBe(id);
    } else {
      await eventually(() => state().agent.requests.some((request) => request.id === id) || undefined);
    }
    const wasDelivered = state().agent.requests[0]?.delivery === "delivered";
    const from = sideband.sent.length;

    rebind();

    expect(classify).toHaveBeenCalledExactlyOnceWith(id, wasDelivered);
    expect(retire).not.toHaveBeenCalled();
    expect(eventKinds).toContain(outcome);
    expect(state().agent.requests).toEqual([]);
    expect(state().agent.lastEnded).toBeNull();
    expect(state().agent.movedFrom).toEqual({ label: "delivery-test", request: id, status });
    expect(sideband.sent.slice(from)).toContainEqual(expect.objectContaining({
      type, delegation_id: id, content,
    }));
  });

  it("uses the bound adapter's distinctive delivery wording for instructions and handover", async () => {
    rebind();
    const adapter = adapters.at(-1);
    if (adapter === undefined) throw new Error("Expected the rebound adapter");
    const original = adapter.phrases;
    const wording = "The request is in the violet dispatch queue.";
    Object.assign(adapter, {
      phrases: {
        ...original,
        instructions: (user: Parameters<typeof original.instructions>[0]) => ({
          ...original.instructions(user), deliveryStatus: wording,
        }),
        handover: () => ({ text: wording, queued: true }),
      },
    });

    sideband.close();
    await eventually(() => state().call.phase === "idle" || undefined);
    sideband = new ScriptedSideband();
    callStartedAt = Date.now();
    const call = await startCall(baseUrl, { clientId: "tab-1" });
    expect(call.body).toMatchObject({ type: "ack" });
    expect(sessionInstructions).toContain(wording);
    speakAndDelegate("d_violet", "run the tests");
    await eventually(() => sideband.sent.find((event) => event.type === "session.thinking.append"
      && "content" in event && event.content === wording));
  });

  it("releases the old session's held permission to its terminal, and ignores its later hooks, claims and reports", async () => {
    // Held for a spoken verdict: a call is up, so the hook response stays open.
    const held = postJson(`${baseUrl}/hooks/permission-request`, {
      session_id: SESSION_ID,
      tool_name: "Bash",
      tool_input: { command: "pnpm test" },
    });
    await eventually(() => (state().permission === null ? undefined : true));

    rebind();

    // No decision: Claude Code's own terminal dialog decides (hooks-receiver.permissionResponseBody).
    expect(await held).toEqual({ status: 200, body: {} });
    expect(state().permission).toBeNull();
    expect(await postSocketJson(requireSocket(server.socketPath), "/api/requests/claim", { sessionId: SESSION_ID })).toEqual({ status: 200, body: { request: null } });
    expect((await postSocketJson(requireSocket(server.socketPath), "/api/requests/delivered", { sessionId: SESSION_ID, requestId: "d_x" })).status).toBe(409);
    expect(await postJson(`${baseUrl}/hooks/stop`, { session_id: SESSION_ID, last_assistant_message: "old" })).toEqual({ status: 200, body: {} });
    expect(state().session).toMatchObject({ label: "rebound", cwd: null, id: NEW_SESSION });
    expect(state().session?.activitySeen).toBe(false);
  });

  it("never hands a request offered to the old session's plugin to the new session", async () => {
    expect(await claim()).toBeNull(); // the old plugin attaches
    speakAndDelegate("d_old", "run the tests");
    await eventually(() => (state().agent.requests.some((r) => r.id === "d_old") ? true : undefined));

    rebind();

    const newClaim = async (): Promise<unknown> =>
      (await postSocketJson(requireSocket(server.socketPath), "/api/requests/claim", { sessionId: NEW_SESSION })).body;
    expect(await newClaim()).toEqual({ request: null });
    expect(await newClaim()).toEqual({ request: null });
    expect(await claim()).toBeNull();
    expect(state().agent.requests).toEqual([]);
    expect(inboxLines).toEqual([]);
    expect(newInboxLines).toEqual([]);
  });

  it("never publishes a revision that pairs the new session with the old session's last request", async () => {
    // Regression: the bind ended the old session's requests one by one, publishing each ending
    // with the new session already in place, before it cleared the last request.
    expect(await claim()).toBeNull(); // the old plugin attaches
    speakAndDelegate("d_old", "run the tests");
    await eventually(() => (state().agent.requests.some((r) => r.id === "d_old") ? true : undefined));
    const revisions: { session: string | null; lastEnded: string | null }[] = [];
    const stop = server.stateStore.subscribe(({ state: published }) => {
      revisions.push({ session: published.session?.id ?? null, lastEnded: published.agent.lastEnded?.id ?? null });
    });

    rebind();
    stop();

    expect(eventKinds).toContain("request.undelivered");
    expect(revisions.length).toBeGreaterThan(0);
    expect(revisions.filter((r) => r.lastEnded === "d_old")).toEqual([]);
    expect(state().agent.lastEnded).toBeNull();
  });

  it("publishes a new binding generation when the same session is bound again", () => {
    const first = state().session?.bindingGeneration;
    expect(first).toBeTypeOf("number");
    server.bindSession({ sessionId: SESSION_ID, socketPath: newSocketPath, token: null, label: "delivery-test", cwd: null, interrupt: { kind: "none" } });
    expect(state().session?.id).toBe(SESSION_ID);
    expect(state().session?.bindingGeneration).toBe((first ?? 0) + 1);
  });

  it("keeps the session's own last request when the same session is bound again", async () => {
    expect(await claim()).toBeNull();
    speakAndDelegate("d_own", "run the tests");
    await eventually(() => (state().agent.requests.some((r) => r.id === "d_own") ? true : undefined));

    // The same session, bound again (a resume in a new process, a repeated bind).
    server.bindSession({ sessionId: SESSION_ID, socketPath: newSocketPath, token: null, label: "delivery-test", cwd: null, interrupt: { kind: "none" } });

    // Withdrawn from this very session, which never took it up: still this session's to report.
    expect(state().session?.id).toBe(SESSION_ID);
    expect(state().agent.lastEnded).toEqual({ id: "d_own", delivery: "undelivered" });
  });

  it("delivers a later request by exactly one path of the new session", async () => {
    const wallNow = Date.now.bind(Date);
    // A binding one second into the call must still accept speech scripted after that binding.
    const clock = vi.spyOn(Date, "now").mockImplementation(() => wallNow() + 1_000);
    try {
      rebind();
      const received = new Promise<void>((resolve) => { onInboxLine = () => { resolve(); }; });
      speakAndDelegate("d_new", "check the build");
      await received;
      expect(newInboxLines).toHaveLength(1);
      expect(newInboxLines[0]).toContain("[agentvox · request d_new]");
      expect(inboxLines).toEqual([]);
      expect(await postSocketJson(requireSocket(server.socketPath), "/api/requests/claim", { sessionId: NEW_SESSION })).toEqual({ status: 200, body: { request: null } });
    } finally {
      clock.mockRestore();
    }
  });

  it("publishes the new session's adopted id and first activity in the bridge state", async () => {
    rebind(null, "/work/rebound");
    const before = server.stateStore.rev;
    expect(server.stateStore.state.session).toMatchObject({ id: null, activitySeen: false, reachable: true });

    await postJson(`${baseUrl}/hooks/stop`, { session_id: "sess-adopted", cwd: "/work/rebound", last_assistant_message: "" });

    expect(server.stateStore.state.session).toMatchObject({ id: "sess-adopted", label: "rebound", activitySeen: true });
    expect(server.stateStore.rev).toBeGreaterThan(before);
    expect(state().session?.id).toBe("sess-adopted");
  });
});

describe("placing a call from another session while Claude works on a spoken request here", () => {
  /** Posts one surface command from a band and returns the bridge's answer. */
  async function fromBand(name: string, args: unknown, id: string): Promise<unknown> {
    const res = await postSocketJson(requireSocket(server.socketPath), "/api/surface/commands", {
      surface: { host: "claude-code", role: "control", id: "band-other" },
      command: { type: "command", id, name, args },
    });
    return res.body;
  }

  it("ends the call only: Claude's turn here is neither interrupted nor sent anything, and its Stop is still taken", async () => {
    expect(await claim()).toBeNull();
    speakAndDelegate("d_busy", "refactor the parser");
    const request = await eventually(async () => (await claim()) ?? undefined);
    const submitted = await postJson(`${baseUrl}/hooks/user-prompt-submit`, { session_id: SESSION_ID, prompt: request.text });
    expect(submitted.status).toBe(200);
    expect(state().agent.requests).toEqual([{ id: "d_busy", delivery: "taken-up" }]);

    const busy = (await fromBand("call.place", { sessionId: "sess-other" }, "p1")) as { result: { call: string } };
    expect(busy).toMatchObject({ type: "ack", result: { outcome: "busy", starting: false, session: { label: "delivery-test" } } });
    const placed = await fromBand("call.place", { sessionId: "sess-other", replacing: busy.result.call }, "p2");
    expect(placed).toMatchObject({ type: "ack", result: { outcome: "placing" } });

    // The call ended as a Hang up ends it, and the bridge now follows the other session.
    expect(sideband.sent.some((event) => event.type === "session.close")).toBe(true);
    expect(state().session?.id).toBe("sess-other");
    // Nothing reached the working session: no interrupt, no message in its inbox.
    expect(eventKinds).not.toContain("interrupt.requested");
    expect(eventKinds).not.toContain("interrupt.sent");
    expect(inboxLines).toEqual([]);
    // The bridge stops following the request rather than pretend it finished, and the newly bound
    // session reports neither it nor a false "undelivered" for it.
    expect(state().agent.requests).toEqual([]);
    expect(state().agent.lastEnded).toBeNull();
    expect(eventKinds).toContain("request.stopped-following");
    expect(eventKinds).not.toContain("request.undelivered");

    // Claude finishes its turn in that session; the bridge acknowledges and ignores the hook.
    const stopped = await postJson(`${baseUrl}/hooks/stop`, {
      session_id: SESSION_ID,
      last_assistant_message: "Parser refactored.",
      stop_hook_active: false,
    });
    expect(stopped).toEqual({ status: 200, body: {} });
    expect(state().session?.id).toBe("sess-other");
  });

  it("starts the newly bound session with no last request when the call ended while Claude worked on one in the other session", async () => {
    // Regression: after the call in session A ended with a request taken up there, Call in session
    // B published A's request as B's last one, ended "undelivered", and B's band warned that Claude
    // had not received it, though Claude in A had it and was working on it.
    expect(await claim()).toBeNull();
    speakAndDelegate("d_working", "build the demo");
    const request = await eventually(async () => (await claim()) ?? undefined);
    const submitted = await postJson(`${baseUrl}/hooks/user-prompt-submit`, { session_id: SESSION_ID, prompt: request.text });
    expect(submitted.status).toBe(200);
    expect(state().agent.requests).toEqual([{ id: "d_working", delivery: "taken-up" }]);

    // The call ends (the page closed it) while Claude is still working in A.
    sideband.close();
    await eventually(() => (eventKinds.includes("request.voice-ended") ? true : undefined));

    // Call in session B: nothing is up, so it is placed at once and the bridge re-binds to B.
    expect(await fromBand("call.place", { sessionId: "sess-other" }, "p1")).toMatchObject({ type: "ack", result: { outcome: "placing" } });
    expect(state().session?.id).toBe("sess-other");

    expect(state().agent.requests).toEqual([]);
    expect(state().agent.lastEnded).toBeNull();
    // The request reached Claude in A; the bridge only stopped following it, and says nothing of it.
    expect(eventKinds).not.toContain("request.undelivered");
    expect(eventKinds).toContain("request.stopped-following");
    expect(state().agent.movedFrom).toBeNull();
  });

  /** The call in session A ends, and Call in session B re-binds the bridge to B. */
  async function hangUpThenCallInB(): Promise<void> {
    sideband.close();
    await eventually(() => (eventKinds.includes("request.voice-ended") ? true : undefined));
    expect(await fromBand("call.place", { sessionId: "sess-other" }, "p1")).toMatchObject({ type: "ack", result: { outcome: "placing" } });
    expect(state().session?.id).toBe("sess-other");
  }

  it("starts the newly bound session with no last request, naming A, when the move withdrew one A's plugin had not claimed", async () => {
    // Regression: a request of session A that ended undelivered became B's last request, and B's
    // band and page reported it as B's own, though B never had it. And the move's withdraw went to
    // B's adapter, which never held it, so it was not taken back from A's plugin at all.
    expect(await claim()).toBeNull(); // A's plugin attaches
    speakAndDelegate("d_waiting", "and the docs");
    await eventually(() => (state().agent.requests.some((r) => r.id === "d_waiting") ? true : undefined));
    await hangUpThenCallInB();

    // Taken back from A's plugin before any claim, so truly not received: undelivered, and B's
    // state names A, by the label surfaces show for it, as where it was withdrawn.
    expect(eventKinds).toContain("request.withdrawn");
    expect(eventKinds).toContain("request.undelivered");
    expect(eventKinds).not.toContain("request.stopped-following");
    expect(state().agent.requests).toEqual([]);
    expect(state().agent.lastEnded).toBeNull();
    expect(state().agent.movedFrom).toEqual({ label: "delivery-test", request: "d_waiting", status: "withdrawn" });
  });

  it("reports a request A's plugin claimed but had not submitted as still with A, not as not received", async () => {
    // Regression: Claude in A was busy, so its plugin claimed the request and held it for the end
    // of A's turn. The move called it undelivered, and B's band said Claude in A did not receive
    // it, though A runs it once its current work ends.
    expect(await claim()).toBeNull();
    speakAndDelegate("d_claimed", "and the docs");
    const claimed = await eventually(async () => (await claim()) ?? undefined);
    expect(claimed.id).toBe("d_claimed");
    expect(state().agent.requests).toEqual([{ id: "d_claimed", delivery: "delivered" }]);
    await hangUpThenCallInB();

    expect(eventKinds).not.toContain("request.withdrawn");
    expect(eventKinds).not.toContain("request.undelivered");
    expect(eventKinds).toContain("request.stopped-following");
    expect(state().agent.requests).toEqual([]);
    expect(state().agent.lastEnded).toBeNull();
    expect(state().agent.movedFrom).toEqual({ label: "delivery-test", request: "d_claimed", status: "handed-over" });
  });

  it("reports a request posted to A's inbox as still with A, not as not received", async () => {
    // Regression: with no plugin polling, the request went into A's inbox, where Claude Code queues
    // it behind the running turn. The move called it undelivered and "withdrew" it, which an inbox
    // message cannot be, and B's band said Claude in A did not receive it.
    speakAndDelegate("d_posted", "and the docs");
    await eventually(() => inboxLines[0]);
    await eventually(() => (state().agent.requests.some((r) => r.id === "d_posted" && r.delivery === "delivered") ? true : undefined));
    await hangUpThenCallInB();

    expect(eventKinds).not.toContain("request.withdrawn");
    expect(eventKinds).not.toContain("request.undelivered");
    expect(eventKinds).toContain("request.stopped-following");
    expect(state().agent.lastEnded).toBeNull();
    expect(state().agent.movedFrom).toEqual({ label: "delivery-test", request: "d_posted", status: "handed-over" });
  });
});

describe("bridge shutdown", () => {
  it("cancels the request confirmation timer when the bridge stops", async () => {
    const armed = vi.spyOn(globalThis, "setTimeout");
    const cancelled = vi.spyOn(globalThis, "clearTimeout");
    try {
      speakAndDelegate("shutdown", "check the branch");
      await eventually(() => state().agent.requests.length > 0 ? true : undefined);
      const index = armed.mock.calls.findIndex((call) => call[1] === 10_000);
      expect(index).toBeGreaterThanOrEqual(0);
      const handle: unknown = armed.mock.results[index]?.value;
      await server.close();
      expect(cancelled).toHaveBeenCalledWith(handle);
    } finally {
      armed.mockRestore();
      cancelled.mockRestore();
    }
  });
});

describe("a module-reported session clears while a call is live", () => {
  const NEW_ID = "sess-after-clear";
  let reportSequence = 0;
  beforeEach(() => { reportSequence = 0; });
  async function prepareModule(): Promise<string> {
    const session = server.boundSession;
    if (session === null) throw new Error("no bound session");
    server.bindSession({ ...session, token: "fake-inbox-token", cwd: "/tmp" }, { moduleReported: true });
    const socket = requireSocket(server.socketPath);
    expect((await postSocketJson(socket, "/api/session-report", { sessionId: SESSION_ID, cwd: "/tmp", socketPath: session.socketPath, token: "fake-inbox-token", sequence: ++reportSequence })).status).toBe(200);
    return session.socketPath;
  }
  async function report(id: string, path: string): Promise<void> {
    expect((await postSocketJson(requireSocket(server.socketPath), "/api/session-report", { sessionId: id, cwd: "/tmp", socketPath: path, token: "fake-inbox-token", sequence: ++reportSequence })).status).toBe(200);
  }
  async function claimAs(id: string): Promise<SpokenRequest | null> {
    const result = await postSocketJson(requireSocket(server.socketPath), "/api/requests/claim", { sessionId: id });
    return (result.body as { request: SpokenRequest | null }).request;
  }
  it("keeps a claimed mid-turn prompt tracked until the host submits it", async () => {
    await prepareModule();
    const armed = vi.spyOn(globalThis, "setTimeout");
    try {
      speakAndDelegate("d_busy", "fixture queued request");
      const queued = await eventually(async () => (await claimAs(SESSION_ID)) ?? undefined);
      expect(queued.id).toBe("d_busy");
      await postJson(`${baseUrl}/hooks/user-prompt-submit`, { session_id: SESSION_ID, prompt: "fixture running turn" });
      // The host's prompt.submit remains pending behind its active turn. The delivery
      // deadline cannot revoke a prompt already handed to the host's submission queue.
      const expiry = armed.mock.calls.find((call) => call[1] === 10_000)?.[0];
      if (typeof expiry !== "function") throw new Error("no confirmation deadline armed");
      expiry();
      // The host now completes its running turn and starts the queued prompt.
      await postJson(`${baseUrl}/hooks/user-prompt-submit`, { session_id: SESSION_ID, prompt: queued.text });
      expect((await postSocketJson(requireSocket(server.socketPath), "/api/requests/delivered", { sessionId: SESSION_ID, requestId: queued.id })).status).toBe(200);
      expect(eventKinds).not.toContain("request.entered-late");
      expect(state().agent.lastEnded?.delivery).not.toBe("undelivered");
      expect(state().agent.requests.some((request) => request.id === "d_busy")).toBe(true);
    } finally { armed.mockRestore(); }
  });
  it("restores delivery after a same-id resume report without an explicit rebind", async () => {
    const path = await prepareModule();
    const socket = requireSocket(server.socketPath);
    expect((await postSocketJson(socket, "/api/session-retirement", { sessionId: SESSION_ID, socketPath: path, sequence: 2 })).status).toBe(200);
    reportSequence = 2;
    await report(SESSION_ID, path);
    speakAndDelegate("d_resume", "fixture request after resume");
    await eventually(() => state().agent.requests.some((request) => request.id === "d_resume") ? true : undefined);
    expect((await claimAs(SESSION_ID))?.id).toBe("d_resume");
  });
  it("holds a request across retirement, follows the new id, and ignores a late retirement", async () => {
    const path = await prepareModule();
    const socket = requireSocket(server.socketPath);
    expect((await postSocketJson(socket, "/api/session-retirement", { sessionId: SESSION_ID, socketPath: path, sequence: 2 })).status).toBe(200);
    reportSequence = 2;
    speakAndDelegate("d_clear", "check the build");
    await eventually(() => state().agent.requests.some((r) => r.id === "d_clear") ? true : undefined);
    expect(await claimAs(SESSION_ID)).toBeNull();
    expect(inboxLines).toEqual([]);
    await report(NEW_ID, path);
    const request = await eventually(async () => (await claimAs(NEW_ID)) ?? undefined);
    expect(request.id).toBe("d_clear");
    expect(state().session?.id).toBe(NEW_ID);
    expect((await postSocketJson(socket, "/api/session-retirement", { sessionId: SESSION_ID, socketPath: path, sequence: 2 })).status).toBe(200);
    expect(state().session?.id).toBe(NEW_ID);
    expect(inboxLines).toEqual([]);
    const notes = sideband.sent.filter((event) => event.type === "session.instructions.append");
    expect(notes.some((event) => "content" in event && typeof event.content === "string" && /clear/i.test(event.content) && /unless.*ask/i.test(event.content))).toBe(true);
  });
  it("re-offers a claimed request dropped for an id mismatch after a lost retirement", async () => {
    const path = await prepareModule();
    speakAndDelegate("d_mismatch", "check the build");
    const old = await eventually(async () => (await claimAs(SESSION_ID)) ?? undefined);
    expect(old.id).toBe("d_mismatch");
    const socket = requireSocket(server.socketPath);
    expect((await postSocketJson(socket, "/api/requests/dropped", { sessionId: SESSION_ID, requestId: old.id, reason: "session-changed" })).status).toBe(200);
    await report(NEW_ID, path);
    const moved = await eventually(async () => (await claimAs(NEW_ID)) ?? undefined);
    expect(moved.id).toBe(old.id);
    expect(inboxLines).toEqual([]);
    expect((await postSocketJson(socket, "/api/requests/delivered", { sessionId: NEW_ID, requestId: moved.id })).status).toBe(200);
  });
  it("does not treat failed discovery during retirement as proof that a claimed request was lost", async () => {
    const path = await prepareModule();
    speakAndDelegate("d_discovery_failed", "check the build");
    const old = await eventually(async () => (await claimAs(SESSION_ID)) ?? undefined);
    expect(old.id).toBe("d_discovery_failed");

    const socket = requireSocket(server.socketPath);
    expect((await postSocketJson(socket, "/api/session-retirement", { sessionId: SESSION_ID, socketPath: path, sequence: ++reportSequence })).status).toBe(200);
    let oldSocketPresent = true;
    let observedMissingSocket: (() => void) | undefined;
    const missingSocketObserved = new Promise<void>((resolve) => { observedMissingSocket = resolve; });
    presenceSocketExists = (candidate) => {
      const exists = candidate !== path || oldSocketPresent;
      if (!exists) observedMissingSocket?.();
      return Promise.resolve(exists);
    };
    await new Promise<void>((resolve) => { inbox.close(() => { resolve(); }); });
    oldSocketPresent = false;
    await missingSocketObserved;
    await new Promise<void>((resolve) => { setImmediate(resolve); });

    expect(eventKinds).not.toContain("request.session-gone");
    expect(eventKinds).not.toContain("request.undelivered");
    expect(state().agent.requests).toEqual([{ id: old.id, delivery: "delivered" }]);

    inbox = await listenInbox(path, inboxLines);
    oldSocketPresent = true;
    await report(NEW_ID, path);
    expect((await postSocketJson(socket, "/api/requests/dropped", { sessionId: SESSION_ID, requestId: old.id, reason: "session-changed" })).status).toBe(200);
    const moved = await eventually(async () => (await claimAs(NEW_ID)) ?? undefined);
    expect(moved.id).toBe(old.id);
    expect(eventKinds).toContain("request.reoffered");
    expect(eventKinds).not.toContain("request.undelivered");
  });
  it("follows the new report without retirement and accepts a late mismatch from the old claim", async () => {
    const path = await prepareModule();
    speakAndDelegate("d_late_mismatch", "check the build");
    const old = await eventually(async () => (await claimAs(SESSION_ID)) ?? undefined);
    await report(NEW_ID, path);
    expect(state().session?.id).toBe(NEW_ID);
    expect(await claimAs(NEW_ID)).toBeNull();
    const socket = requireSocket(server.socketPath);
    expect((await postSocketJson(socket, "/api/requests/dropped", { sessionId: SESSION_ID, requestId: old.id, reason: "session-changed" })).status).toBe(200);
    const moved = await eventually(async () => (await claimAs(NEW_ID)) ?? undefined);
    expect(moved.id).toBe(old.id);
    expect((await postSocketJson(socket, "/api/requests/delivered", { sessionId: NEW_ID, requestId: moved.id })).status).toBe(200);
    expect(inboxLines).toEqual([]);
  });
  it("does not use the inbox and refuses plainly if the plugin never claims", async () => {
    await prepareModule();
    speakAndDelegate("d_no_claim", "check the build");
    await eventually(() => state().agent.lastEnded?.id === "d_no_claim" ? true : undefined, 13_000);
    expect(state().agent.lastEnded).toMatchObject({ id: "d_no_claim", delivery: "undelivered" });
    expect(inboxLines).toEqual([]);
    expect(sideband.sent.some((event) => event.type === "session.commentary.append" && "content" in event && typeof event.content === "string" && /did not.*pick.*up.*time/i.test(event.content))).toBe(true);
  }, 16_000);
});
