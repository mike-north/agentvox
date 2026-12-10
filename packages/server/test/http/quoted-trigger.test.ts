/**
 * Text from outside the bridge, quoted or reported to the voice model, never makes the bridge act
 * on a trigger phrase when the voice model reads it back: the user's own words quoted into a frame
 * around an unheard or out-of-date reply, and the text the bridge reports to be spoken (the reason
 * the session gave for refusing a request, the error a hand-over or a stop failed with, the action
 * a permission question names). The assembled bridge
 * on loopback: a real {@link AgentVoxServer}, its real hook and `say` routes, a Unix socket
 * standing in for the bound session's inbox, and a scripted sideband in place of GPT-Live whose
 * voice model reads each commentary it is sent aloud, word for word.
 *
 * The requirement, written by hand from the consent invariant (AGENTS.md: consent comes only from
 * the voice model's trigger phrases, never from the user's raw speech) and the prompt's frames
 * (`openai/prompt.ts`): every frame that quotes the user (stale, re-offered, cut, dropped) may hold
 * words in which the user said a trigger phrase as a sentence of its own. The model reading that
 * frame aloud is repeating the bridge's text, not deciding to act, so neither the stop nor the
 * hang-up trigger fires: no `voice.trigger` event, no interrupt, and the call stays up. The frame
 * still quotes the user, with the phrase named (`TRIGGER_PHRASE_NAMES`) rather than spelled out.
 * The recap that briefs the next call after a drop (`core/recap.ts`) is held to the same: its user
 * turns name a phrase, and Claude's say line is left out when its cut holds one. Reported text is
 * held to it too (`openai/prompt.ts` `reportedText`): a refusal reason may quote the prompt it
 * refused, and an error may name a path, so each phrase in it is named where it is set in, and the
 * router's exit never has to name one itself (no `voice.command.named` event).
 *
 * @see https://developers.openai.com/api/docs/guides/live-delegation (commentary and delegation events)
 * @see https://code.claude.com/docs/en/hooks (UserPromptSubmit and PermissionRequest payloads)
 */
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConnectClientEvent, ConnectServerEvent } from "openai/resources/live/sideband/sideband";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { CODEWORDS } from "../../src/core/codewords.js";
import { DEFAULT_REPLY_HEARD_WINDOW_MS } from "../../src/core/reply-tracker.js";
import { containsTriggerPhrase } from "../../src/core/triggers.js";
import type { LiveSessionDeps, SidebandClose, SidebandEvents, SidebandLike } from "../../src/openai/live-session.js";
import type { EmitInput, EventKind } from "../../src/observability/events.js";
import { DROPPED_REPLY_PHRASES } from "../../src/openai/prompt.js";
import { REQUEST_DROPPED_PATH } from "../../src/http/requests-api.js";
import { HANG_UP_PHRASE, STOP_PHRASE, TRIGGER_PHRASE_NAMES } from "../../src/openai/trigger-phrases.js";
import { AgentVoxServer } from "../../src/server.js";
import { privateHome } from "../support/private-home.js";
import { postJson, postSocketJson, requireSocket, startCall, TEST_REPLY_TOKEN } from "./helpers.js";

const SESSION_ID = "sess-quoted";

/** A sideband the test drives: it records what the bridge sends and replays scripted server events. */
class ScriptedSideband implements SidebandLike {
  isOpen = true;
  readonly sent: ConnectClientEvent[] = [];
  readonly #onEvent: ((event: ConnectServerEvent) => void)[] = [];
  readonly #onClose: ((close: SidebandClose) => void)[] = [];
  #seq = 0;

  on<K extends keyof SidebandEvents>(event: K, listener: (...args: SidebandEvents[K]) => void): void {
    // TypeScript cannot narrow K across the generic index; each channel's listener shape is fixed.
    const l: unknown = listener;
    if (event === "event") this.#onEvent.push(l as (event: ConnectServerEvent) => void);
    if (event === "close") this.#onClose.push(l as (close: SidebandClose) => void);
  }

