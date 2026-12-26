/**
 * The start of a call stays the voice model's after the reply-token handoff: the assembled bridge
 * answers the page's offer without waiting on any handoff, says nothing and steers nothing before
 * the user speaks, and never shows the voice model the token. The bound session here has a plugin
 * that never asks for its token (nothing calls `POST /api/reply-token`) and an inbox that never
 * answers, so the handoff never completes.
 *
 * Expected values come from the reply-token spec (the voice model greets on its own and never
 * waits for Claude, a token or a first request), written by hand.
 * @see ../../../docs/superpowers/specs/2026-11-09-reply-token.md ("The greeting stays the voice model's, and a test guards it")
 * @see https://developers.openai.com/api/docs/guides/live-delegation (session.delegation.created)
 */
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server as NetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LiveCreateParams } from "openai/resources/live/live";
import type { ConnectClientEvent, ConnectServerEvent } from "openai/resources/live/sideband/sideband";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.js";
import { DEFAULT_PERMISSION_HOLD_MS } from "../src/claude/hooks-receiver.js";
import type { SidebandEvents, SidebandLike } from "../src/openai/live-session.js";
import { AgentVoxServer } from "../src/server.js";
import { postJson, startCall } from "./http/helpers.js";
import { privateHome } from "./support/private-home.js";

/** A sideband the test drives: it records every client event the bridge sends. */
class RecordingSideband implements SidebandLike {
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

const BOUND = "sess-call-start";
/** An obviously fake token of the real shape. */
const TOKEN = `vrt_${"G".repeat(32)}`;

let dir: string;
let socketPath: string;
let inbox: NetServer;
let server: AgentVoxServer;
let baseUrl: string;
let sidebands: RecordingSideband[];
let created: LiveCreateParams[];
/** The inbox's open connections, closed before the bridge so its shutdown never waits on one. */
let inboxSockets: Socket[];

/** The bridge under test, with the user's choice about briefing terminal work. */
function bridge(briefTerminalWork: boolean): AgentVoxServer {
  return new AgentVoxServer({
    home: privateHome(),
    config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, briefTerminalWork, openaiApiKey: "test-key-not-real", openaiProjectId: "p" },
    publicDir: dir,
    emit: () => undefined,
    mintReplyToken: () => TOKEN,
    presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
    liveSessionDeps: {
      createSession: (params) => {
        created.push(params);
        return Promise.resolve({ session: { id: "live_1" }, transport: { type: "webrtc", sdp: "v=0 answer" } });
      },
      connect: () => {
        const sideband = new RecordingSideband();
        sidebands.push(sideband);
        return sideband;
      },
    },
  });
}

/** Binds the session under test and brings the bridge up. */
async function bindAndListen(): Promise<void> {
  server.bindSession({ sessionId: BOUND, socketPath, token: null, label: "proj", cwd: "/x/proj", interrupt: { kind: "none" } });
  baseUrl = `http://127.0.0.1:${String(await server.listen())}`;
}

/** Replaces the default bridge with one whose user set `VOX_BRIEF_TERMINAL_WORK=on`. */
async function optInToTerminalWork(): Promise<void> {
  await server.close();
  server = bridge(true);
  await bindAndListen();
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "agentvox-call-start-"));
  socketPath = join(dir, "4242.sock");
  // An inbox that takes what it is sent and never answers.
  inboxSockets = [];
  inbox = createServer((socket) => {
    inboxSockets.push(socket);
    socket.on("error", () => undefined);
  });
  await new Promise<void>((ready) => inbox.listen(socketPath, ready));
  sidebands = [];
  created = [];
  server = bridge(DEFAULT_CONFIG.briefTerminalWork);
  await bindAndListen();
});

afterEach(async () => {
  vi.useRealTimers();
  for (const socket of inboxSockets) socket.destroy();
  await server.close();
  await new Promise<void>((done) => inbox.close(() => { done(); }));
  await rm(dir, { recursive: true, force: true });
});

function onlySideband(): RecordingSideband {
  const sideband = sidebands.at(-1);
  if (sideband === undefined) throw new Error("no sideband attached");
  return sideband;
}

/** Every instruction the bridge gave the voice model at session creation, as one text. */
function createdInstructions(): string {
  return JSON.stringify(created.map((params) => params.session));
}

/** The `# Opening` section of the instructions the voice session was created with. */
function openingSection(): string {
  const instructions = created[0]?.session.instructions;
  if (typeof instructions !== "string") throw new Error("no voice session was created with instructions");
  const opening = /^# Opening\n([\s\S]*?)(?=^# |(?![\s\S]))/mu.exec(instructions);
  if (opening === null) throw new Error("the instructions have no # Opening section");
  return opening[1] ?? "";
}

/** What an instruction to hold the greeting for Claude, a token or a first request would name. */
const HOLD_THE_GREETING = /\b(claude|token|request|terminal|delegat\w*)\b/iu;

