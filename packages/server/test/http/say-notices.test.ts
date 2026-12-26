/**
 * Bridge-origin notices use the real loopback and private listeners, the real poll route and both
 * actual agent entry points.
 * Expected records derive from the spoken-reply notice specification, not captured output.
 * @see ../../../../docs/superpowers/specs/2026-11-09-spoken-reply-notices.md
 */
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { estimateSayTokens, sayTooManyTokensMessage } from "@agtvox/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import type { SidebandEvents, SidebandLike } from "../../src/openai/live-session.js";
import { bridgeNotRunningMessage } from "../../src/bridge-port.js";
import { AgentVoxServer } from "../../src/server.js";
import { socketFetch } from "../../src/socket-http.js";
import { PUNCTUATION_AT_CAP } from "../say-texts.js";
import { ALLOW_PLUGIN_TEST_ENV } from "../support/no-real-claude.js";
import { getWithHost, postJson, startCall, TEST_REPLY_TOKEN } from "./helpers.js";
import { privateHome } from "../support/private-home.js";
import { MCP_BUNDLE } from "../support/server-build.js";

const exec = promisify(execFile);
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const BIN = join(ROOT, "bin/vox");
const PLUGIN = fileURLToPath(new URL("../../../../agent-plugins/agentvox", import.meta.url));
/** The plugin's engine-test fakes live in its tests package, not in the installed plugin. */
const PLUGIN_TESTING = fileURLToPath(new URL("../../../plugin-tests/tests/hooks/testing", import.meta.url));
const CALLER = "say-caller";
const OTHER = "other-caller";
const TEXT = "Tests passed.\nReady. 😀";