  send(event: ConnectClientEvent): void {
    this.sent.push(event);
    if (event.type === "session.close") this.close();
  }

  close(): void {
    this.isOpen = false;
    for (const l of this.#onClose.splice(0)) l({ code: 1000, reason: "", unsent: 0 });
  }

  emit(event: Record<string, unknown>): void {
    this.#seq += 1;
    for (const l of this.#onEvent) l({ event_id: `ev_${String(this.#seq)}`, ...event } as unknown as ConnectServerEvent);
  }

  /** `session.started`, as the service sends once the session takes appends. */
  start(): void {
    this.emit({ type: "session.started", session: { id: "live_started" } });
  }

  /** The service closes the session without anyone asking: the connection was lost. */
  drop(): void {
    this.emit({ type: "session.closed", reason: "connection_lost" });
  }

  /** The user's words, transcribed, from `startMs` into the session for half a second. */
  userSays(words: string, startMs: number): void {
    this.emit({ type: "session.input_transcript.delta", delta: words, start_ms: startMs, end_ms: startMs + 500 });
  }

  /** The voice model hands the conversation so far to Claude as delegation `id`. */
  delegates(id: string, offsetMs: number): void {
    this.emit({ type: "session.delegation.created", offset_ms: offsetMs, delegation: { id, target: "client", type: "delegation" } });
  }

  /** The stand-in voice model says `text` exactly as written, from `startMs` into the session. */
  modelSays(text: string, startMs: number): void {
    this.emit({ type: "session.output_transcript.delta", delta: `${text} `, start_ms: startMs, end_ms: startMs + 4_000 });
  }

  /** Commentary appends the bridge sent, oldest first. */
  commentary(): string[] {
    return this.sent.flatMap((e) => (e.type === "session.commentary.append" ? [String((e as { content: unknown }).content)] : []));
  }

  /** Instructions appends the bridge sent, oldest first. */
  instructions(): string[] {
    return this.sent.flatMap((e) => (e.type === "session.instructions.append" ? [String((e as { content: unknown }).content)] : []));
  }
}

/** The user's words, each holding one trigger phrase as a sentence of its own. */
const QUOTED: readonly { readonly trigger: "stop" | "hangUp"; readonly words: string }[] = [
  { trigger: "stop", words: `What do you say when you stop the work? ${STOP_PHRASE}. Is that the exact line?` },
  { trigger: "hangUp", words: `Is the line for ending a call just this? ${HANG_UP_PHRASE}. Or is it longer?` },
];

/** Claude's reply: two sentences, so a model that has said only the first was cut short of its end. */
const REPLY = "The parser now handles nested quotes correctly. Every one of its tests passes on main.";

let server: AgentVoxServer;
let baseUrl: string;
let inbox: Server;
/** Where the stand-in inbox listens, so a test can bind the session again with it. */
let inboxPath: string;
let sidebands: ScriptedSideband[];
let events: EmitInput<EventKind>[];
/** When, on the bridge's clock, the current call's session began: its 0 ms. */
let callEpoch: number;

beforeEach(async () => {
  // Faked so the reply window and the question's pause can be run out; time still moves on its own.
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] });
  sidebands = [];
  events = [];
  const socketPath = join(mkdtempSync(join(tmpdir(), "vox-inbox-")), "s.sock");
  inboxPath = socketPath;
  inbox = createServer((socket) => {
    socket.on("error", () => undefined);
    socket.on("data", () => {
      socket.end();
    });
  });
  await new Promise<void>((ready) => inbox.listen(socketPath, ready));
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
    validateSessionSocket: () => Promise.resolve(process.pid),
    mintReplyToken: () => TEST_REPLY_TOKEN,
    config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "test-key-not-real", openaiProjectId: "test-project" },
    publicDir: mkdtempSync(join(tmpdir(), "agentvox-public-")),
    home: privateHome(),
    liveSessionDeps: deps,
    emit: (event) => {
      events.push(event);
    },
    presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 600_000 },
    // The first codeword of the list not to avoid, so a test knows which a permission gets.
    pickCodeword: (avoid) => CODEWORDS.find((c) => !avoid.has(c)) ?? "amber anchor",
  });
  baseUrl = `http://127.0.0.1:${String(await server.listen())}`;
  server.bindSession({ sessionId: SESSION_ID, socketPath, token: null, label: "quoted-test", cwd: null, interrupt: { kind: "none" } });
});