/** An instruction appended before the user speaks would steer the start if it named any of these. */
const STEERS_THE_START = /\b(wait|hold)\b[^.]*\b(claude|token|request)\b/iu;

describe("the start of a call stays the voice model's", () => {
  it("carries the terminal prompt into the next brief when the real hook times out first", async () => {
    await startCall(baseUrl, { clientId: "tab-1" });
    const sideband = onlySideband();
    sideband.emit({ type: "session.started", event_id: "e0", session: { id: "live_1" } } as ConnectServerEvent);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const response = postJson(`${baseUrl}/hooks/permission-request`, {
      session_id: BOUND, tool_name: "Bash", tool_input: { command: "pnpm test" },
    });
    await vi.waitFor(() => { expect(sideband.sent.some((event) => event.type === "session.commentary.append")).toBe(true); });
    // Both holds use the production duration. The HTTP hook schedules first, then emits the
    // request that makes the router schedule its timer.
    await vi.advanceTimersByTimeAsync(DEFAULT_PERMISSION_HOLD_MS);
    expect(await response).toEqual({ status: 200, body: {} });
    vi.useRealTimers();

    await server.endVoice("tab-1");
    await startCall(baseUrl, { clientId: "tab-1" });
    expect(created[1]?.session.instructions).toContain("waiting for a permission answer in the terminal");
  });

  it("redacts every work-brief source before the session is created, including credentials crossing the tool-summary cut", async () => {
    await optInToTerminalWork();
    const key = "sk-" + "a".repeat(32);
    const project = "proj_exampleworkspace";
    const mailbox = "1.fixture.mailbox-secret";
    const credential = "fixture-auth-credential";
    const digestResponse = "fixture-digest-response";
    const partial = "sk-" + "b".repeat(14);
    await startCall(baseUrl, { clientId: "tab-1" });
    await postJson(`${baseUrl}/api/tools/say`, {
      sessionId: BOUND, replyToken: TOKEN,
      text: `Earlier report mentioned ${project}.\nAuthorization: Digest username="fake", response="${digestResponse}"`,
    });
    await server.endVoice("tab-1");
    await postJson(`${baseUrl}/hooks/user-prompt-submit`, { session_id: BOUND, prompt: `Repair the parser. Pasted key: ${key}` });
    await postJson(`${baseUrl}/hooks/post-tool-use`, {
      session_id: BOUND, tool_name: "Bash", tool_input: { command: `inspect ${"x".repeat(34)} sk-${"b".repeat(32)}` },
    });
    await postJson(`${baseUrl}/hooks/stop`, {
      session_id: BOUND, last_assistant_message: `Use the link https://example.invalid/#m=${mailbox} with "Authorization: Bearer ${credential}"?`,
    });
    await startCall(baseUrl, { clientId: "tab-1" });

    const instructions = created[1]?.session.instructions;
    for (const secret of [key, project, mailbox, credential, digestResponse, partial, "Authorization:"]) expect(instructions).not.toContain(secret);
    for (const context of ["Repair the parser", "Earlier report mentioned", "Possible open question", "Last observed step"]) {
      expect(instructions).toContain(context);
    }
    expect(instructions).toContain("[redacted");
  });

  it("knows the bound terminal's task and outstanding permission in the initial instructions", async () => {
    await optInToTerminalWork();
    await postJson(`${baseUrl}/hooks/user-prompt-submit`, { session_id: "another-session", prompt: "unrelated secret project" });
    await postJson(`${baseUrl}/hooks/user-prompt-submit`, { session_id: BOUND, prompt: "Repair the parser's handling of empty headings." });
    await postJson(`${baseUrl}/hooks/notification`, { session_id: BOUND, notification_type: "permission_prompt", message: "Permission needed" });
    await startCall(baseUrl, { clientId: "tab-1" });

    const instructions = created[0]?.session.instructions;
    expect(instructions).toContain('"Repair the parser\'s handling of empty headings."');
    expect(instructions).toContain("waiting for a permission answer in the terminal");
    expect(instructions).not.toContain("unrelated secret project");
    expect(onlySideband().sent).toEqual([]);
  });

  it("sends no typed text in the creation request by default, only what was spoken and that a permission waits", async () => {
    await startCall(baseUrl, { clientId: "tab-1" });
    expect((await postJson(`${baseUrl}/api/tools/say`, { sessionId: BOUND, text: "Found the parser fault.", replyToken: TOKEN })).body).toMatchObject({ outcome: "sent" });
    await server.endVoice("tab-1");
    await postJson(`${baseUrl}/hooks/user-prompt-submit`, { session_id: BOUND, prompt: "Draft the severance letter." });
    await postJson(`${baseUrl}/hooks/post-tool-use`, { session_id: BOUND, tool_name: "Bash", tool_input: { command: "open payroll.csv" } });
    await postJson(`${baseUrl}/hooks/stop`, { session_id: BOUND, last_assistant_message: "Should it mention the bonus?" });
    await postJson(`${baseUrl}/hooks/user-prompt-submit`, { session_id: BOUND, prompt: "Also mail the redundancy notice." });
    await postJson(`${baseUrl}/hooks/notification`, { session_id: BOUND, notification_type: "permission_prompt", message: "Permission needed for the envelope printer" });
    await startCall(baseUrl, { clientId: "tab-1" });

    expect(created).toHaveLength(2);
    expect(JSON.stringify(created[1])).not.toMatch(/severance|payroll|bonus|redundancy|envelope/u);
    const instructions = created[1]?.session.instructions;
    expect(instructions).toContain('Recent reported result: "Found the parser fault."');
    expect(instructions).toContain("waiting for a permission answer in the terminal");
    expect(instructions).toContain("Work typed in the terminal is not included");
  });

  it("gives the next call the recent accepted reports without treating them as new speech", async () => {
    await startCall(baseUrl, { clientId: "tab-1" });
    const reports = ["old report", "Found the parser fault.", "Fixed the heading branch.", "Should we allow empty headings?"];
    for (const text of reports) {
      const sent = await postJson(`${baseUrl}/api/tools/say`, { sessionId: BOUND, text, replyToken: TOKEN });
      expect(sent.body).toMatchObject({ outcome: "sent" });
    }
    await postJson(`${baseUrl}/api/tools/say`, { sessionId: BOUND, text: "Refused report", replyToken: "bad-token" });
    await server.endVoice("tab-1");
    await startCall(baseUrl, { clientId: "tab-1" });

    const instructions = created[1]?.session.instructions;
    for (const report of reports.slice(1)) expect(instructions).toContain(`Recent reported result: "${report}"`);
    expect(instructions).toContain('Possible open question: "Should we allow empty headings?"');
    expect(instructions).not.toMatch(/old report|Refused report/);
    expect(onlySideband().sent).toEqual([]);
  });

  it("answers the page's offer without waiting on any timer or handoff", async () => {
    // Only the JavaScript timers are faked, so the loopback HTTP exchange itself still runs. No
    // timer is advanced: an answer that waited on one would never arrive and the test would time out.
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval"] });
    const answer = await startCall(baseUrl, { clientId: "tab-1" });
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ type: "ack", result: { sdpAnswer: "v=0 answer" } });
    expect(sidebands).toHaveLength(1);
  });

  it("says nothing and steers nothing before the user speaks: at most the recap's silent append", async () => {
    await startCall(baseUrl, { clientId: "tab-1" });
    const sideband = onlySideband();
    sideband.emit({ type: "session.started", event_id: "e0", session: { id: "live_1" } } as ConnectServerEvent);
    await new Promise((settle) => setImmediate(settle));

    // Commentary is spoken, so none may come before the user's first words.
    expect(sideband.sent.filter((event) => event.type === "session.commentary.append")).toEqual([]);
    for (const event of sideband.sent) {
      expect(event.type, JSON.stringify(event)).toBe("session.instructions.append");
      const text = JSON.stringify(event);
      expect(text).not.toContain("vrt_");
      expect(text).not.toContain(TOKEN);
      expect(text).not.toMatch(STEERS_THE_START);
    }
  });

  it("never shows the voice model the token: at start, through a delegated request, or in a say", async () => {
    await startCall(baseUrl, { clientId: "tab-1" });
    const sideband = onlySideband();
    sideband.emit({ type: "session.started", event_id: "e0", session: { id: "live_1" } } as ConnectServerEvent);
    sideband.emit({
      type: "session.input_transcript.delta",
      event_id: "in_1",
      delta: "Run the tests.",
      start_ms: 100,
      end_ms: 600,
    });
    sideband.emit({
      type: "session.delegation.created",
      event_id: "ev_1",
      offset_ms: 700,
      delegation: { id: "d_1", target: "client", type: "delegation" },
    });
    // Claude answers with the token, and with text that holds it (refused, never spoken).
    const sent = await postJson(`${baseUrl}/api/tools/say`, { sessionId: BOUND, text: "Tests pass.", replyToken: TOKEN });
    expect(sent).toEqual({ status: 200, body: { ok: true, outcome: "sent" } });
    await postJson(`${baseUrl}/api/tools/say`, { sessionId: BOUND, text: `Token ${TOKEN}.`, replyToken: TOKEN });

    expect(sideband.sent.some((event) => event.type === "session.commentary.append")).toBe(true);
    expect(JSON.stringify(sideband.sent)).not.toContain("vrt_");
    expect(createdInstructions()).not.toContain("vrt_");
  });

  it("creates the voice session told to greet briefly and listen, and to wait for no one", async () => {
    await startCall(baseUrl, { clientId: "tab-1" });
    const opening = openingSection();
    expect(opening).toContain("greet briefly and listen");
    // The one pause it asks for is the browser's audio, never Claude, a token or a first request.
    expect(opening).not.toMatch(HOLD_THE_GREETING);
    expect(createdInstructions()).not.toMatch(/vrt_|reply token/iu);
  });
});