/** A voice transport that accepts handoffs without any model, audio or external service. */
class Voice implements SidebandLike {
  isOpen = true;
  readonly #close: (() => void)[] = [];
  on<K extends keyof SidebandEvents>(event: K, listener: (...args: SidebandEvents[K]) => void): void {
    const fn: unknown = listener;
    if (event === "close") this.#close.push(fn as () => void);
  }
  send(event: { readonly type: string }): void { if (event.type === "session.close") this.close(); }
  close(): void { for (const fn of this.#close.splice(0)) fn(); }
}

let server: AgentVoxServer;
let base: string;
let dir: string;
let home: string;
const clients: Client[] = [];
const mcpClients = new Map<string, Client>();

/** An explicit session binding with no inbox traffic or real process probing. */
function bind(sessionId: string | null = CALLER): void {
  server.bindSession({ sessionId, socketPath: join(dir, "not-a-live-socket"), token: null,
    label: "notice fixture", cwd: dir, interrupt: { kind: "none" } });
}

/**
 * One snapshot poll as a surface makes it. A control surface naming its session over the private
 * listener collects that session's notices; `session: null` sends no header, as an older plugin
 * would. `listener: "tcp"` exercises the public loopback listener without changing the request.
 */
async function poll(
  session: string | null = CALLER,
  role = "control",
  listener: "socket" | "tcp" = "socket",
): Promise<{ notices?: unknown; raw: Record<string, unknown> }> {
  const query = new URLSearchParams({ host: "claude-code", role, surfaceId: "notice-band" });
  const path = `/api/surface/snapshot?${query.toString()}`;
  const sessionHeader = session === null ? {} : { "x-agentvox-session-id": session };
  const get = listener === "tcp" ? fetch : socketFetch(Number(new URL(base).port), home);
  const response = await get(`${base}${path}`, { headers: sessionHeader });
  expect(response.status).toBe(200);
  const raw = await response.json() as Record<string, unknown>;
  return { notices: raw["notices"], raw };
}

/**
 * One real MCP or CLI `say` with exactly the same attempted text, from `sessionId`, carrying the
 * live call's reply token as Claude sends it.
 */
async function say(via: "mcp" | "cli", text = TEXT, sessionId = CALLER): Promise<unknown> {
  const port = new URL(base).port;
  if (via === "cli") {
    // Variables, a pipe and redirected output must not affect notice text or attribution.
    const file = join(dir, "cli-result.txt");
    const result = await exec("bash", ["-c", 'reply=$1; printf "%s" "$reply" | bash "$2" say --reply-token "$4" > "$3"',
      "--", text, BIN, file, TEST_REPLY_TOKEN], { env: { ...process.env, HOME: home, VOX_PORT: port, CLAUDE_CODE_SESSION_ID: sessionId } });
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    return readFile(file, "utf8");
  }
  return (await clientFor(sessionId)).callTool({ name: "say", arguments: { text, replyToken: TEST_REPLY_TOKEN } });
}

/** Starts the MCP host before opening a bounded notice window; startup is not delivery latency. */
async function clientFor(sessionId: string): Promise<Client> {
  const known = mcpClients.get(sessionId);
  if (known !== undefined) return known;
  const client = new Client({ name: "notice-test", version: "0.0.0" });
  clients.push(client);
  await client.connect(new StdioClientTransport({ command: process.execPath,
    args: [MCP_BUNDLE], cwd: ROOT,
    env: { HOME: home, VOX_PORT: new URL(base).port, CLAUDE_CODE_SESSION_ID: sessionId }, stderr: "pipe" }));
  mcpClients.set(sessionId, client);
  return client;
}

/** What one surface showed its caller, whatever the exit status; nothing about it is a notice. */
interface SurfaceResult {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

/**
 * Runs one real `say` and records the caller-visible result without throwing on failure, so a
 * test can show that the existing result is exactly what it was before notices existed.
 * The MCP form reports its text with `isError` as the exit status (1 when set).
 */
async function sayResult(via: "mcp" | "cli", text: string, port = new URL(base).port): Promise<SurfaceResult> {
  if (via === "cli") {
    return exec("bash", ["-c", 'printf "%s" "$1" | bash "$2" say', "--", text, BIN],
      { env: { ...process.env, HOME: home, VOX_PORT: port, CLAUDE_CODE_SESSION_ID: CALLER } }).then(
      (r) => ({ code: 0, out: r.stdout, err: r.stderr }),
      (error: unknown) => {
        const failed = error as { code: number; stdout: string; stderr: string };
        return { code: failed.code, out: failed.stdout, err: failed.stderr };
      });
  }
  let client: Client;
  if (port === new URL(base).port) client = await clientFor(CALLER);
  else {
    client = new Client({ name: "notice-test-down", version: "0.0.0" });
    clients.push(client);
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [MCP_BUNDLE], cwd: ROOT,
      env: { HOME: home, VOX_PORT: port, CLAUDE_CODE_SESSION_ID: CALLER }, stderr: "pipe" }));
  }
  const result = await client.callTool({ name: "say", arguments: { text } }) as
    { isError?: boolean; content: { text: string }[] };
  return { code: result.isError === true ? 1 : 0, out: result.content.map((c) => c.text).join(""), err: "" };
}

/** A loopback port nothing listens on, for a bridge that is not running. */
async function unusedPort(): Promise<string> {
  const probe = createServer();
  await new Promise<void>((resolve) => { probe.listen(0, "127.0.0.1", resolve); });
  const address = probe.address();
  await new Promise<void>((resolve) => { probe.close(() => { resolve(); }); });
  if (address === null || typeof address === "string") throw new Error("no port");
  return String(address.port);
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vox-notice-"));
  home = privateHome();
  server = new AgentVoxServer({
    mintReplyToken: () => TEST_REPLY_TOKEN, run: "notice-test-run", config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false,
    openaiApiKey: "test-key-not-real", openaiProjectId: "test-project" }, publicDir: dir,
    home,
    presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
    liveSessionDeps: { createSession: () => Promise.resolve({ session: { id: "notice-live" },
      transport: { type: "webrtc", sdp: "v=0 fake answer" } }), connect: () => new Voice() } });
  bind();
  base = `http://127.0.0.1:${String(await server.listen())}`;
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  mcpClients.clear();
  await server.close();
  await rm(dir, { recursive: true, force: true });
});