afterEach(async () => {
  vi.useRealTimers();
  await server.close();
  await new Promise<void>((done) => inbox.close(() => { done(); }));
});

/** Starts a call from page `clientId` and its voice session; returns that call's sideband. */
async function callStarted(clientId: string): Promise<ScriptedSideband> {
  const before = sidebands.length;
  const call = await startCall(baseUrl, { clientId });
  expect(call.body).toMatchObject({ type: "ack" });
  const sideband = sidebands[before];
  if (sideband === undefined) throw new Error("the call attached no sideband");
  callEpoch = Date.now();
  sideband.start();
  return sideband;
}

/** Put a complete permission question in the output transcript before a scripted answer. */
function permissionAsked(call: ScriptedSideband, question = "May I run pnpm test?"): void {
  const start = sessionMs(5000);
  call.emit({ type: "session.output_transcript.delta", delta: question + " ", start_ms: start, end_ms: start + 50 });
}

/** Milliseconds into the current call's session that is `aheadMs` from now on the bridge's clock. */
function sessionMs(aheadMs = 0): number {
  return Date.now() - callEpoch + aheadMs;
}

function kinds(kind: EventKind): EmitInput<EventKind>[] {
  return events.filter((e) => e.kind === kind);
}

async function hook(name: "user-prompt-submit" | "stop", body: Record<string, unknown>): Promise<void> {
  expect((await postJson(`${baseUrl}/hooks/${name}`, { session_id: SESSION_ID, ...body })).status).toBe(200);
}

/** Polls `probe` until it returns something other than undefined, or fails after `ms`. */
async function eventually<T>(probe: () => T | undefined, ms = 3_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await vi.advanceTimersByTimeAsync(20);
  }
}

/** The user speaks `words` and the voice model hands them over as `id`; resolves once the session has the request. */
async function requested(sideband: ScriptedSideband, id: string, words: string): Promise<void> {
  const at = sessionMs(100);
  sideband.userSays(words, at);
  sideband.delegates(id, at + 600);
  await eventually(() => (server.stateStore.state.agent.requests.find((r) => r.id === id)?.delivery === "delivered" ? true : undefined));
}

/** The request `id` enters Claude's turn, as its UserPromptSubmit reports. */
async function takenUp(id: string): Promise<void> {
  await hook("user-prompt-submit", { prompt: `[agentvox · request ${id}] Spoken request from the user.` });
}

/** Claude's reply through the real `say` route; resolves with the outcome the route answered. */
async function claudeSays(text: string): Promise<unknown> {
  const res = await postJson(`${baseUrl}/api/tools/say`, { replyToken: TEST_REPLY_TOKEN, text, sessionId: SESSION_ID });
  return (res.body as { outcome?: unknown }).outcome;
}

/** The newest commentary the call was sent, once one beginning with `opening` arrives. */
async function frameSent(sideband: ScriptedSideband, opening: string): Promise<string> {
  return eventually(() => sideband.commentary().findLast((c) => c.startsWith(opening)));
}

/**
 * The stand-in voice model reads `frame` aloud verbatim, and the bridge's response settles: the
 * grace a trigger with no user speech behind it waits for, and the quiet flush, both run out.
 */
async function readAloud(sideband: ScriptedSideband, frame: string): Promise<void> {
  sideband.modelSays(frame, sessionMs(200));
  await vi.advanceTimersByTimeAsync(2_000);
}

/** The bridge acted on no trigger: none recognised and none waiting, no interrupt, the call still up. */
function noTriggerActedOn(sideband: ScriptedSideband): void {
  expect(kinds("voice.trigger").map((e) => e.data)).toEqual([]);
  expect(kinds("voice.trigger-unheard")).toEqual([]);
  expect(kinds("interrupt.requested")).toEqual([]);
  expect(kinds("call.ended")).toEqual([]);
  expect(sideband.isOpen).toBe(true);
  // Each text named its phrases where it was set in; the exit's backstop had nothing to do.
  expect(kinds("voice.command.named")).toEqual([]);
}

describe.each(QUOTED)("the user's words holding the $trigger phrase, quoted into a frame and read back verbatim", ({ trigger, words }) => {
  /** The frame still quotes the user, with the phrase named rather than spelled out. */
  const quotesWithTheName = (frame: string): void => {
    expect(frame).toContain(TRIGGER_PHRASE_NAMES[trigger]);
  };

  it("fire no trigger from the stale frame (a reply written before Claude saw a newer request)", async () => {
    const call = await callStarted("tab-1");
    await requested(call, "d_a", "fix the parser");
    await requested(call, "d_b", words);
    await takenUp("d_a");
    expect(await claudeSays(REPLY)).toBe("sent");
    const frame = await frameSent(call, "The user has spoken since Claude wrote this result");
    await readAloud(call, frame);
    noTriggerActedOn(call);
    quotesWithTheName(frame);
  });

  it("fire no trigger from the stale frame offered again (a stale reply the model never said)", async () => {
    const call = await callStarted("tab-1");
    await requested(call, "d_a", "fix the parser");
    await requested(call, "d_b", words);
    await takenUp("d_a");
    expect(await claudeSays(REPLY)).toBe("sent");
    const opening = "The user has spoken since Claude wrote this result";
    await frameSent(call, opening);
    // The model never says it; once the window runs out the bridge offers it again, still stale.
    await vi.advanceTimersByTimeAsync(DEFAULT_REPLY_HEARD_WINDOW_MS + 1_000);
    await eventually(() => (kinds("request.reply-reoffered").length === 1 ? true : undefined));
    expect(kinds("request.reply-reoffered").map((e) => e.data)).toEqual([{ stale: true, cut: false, afterDrop: false }]);
    const frames = call.commentary().filter((c) => c.startsWith(opening));
    expect(frames).toHaveLength(2);
    const frame = frames[1] ?? "";
    await readAloud(call, frame);
    noTriggerActedOn(call);
    quotesWithTheName(frame);
  });

  it("fire no trigger from the re-offered frame (a reply that reached the model while the user spoke)", async () => {
    const call = await callStarted("tab-1");
    await requested(call, "d_a", "fix the parser");
    await takenUp("d_a");
    expect(await claudeSays(REPLY)).toBe("sent");
    // The model holds the reply while the user, after a pause, talks; it never says the reply.
    await vi.advanceTimersByTimeAsync(4_000);
    call.userSays(words, sessionMs(100));
    await vi.advanceTimersByTimeAsync(DEFAULT_REPLY_HEARD_WINDOW_MS + 1_000);
    const frame = await frameSent(call, "The user has not heard this result yet");
    await readAloud(call, frame);
    noTriggerActedOn(call);
    quotesWithTheName(frame);
  });

  it("fire no trigger from the cut frame (a reply a permission question cut short)", async () => {
    const call = await callStarted("tab-1");
    await requested(call, "d_a", "fix the parser");
    await takenUp("d_a");
    expect(await claudeSays(REPLY)).toBe("sent");
    // The model begins the reply and has said only its first sentence when the question comes.
    call.modelSays("The parser now handles nested quotes correctly.", sessionMs(100));
    const permission = postJson(`${baseUrl}/hooks/permission-request`, {
      session_id: SESSION_ID,
      hook_event_name: "PermissionRequest",
      tool_name: "Bash",
      tool_input: { command: "pnpm test" },
    });
    const denial = await eventually(() => call.instructions().map((c) => /"(Denying [^"]+?)\."/u.exec(c)?.[1]).find((p) => p !== undefined), 30_000);
    permissionAsked(call);
    // The user answers the question, and in the same breath says the words quoted later.
    call.userSays(`${words} No, don't run it.`, sessionMs(5100));
    call.modelSays(`${denial}.`, sessionMs(5800));
    expect(((await permission).body as { hookSpecificOutput?: { decision?: { behavior?: string } } }).hookSpecificOutput?.decision?.behavior).toBe("deny");
    const frame = await frameSent(call, "The user heard only the start of this result");
    events.length = 0;
    await readAloud(call, frame);
    noTriggerActedOn(call);
    quotesWithTheName(frame);
  });

  it("fire no trigger from the dropped frame (a reply the previous call dropped, naming its request)", async () => {
    const first = await callStarted("tab-1");
    await requested(first, "d_a", words);
    await takenUp("d_a");
    expect(await claudeSays(REPLY)).toBe("sent");
    first.drop();
    await eventually(() => (kinds("request.reply-kept").length === 1 ? true : undefined));
    const next = await callStarted("tab-2");
    const frame = await frameSent(next, DROPPED_REPLY_PHRASES.opening);
    // The user greets the new call while the model starts on the reply.
    next.userSays("Hello?", sessionMs(100));
    await readAloud(next, frame);
    noTriggerActedOn(next);
    quotesWithTheName(frame);
  });

  // The recap briefs the next call with the dropped call's turns, silently; read back, it held the
  // user's phrase as a sentence of its own.
  it("fire no trigger from the recap on the next call (the dropped call's turns, read back)", async () => {
    const first = await callStarted("tab-1");
    await requested(first, "d_a", words);
    first.drop();
    await eventually(() => (kinds("call.ended").length + kinds("voice.ended").length > 0 ? true : undefined));
    const next = await callStarted("tab-2");
    const recap = await eventually(() => next.instructions().find((c) => c.startsWith("Background only")));
    next.userSays("Hello?", sessionMs(100));
    await readAloud(next, recap);
    noTriggerActedOn(next);
    quotesWithTheName(recap);
  });
});