const sent = (text: string) => ({ sessionId: CALLER, text, outcome: "sent" });
const refused = (text: string) => ({ sessionId: CALLER, text, outcome: "no-live-call" });

describe.each(["mcp", "cli"] as const)("%s say notices", (via) => {
  beforeEach(async () => {
    if (via === "mcp") await Promise.all([clientFor(CALLER), clientFor(OTHER)]);
  });
  it("hands the exact handoff text to the bound session's next poll, once", async () => {
    expect((await startCall(base, { clientId: "notice-page" })).status).toBe(200);
    await say(via);
    expect((await poll()).notices).toEqual([sent(TEXT)]);
    expect((await poll()).notices).toBeUndefined();
  });
  it("reports no-live-call from the same bridge outcome on both surfaces", async () => {
    await say(via);
    expect((await poll()).notices).toEqual([refused(TEXT)]);
  });
  it("never routes another caller's text into the bound session", async () => {
    await say(via, "Another session's private reply.", OTHER);
    expect((await poll()).notices).toBeUndefined();
  });
  // Input a surface or the bridge refuses shows no line on either surface; the tool result is the
  // existing error. The CLI leaves the voice model's token budget to the bridge and the MCP host
  // enforces it first; neither produces a notice.
  it("shows nothing for refused input and leaves the tool result unchanged", async () => {
    if (via === "mcp") await clientFor(CALLER);
    const result = await sayResult(via, PUNCTUATION_AT_CAP);
    if (via === "cli") {
      const refusal = sayTooManyTokensMessage(estimateSayTokens(PUNCTUATION_AT_CAP));
      expect(result).toEqual({ code: 2, out: "", err: `vox: ${refusal}\n` });
    } else {
      expect(result.code).toBe(1);
    }
    expect((await poll()).notices).toBeUndefined();
  });
  it("produces no notice and keeps the not-running result when the bridge is down", async () => {
    const port = await unusedPort();
    const result = await sayResult(via, "Nobody is listening.", port);
    expect(result).toEqual({ code: 0, out: via === "cli" ? `${bridgeNotRunningMessage(Number(port))}\n`
      : bridgeNotRunningMessage(Number(port)), err: "" });
    expect((await poll()).notices).toBeUndefined();
  });
});