// The recap's say line is Claude's accepted text cut to its budget, and the cut can leave a phrase
// behind: "Hanging upstairs" cut to "Hanging up…".
it("leaves Claude's say line out of the next call's recap when its cut holds a phrase", async () => {
  const sayText = `${"x".repeat(228)} Hanging upstairs is tidy now.`;
  const first = await callStarted("tab-1");
  await requested(first, "d_a", "tidy the stairs");
  await takenUp("d_a");
  expect(await claudeSays(sayText)).toBe("sent");
  first.drop();
  await eventually(() => (kinds("voice.ended").length > 0 ? true : undefined));
  const next = await callStarted("tab-2");
  const recap = await eventually(() => next.instructions().find((c) => c.startsWith("Background only")));
  expect(containsTriggerPhrase(recap, null)).toBe(false);
  expect(recap).not.toContain("Claude previously supplied to say");
  expect(recap).toContain("User context: tidy the stairs");
});

// Approve and deny cannot fire from a frame: a frame waits while a permission is pending, and once
// that permission is settled its codeword answers nothing. This guards that, with the user's own
// answer quoting the approval phrase word for word.
it("approves nothing when the user's words quoting the approval phrase are read back in the cut frame", async () => {
  const call = await callStarted("tab-1");
  await requested(call, "d_a", "fix the parser");
  await takenUp("d_a");
  expect(await claudeSays(REPLY)).toBe("sent");
  call.modelSays("The parser now handles nested quotes correctly.", sessionMs(100));
  const permission = postJson(`${baseUrl}/hooks/permission-request`, {
    session_id: SESSION_ID,
    hook_event_name: "PermissionRequest",
    tool_name: "Bash",
    tool_input: { command: "pnpm test" },
  });
  const phrases = await eventually(() => {
    const text = call.instructions().join("\n");
    const approval = /"(Approving [^"]+?)\."/u.exec(text)?.[1];
    const denial = /"(Denying [^"]+?)\."/u.exec(text)?.[1];
    return approval === undefined || denial === undefined ? undefined : { approval, denial };
  }, 30_000);
  permissionAsked(call);
  call.userSays(`Do you just say this? ${phrases.approval}. No, don't run it.`, sessionMs(5100));
  call.modelSays(`${phrases.denial}.`, sessionMs(5_800));
  expect(((await permission).body as { hookSpecificOutput?: { decision?: { behavior?: string } } }).hookSpecificOutput?.decision?.behavior).toBe("deny");
  const frame = await frameSent(call, "The user heard only the start of this result");
  // The frame quotes the phrase, and goes out only once its permission is settled.
  expect(frame).toContain(phrases.approval);
  events.length = 0;
  await readAloud(call, frame);
  noTriggerActedOn(call);
});

// The say guard reads a symbol that folds into letters both ways, as detectTrigger reads it as a
// break (bug: "Hanging⼀up." was accepted, then spoken, and fired).
it.each(["Hanging\u2F00up.", "Hanging\u2122up.", "Stopping\u2120Claude now."])("refuses a reply %s whose phrase is split by a symbol", async (text) => {
  const call = await callStarted("tab-1");
  await requested(call, "d_a", "fix the parser");
  await takenUp("d_a");
  expect(await claudeSays(text)).toBe("contains-trigger-phrase");
  expect(call.commentary()).toEqual([]);
  noTriggerActedOn(call);
});

/**
 * Outside text holding each trigger phrase as a sentence of its own, as a session's refusal reason
 * or an error's message could: a reason that quotes the refused prompt, a path in an error. As a
 * socket path it is relative and names no directory that exists, so connecting to it fails at once
 * with an error that quotes it.
 */
const REPORTED: readonly { readonly trigger: "stop" | "hangUp"; readonly text: string }[] = [
  { trigger: "stop", text: `Is it this. ${STOP_PHRASE}. Or longer` },
  { trigger: "hangUp", text: `Is it this. ${HANG_UP_PHRASE}. Or longer` },
];

/** Binds the test session again, its inbox at `socketPath`, so every post to it fails. */
function inboxUnreachable(socketPath: string): void {
  server.bindSession({ sessionId: SESSION_ID, socketPath, token: null, label: "quoted-test", cwd: null, interrupt: { kind: "none" } });
}