it("hands several replies over together, oldest first, and then nothing", async () => {
  for (const text of ["First.", "Second.", "Third."]) await postJson(`${base}/api/tools/say`, { replyToken: TEST_REPLY_TOKEN, sessionId: CALLER, text });
  expect((await poll()).notices).toEqual([refused("First."), refused("Second."), refused("Third.")]);
  expect((await poll()).notices).toBeUndefined();
});
it("keeps the poll answer exactly as before when no notice is held", async () => {
  const { raw } = await poll();
  expect(Object.keys(raw).sort()).toEqual(["answers", "rev", "run", "state"]);
});
it("leaves the notice for the bound session's own poll when another caller polls first", async () => {
  await postJson(`${base}/api/tools/say`, { replyToken: TEST_REPLY_TOKEN, sessionId: CALLER, text: "Mine." });
  expect((await poll(null)).notices).toBeUndefined();
  expect((await poll(OTHER)).notices).toBeUndefined();
  expect((await poll("")).notices).toBeUndefined();
  for (const role of ["media", "remote-media", "launcher"]) expect((await poll(CALLER, role)).notices).toBeUndefined();
  expect((await poll()).notices).toEqual([refused("Mine.")]);
});
it("does not let a TCP control poll drain the bound session's notices", async () => {
  await postJson(`${base}/api/tools/say`, { replyToken: TEST_REPLY_TOKEN, sessionId: CALLER, text: "Private handoff." });
  expect((await poll(CALLER, "control", "tcp")).notices).toBeUndefined();
  expect((await poll()).notices).toEqual([refused("Private handoff.")]);
  expect((await poll()).notices).toBeUndefined();
});
it("does not replay a notice to a poll that comes after it was collected, or hold one nobody asked for", async () => {
  await postJson(`${base}/api/tools/say`, { replyToken: TEST_REPLY_TOKEN, sessionId: CALLER, text: "Once." });
  await poll();
  await postJson(`${base}/api/tools/say`, { replyToken: TEST_REPLY_TOKEN, sessionId: OTHER, text: "Not mine." });
  expect((await poll()).notices).toBeUndefined();
});
it.each([OTHER, CALLER, null])("an explicit rebind to %s drops what was held", async (next) => {
  await postJson(`${base}/api/tools/say`, { replyToken: TEST_REPLY_TOKEN, sessionId: CALLER, text: "Before rebind." });
  bind(next);
  expect((await poll(CALLER)).notices).toBeUndefined();
  expect((await poll(next ?? "none")).notices).toBeUndefined();
});
it("holds nothing for a missing caller or an unbound bridge", async () => {
  await postJson(`${base}/api/tools/say`, { replyToken: TEST_REPLY_TOKEN, text: "Unknown sender." });
  expect((await poll()).notices).toBeUndefined();
  bind(null);
  await postJson(`${base}/api/tools/say`, { replyToken: TEST_REPLY_TOKEN, sessionId: CALLER, text: "No session bound." });
  expect((await poll()).notices).toBeUndefined();
});
it("shows nothing for a request the bridge itself refuses", async () => {
  expect((await postJson(`${base}/api/tools/say`, { replyToken: TEST_REPLY_TOKEN, sessionId: CALLER, text: "   " })).status).toBe(400);
  expect((await poll()).notices).toBeUndefined();
});
it("keeps no route for notices beyond the poll", async () => {
  const response = await fetch(`${base}/api/surface/say-notice?sessionId=${CALLER}`);
  expect(response.status).toBe(404);
  await response.text();
});
it("still enforces the loopback Host guard on the poll that carries notices", async () => {
  const path = "/api/surface/snapshot?host=claude-code&role=control&surfaceId=b";
  expect((await getWithHost(base, path, "foreign.example")).status).toBe(403);
});

/** One live bridge response and its independently specified visible line for engine integration. */
interface EngineExample {
  readonly name: string;
  readonly notices: unknown;
  readonly line: string;
}

/** The Claude Code surfaces the engine runs the plugin under. */
const ENGINE_SURFACES = ["terminal", "desktop"] as const;
type EngineSurface = (typeof ENGINE_SURFACES)[number];

/**
 * Loads byte-for-byte current plugin modules into the real engine test dispatcher, one engine test
 * per example on each of `surfaces`. poll notices are the real bridge's, captured above;
 * model-history recording remains the kit's, not a fabricated session.messages API. No host
 * session, transcript or live port is accessed.
 *
 * One engine invocation can check both surfaces against the same bridge outcomes, without
 * starting the dispatcher again or collecting those outcomes a second time.
 */