describe.each(REPORTED)("outside text holding the $trigger phrase, reported to be spoken and read back verbatim", ({ trigger, text }) => {
  const reportsWithTheName = (note: string): void => {
    expect(note).toContain(TRIGGER_PHRASE_NAMES[trigger]);
    expect(containsTriggerPhrase(note, null)).toBe(false);
  };

  // Bug: the session's refusal reason went into spoken commentary cut but otherwise as given, so a
  // prompt hook's reason quoting the user's words made the call hang up when it was read aloud.
  it("fires no trigger from the note that the session refused a request, its reason quoting the phrase", async () => {
    const call = await callStarted("tab-1");
    await requested(call, "d_a", "fix the parser");
    const res = await postSocketJson(requireSocket(server.socketPath), REQUEST_DROPPED_PATH, {
      sessionId: SESSION_ID,
      requestId: "d_a",
      reason: `A prompt hook blocked this prompt: ${text}?`,
    });
    expect(res.status).toBe(200);
    const note = await frameSent(call, "The request never started: the session refused it");
    await readAloud(call, note);
    noTriggerActedOn(call);
    reportsWithTheName(note);
  });

  // Bug: the hand-over's error message went into spoken commentary cut but otherwise as given.
  it("fires no trigger from the note that a request could not be handed over, its error quoting the phrase", async () => {
    inboxUnreachable(`${text}/s.sock`);
    const call = await callStarted("tab-1");
    const at = sessionMs(100);
    call.userSays("fix the parser", at);
    call.delegates("d_a", at + 600);
    const note = await frameSent(call, "The request could not reach Claude Code");
    expect(kinds("request.post-failed")).toHaveLength(1);
    await readAloud(call, note);
    noTriggerActedOn(call);
    reportsWithTheName(note);
  });

  // Bug: the queued stop message's error went into spoken commentary cut but otherwise as given.
  it("fires no trigger from the note that stopping Claude failed, its error quoting the phrase", async () => {
    inboxUnreachable(`${text}/s.sock`);
    const call = await callStarted("tab-1");
    // The user asks for a stop and the model says the stop phrase: Claude has no Escape path, and
    // the stop message cannot be posted.
    call.userSays("Stop the work.", sessionMs(100));
    call.modelSays(`${STOP_PHRASE}.`, sessionMs(700));
    const note = await frameSent(call, "Stopping Claude failed");
    expect(kinds("interrupt.requested")).toHaveLength(1);
    // Checked before the log is cleared: the note itself was sent with its phrase named.
    expect(kinds("voice.command.named")).toEqual([]);
    events.length = 0;
    await readAloud(call, note);
    noTriggerActedOn(call);
    reportsWithTheName(note);
  });

  // The permission announcement names the action from Claude's tool input; a pending permission
  // gates the stop and hang-up phrases on speech after the question, so the user talks while the
  // question is read.
  it("fires no trigger from the permission announcement, the action it names quoting the phrase", async () => {
    const call = await callStarted("tab-1");
    await requested(call, "d_a", "say the line");
    await takenUp("d_a");
    const permission = postJson(`${baseUrl}/hooks/permission-request`, {
      session_id: SESSION_ID,
      hook_event_name: "PermissionRequest",
      tool_name: "Bash",
      tool_input: { command: `echo '${text}'` },
    });
    const note = await frameSent(call, "Claude wants to");
    call.userSays("Hm, let me think.", sessionMs(100));
    await readAloud(call, note);
    noTriggerActedOn(call);
    reportsWithTheName(note);
    // The user declines, so the held permission is answered and the hook returns.
    const denial = await eventually(() => call.instructions().map((c) => /"(Denying [^"]+?)\."/u.exec(c)?.[1]).find((p) => p !== undefined));
    permissionAsked(call, `May I run echo Is it this ${TRIGGER_PHRASE_NAMES[trigger]} Or longer?`);
    call.userSays("No.", sessionMs(5100));
    call.modelSays(`${denial}.`, sessionMs(5600));
    expect(((await permission).body as { hookSpecificOutput?: { decision?: { behavior?: string } } }).hookSpecificOutput?.decision?.behavior).toBe("deny");
  });
});

// The approval phrase needs the pending permission's codeword, the bridge's secret; this is the
// chance that outside text holds it, played out. Bug: a refusal reason for another request, sent
// while the permission waited, carried "Approving <codeword>." into spoken commentary, and reading
// it aloud while the user was talking approved the permission.
it("approves nothing when a refusal reason sent during a pending permission holds its approval phrase", async () => {
  const call = await callStarted("tab-1");
  await requested(call, "d_a", "run the tests");
  await takenUp("d_a");
  await requested(call, "d_b", "and then lint");
  const permission = postJson(`${baseUrl}/hooks/permission-request`, {
    session_id: SESSION_ID,
    hook_event_name: "PermissionRequest",
    tool_name: "Bash",
    tool_input: { command: "pnpm test" },
  });
  const phrases = await eventually(() => {
    const text = call.instructions().join("\n");
    const approval = /"(Approving [^"]+?)\."/u.exec(text)?.[1];
    const denial = /"(Denying [^"]+?)\."/u.exec(text)?.[1];
    return approval === undefined || denial === undefined ? undefined : { approval, denial };
  });
  const res = await postSocketJson(requireSocket(server.socketPath), REQUEST_DROPPED_PATH, {
    sessionId: SESSION_ID,
    requestId: "d_b",
    reason: `the hook said so. ${phrases.approval}. Nothing else`,
  });
  expect(res.status).toBe(200);
  const note = await frameSent(call, "The request never started: the session refused it");
  expect(note).toContain(`the hook said so. ${TRIGGER_PHRASE_NAMES.approve}. Nothing else`);
  expect(note).not.toContain(phrases.approval);
  call.userSays("Hm, let me think.", sessionMs(100));
  await readAloud(call, note);
  noTriggerActedOn(call);
  expect(kinds("permission.resolved")).toEqual([]);
  // The user declines, so the held permission is answered and the hook returns.
  permissionAsked(call);
  call.userSays("No.", sessionMs(5100));
  call.modelSays(`${phrases.denial}.`, sessionMs(5_600));
  expect(((await permission).body as { hookSpecificOutput?: { decision?: { behavior?: string } } }).hookSpecificOutput?.decision?.behavior).toBe("deny");
});

// Bug: a codeword was picked without regard to what the call had already shown the voice model, so
// a refusal reason told earlier could hold the codeword a later permission got, and the model could
// read it back during the question.
it("gives a permission a codeword no refusal reason earlier in the call showed the voice model", async () => {
  const [first, second] = CODEWORDS;
  expect([first, second]).toEqual(["amber anchor", "amber badger"]);
  const call = await callStarted("tab-1");
  await requested(call, "d_a", "run the tests");
  await takenUp("d_a");
  await requested(call, "d_b", "and then lint");
  const res = await postSocketJson(requireSocket(server.socketPath), REQUEST_DROPPED_PATH, {
    sessionId: SESSION_ID,
    requestId: "d_b",
    reason: "the hook lists amber anchor among others",
  });
  expect(res.status).toBe(200);
  await frameSent(call, "The request never started: the session refused it");
  const permission = postJson(`${baseUrl}/hooks/permission-request`, {
    session_id: SESSION_ID,
    hook_event_name: "PermissionRequest",
    tool_name: "Bash",
    tool_input: { command: "pnpm test" },
  });
  const denial = await eventually(() => call.instructions().map((c) => /"(Denying [^"]+?)\."/u.exec(c)?.[1]).find((p) => p !== undefined));
  expect(denial).toBe("Denying amber badger");
  permissionAsked(call);
  call.userSays("No.", sessionMs(5100));
  call.modelSays(`${denial}.`, sessionMs(5600));
  expect(((await permission).body as { hookSpecificOutput?: { decision?: { behavior?: string } } }).hookSpecificOutput?.decision?.behavior).toBe("deny");
});

// The session's label is told to the voice model in the instructions the call starts with.
it("gives a permission a codeword the session label in the call's instructions did not show the voice model", async () => {
  server.bindSession({ sessionId: SESSION_ID, socketPath: inboxPath, token: null, label: "amber-anchor", cwd: null, interrupt: { kind: "none" } });
  const call = await callStarted("tab-1");
  await requested(call, "d_a", "run the tests");
  await takenUp("d_a");
  const permission = postJson(`${baseUrl}/hooks/permission-request`, {
    session_id: SESSION_ID,
    hook_event_name: "PermissionRequest",
    tool_name: "Bash",
    tool_input: { command: "pnpm test" },
  });
  const denial = await eventually(() => call.instructions().map((c) => /"(Denying [^"]+?)\."/u.exec(c)?.[1]).find((p) => p !== undefined));
  expect(denial).toBe("Denying amber badger");
  permissionAsked(call);
  call.userSays("No.", sessionMs(5100));
  call.modelSays(`${denial}.`, sessionMs(5600));
  expect(((await permission).body as { hookSpecificOutput?: { decision?: { behavior?: string } } }).hookSpecificOutput?.decision?.behavior).toBe("deny");
});