async function runEngine(
  examples: readonly EngineExample[],
  surfaces: readonly EngineSurface[],
  injectModelRow = false,
): Promise<{ code: number; output: string }> {
  const fixture = await mkdtemp(join(tmpdir(), "vox-notice-engine-"));
  try {
    await mkdir(join(fixture, ".claude-plugin"));
    await cp(join(PLUGIN, ".claude-plugin/plugin.json"), join(fixture, ".claude-plugin/plugin.json"));
    await cp(join(PLUGIN, "types"), join(fixture, "types"), { recursive: true });
    await cp(join(PLUGIN, "hooks"), join(fixture, "hooks"), { recursive: true,
      filter: (file) => !/\.(?:test|spec)\.[jt]sx?$/.test(file) });
    await cp(PLUGIN_TESTING, join(fixture, "hooks/testing"), { recursive: true });
    if (injectModelRow) {
      const path = join(fixture, "hooks/register.tsx");
      const original = await readFile(path, "utf8");
      const call = "$.ui.log(formatSayNotice(notice));";
      expect(original).toContain(call);
      await writeFile(path, original.replace(call, `${call}\n      await $.session.append({ message: { type: "user", content: [{ type: "text", text: "unexpected model row" }] } });`));
    }
    const code = `/** Real bridge responses through the actual vox engine dispatcher; no native paint claim. */
import { expect, mock, test } from "claude-code/testing";
import { idleState, standIn } from "./testing/fake-bridge";
const examples = ${JSON.stringify(examples)};
for (const surface of ${JSON.stringify(surfaces)} as const) {
  for (const sample of examples) {
    test(sample.name + " through bridge -> vox -> ui.log (" + surface + ")", async ($, on) => {
      const clock = mock.clock(on, { now: 1_700_000_000_000 });
      const engine = standIn(on, ${JSON.stringify(CALLER)}, idleState(${JSON.stringify(CALLER)}));
      engine.bridge.nextNotices = sample.notices as unknown[];
      const session = mock.session(on);
      const lines: string[] = [];
      on("ui.log", (_, e) => { lines.push(e.text); return { value: undefined }; });
      await $.session.start({ cwd: "/isolated", surface, isInteractive: true });
      await clock.advance(1000);
      expect(lines).toEqual([sample.line]);
      expect(session.appended()).toEqual([]);
      await clock.advance(1000);
      expect(lines).toEqual([sample.line]);
      await $.session.append({ message: { type: "user", content: [{ type: "text", text: "positive control" }] } });
      expect(session.appended().length).toBe(1);
    });
  }
}
`;
    await writeFile(join(fixture, "hooks/bridge-notice.test.tsx"), code);
    return await exec("claude", ["plugin", "test", fixture], { env: { ...process.env, [ALLOW_PLUGIN_TEST_ENV]: "1" } }).then(
      (result) => ({ code: 0, output: result.stdout + result.stderr }),
      (error: unknown) => {
        if (!(error instanceof Error) || !("code" in error) || typeof error.code !== "number" ||
          !("stdout" in error) || typeof error.stdout !== "string" ||
          !("stderr" in error) || typeof error.stderr !== "string") throw error;
        return { code: error.code, output: error.stdout + error.stderr };
      },
    );
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
}

describe("real bridge outcomes through the engine", () => {
  // The MCP host starts in the hook, as the surface cases' does: its start-up is not what is tested.
  beforeEach(async () => {
    await clientFor(CALLER);
  });

  // This integration includes both real agent entry points and the engine's eight dispatched cases.
  it("real MCP and CLI bridge outcomes reach actual vox ui.log on both engine surfaces", async () => {
    const examples: EngineExample[] = [];
    for (const via of ["mcp", "cli"] as const) {
      await say(via);
      examples.push({ name: `${via} refusal`, notices: (await poll()).notices, line: "🔇 Not spoken (no-live-call): Tests passed. Ready. 😀" });
    }
    expect((await startCall(base, { clientId: "engine-notice-page" })).status).toBe(200);
    for (const via of ["mcp", "cli"] as const) {
      await say(via);
      examples.push({ name: `${via} handoff`, notices: (await poll()).notices, line: "📨 Tests passed. Ready. 😀" });
    }
    const result = await runEngine(examples, ENGINE_SURFACES);
    expect(result.code, result.output).toBe(0);
  }, 15_000);
});

it("a real-bridge engine probe rejects a mutation that adds a model-visible notice row", async () => {
  await postJson(`${base}/api/tools/say`, { replyToken: TEST_REPLY_TOKEN, sessionId: CALLER, text: "Done." });
  const result = await runEngine([{ name: "model-input guard", notices: (await poll()).notices,
    line: "🔇 Not spoken (no-live-call): Done." }], ENGINE_SURFACES, true);
  expect(result.code, result.output).toBe(1);
  expect(result.output).toContain("unexpected model row");
  expect(result.output).toContain("Expected: []");
});
