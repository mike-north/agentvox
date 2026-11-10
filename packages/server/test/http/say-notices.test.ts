/**
 * Bridge-origin notices use a real loopback listener and both actual agent entry points.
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
import { PUNCTUATION_AT_CAP } from "../say-texts.js";
import { getWithHost, postJson, startCall } from "./helpers.js";

const exec = promisify(execFile);
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const BIN = join(ROOT, "bin/vox");
const PLUGIN = fileURLToPath(new URL("../../../../agent-plugins/vox", import.meta.url));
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
const clients: Client[] = [];
const mcpClients = new Map<string, Client>();

/** An explicit session binding with no inbox traffic or real process probing. */
function bind(sessionId: string | null = CALLER): void {
  server.bindSession({ sessionId, socketPath: join(dir, "not-a-live-socket"), token: null,
    label: "notice fixture", cwd: dir, interrupt: { kind: "none" } });
}

/** Headers resolve only when the server has admitted an active notice request. */
function listen(sessionId = CALLER, signal?: AbortSignal): Promise<Response> {
  const url = `${base}/api/surface/say-notice?${new URLSearchParams({ sessionId }).toString()}`;
  return fetch(url, signal === undefined ? {} : { signal });
}

/** Performs one real MCP or CLI call with exactly the same attempted text. */
async function say(via: "mcp" | "cli", text = TEXT, sessionId = CALLER): Promise<unknown> {
  const port = new URL(base).port;
  if (via === "cli") {
    // Variables, a pipe and redirected output must not affect notice text or attribution.
    const file = join(dir, "cli-result.txt");
    const result = await exec("bash", ["-c", 'reply=$1; printf "%s" "$reply" | bash "$2" say > "$3"',
      "--", text, BIN, file], { env: { ...process.env, VOX_PORT: port, CLAUDE_CODE_SESSION_ID: sessionId } });
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    return readFile(file, "utf8");
  }
  return (await clientFor(sessionId)).callTool({ name: "say", arguments: { text } });
}

/** Starts the MCP host before opening a bounded notice window; startup is not delivery latency. */
async function clientFor(sessionId: string): Promise<Client> {
  const known = mcpClients.get(sessionId);
  if (known !== undefined) return known;
  const client = new Client({ name: "notice-test", version: "0.0.0" });
  clients.push(client);
  await client.connect(new StdioClientTransport({ command: process.execPath,
    args: ["--import", "tsx", join(ROOT, "src/mcp/voice-tools.ts")], cwd: ROOT,
    env: { VOX_PORT: new URL(base).port, CLAUDE_CODE_SESSION_ID: sessionId }, stderr: "pipe" }));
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
      { env: { ...process.env, VOX_PORT: port, CLAUDE_CODE_SESSION_ID: CALLER } }).then(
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
      args: ["--import", "tsx", join(ROOT, "src/mcp/voice-tools.ts")], cwd: ROOT,
      env: { VOX_PORT: port, CLAUDE_CODE_SESSION_ID: CALLER }, stderr: "pipe" }));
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
  server = new AgentVoxServer({ run: "notice-test-run", config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false,
    openaiApiKey: "test-key-not-real", openaiProjectId: "test-project" }, publicDir: dir,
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

describe.each(["mcp", "cli"] as const)("%s say notices", (via) => {
  beforeEach(async () => {
    if (via === "mcp") await Promise.all([clientFor(CALLER), clientFor(OTHER)]);
  });
  it("emits the exact handoff text only to the active bound waiter", async () => {
    expect((await startCall(base, { clientId: "notice-page" })).status).toBe(200);
    const response = await listen();
    await say(via);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ notice: { run: server.stateStore.run, sessionId: CALLER, text: TEXT, outcome: "sent" } });
  });
  it("reports no-live-call from the same bridge outcome on both surfaces", async () => {
    const response = await listen();
    await say(via);
    expect(await response.json()).toEqual({ notice: { run: server.stateStore.run, sessionId: CALLER, text: TEXT, outcome: "no-live-call" } });
  });
  it("never routes another caller's text into the bound session", async () => {
    const response = await listen();
    await say(via, "Another session's private reply.", OTHER);
    expect(await response.json()).toEqual({ notice: null });
  });
});

describe.each(["mcp", "cli"] as const)("%s say notices beyond the handoff", (via) => {
  // A refusal counts only when the bridge received the call. The CLI leaves the voice model's token
  // budget to the bridge, so its refusal is shown as invalid-input with the attempted text. The MCP
  // host enforces the same shared schema before any request, so the bridge never sees that call
  // and nothing is shown; the tool result is its existing error in both cases.
  it("shows invalid-input only where the bridge itself refused, and leaves the tool result unchanged", async () => {
    if (via === "mcp") await clientFor(CALLER);
    const response = await listen();
    const result = await sayResult(via, PUNCTUATION_AT_CAP);
    if (via === "cli") {
      expect(await response.json()).toEqual({ notice: { run: server.stateStore.run, sessionId: CALLER,
        text: PUNCTUATION_AT_CAP, outcome: "invalid-input" } });
      const refusal = sayTooManyTokensMessage(estimateSayTokens(PUNCTUATION_AT_CAP));
      expect(result).toEqual({ code: 2, out: "", err: `vox: ${refusal}\n` });
    } else {
      expect(await response.json()).toEqual({ notice: null });
      expect(result.code).toBe(1);
    }
  });
  it("produces no notice and keeps the not-running result when the bridge is down", async () => {
    const port = await unusedPort();
    const result = await sayResult(via, "Nobody is listening.", port);
    expect(result).toEqual({ code: 0, out: via === "cli" ? `${bridgeNotRunningMessage(Number(port))}\n`
      : bridgeNotRunningMessage(Number(port)), err: "" });
    // The running bridge, which never saw the call, has nothing to show a later listener.
    expect(await (await listen()).json()).toEqual({ notice: null });
  });
});

it("ends an unanswered request with no notice after its bounded hold", async () => {
  const started = Date.now();
  const response = await listen();
  expect(await response.json()).toEqual({ notice: null });
  const heldMs = Date.now() - started;
  expect(heldMs).toBeGreaterThanOrEqual(700);
  expect(heldMs).toBeLessThan(2000);
});
// Bug guard: the mod used to open one request per tick, so replies arriving between requests were
// dropped. A client that opens the next request as soon as each ends hears every reply.
it("delivers every reply to a client that re-opens its request as each one ends", async () => {
  for (const text of ["First.", "Second.", "Third.", "Fourth."]) {
    const response = await listen();
    await postJson(`${base}/api/tools/say`, { sessionId: CALLER, text });
    expect(await response.json()).toEqual({ notice: { run: server.stateStore.run, sessionId: CALLER, text, outcome: "no-live-call" } });
  }
});

it("does not replay an attempt that happened without a waiter", async () => {
  await postJson(`${base}/api/tools/say`, { sessionId: CALLER, text: "Before connection." });
  const response = await listen();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ notice: null });
});
it("admits one waiter, rejects a second, and consumes only one new attempt", async () => {
  const first = await listen();
  expect(first.headers.get("cache-control")).toBe("no-store");
  const second = await listen();
  expect(second.status).toBe(409);
  await second.text();
  await postJson(`${base}/api/tools/say`, { sessionId: CALLER, text: "Once." });
  expect(await first.json()).toEqual({ notice: { run: server.stateStore.run, sessionId: CALLER, text: "Once.", outcome: "no-live-call" } });
  expect(await (await listen()).json()).toEqual({ notice: null });
});
it("discards a disconnected waiter's opportunity and has no replay", async () => {
  const controller = new AbortController();
  const first = await listen(CALLER, controller.signal);
  const body = first.text();
  controller.abort();
  await expect(body).rejects.toThrow();
  await postJson(`${base}/api/tools/say`, { sessionId: CALLER, text: "While disconnected." });
  expect(await (await listen()).json()).toEqual({ notice: null });
});
it.each([OTHER, CALLER, null])("an explicit rebind to %s cancels the old request", async (next) => {
  const first = await listen();
  bind(next);
  await postJson(`${base}/api/tools/say`, { sessionId: CALLER, text: "After rebind." });
  expect(await first.json()).toEqual({ notice: null });
});
it("refuses unknown callers, unknown bindings and mismatched request sessions", async () => {
  const other = await listen(OTHER);
  expect(await other.json()).toEqual({ notice: null });
  bind(null);
  expect(await (await listen()).json()).toEqual({ notice: null });
});
it("does not attribute a say with a missing caller to a known bound session", async () => {
  const response = await listen();
  await postJson(`${base}/api/tools/say`, { text: "Unknown sender." });
  expect(await response.json()).toEqual({ notice: null });
});
it("reports an attributable bridge validation refusal without changing the HTTP error", async () => {
  const response = await listen();
  const rejected = await postJson(`${base}/api/tools/say`, { sessionId: CALLER, text: "   " });
  expect(rejected.status).toBe(400);
  expect(await response.json()).toEqual({ notice: { run: server.stateStore.run, sessionId: CALLER, text: "   ", outcome: "invalid-input" } });
});
it("shutdown releases an active request without a notice", async () => {
  const response = await listen();
  const body = response.json();
  await server.close();
  expect(await body).toEqual({ notice: null });
});
it("rejects malformed or ambiguous queries without changing snapshot semantics", async () => {
  for (const query of ["", "sessionId=", "sessionId=a&extra=x", "sessionId=a&sessionId=b"]) {
    const response = await fetch(`${base}/api/surface/say-notice?${query}`);
    expect(response.status).toBe(400);
    await response.text();
  }
  const response = await fetch(`${base}/api/surface/snapshot?host=claude-code&role=control&surfaceId=b`);
  const raw: unknown = await response.json();
  expect(raw).toMatchObject({ answers: [], state: { session: { id: CALLER } } });
  expect(raw).not.toHaveProperty("notice");
});

/** One live bridge response and its independently specified visible line for engine integration. */
interface EngineExample {
  readonly name: string;
  readonly response: string;
  readonly line: string;
}

/**
 * Loads byte-for-byte current plugin modules into the real engine test dispatcher. HTTP responder
 * fixtures are real responses captured above; model-history recording remains the kit's, not a
 * fabricated session.messages API. No host session, transcript or live port is accessed.
 */
async function runEngine(examples: readonly EngineExample[], injectModelRow = false): Promise<{ code: number; output: string }> {
  const fixture = await mkdtemp(join(tmpdir(), "vox-notice-engine-"));
  try {
    await mkdir(join(fixture, ".claude-plugin"));
    await cp(join(PLUGIN, ".claude-plugin/plugin.json"), join(fixture, ".claude-plugin/plugin.json"));
    await cp(join(PLUGIN, "types"), join(fixture, "types"), { recursive: true });
    await cp(join(PLUGIN, "hooks"), join(fixture, "hooks"), { recursive: true,
      filter: (file) => !/\.(?:test|spec)\.[jt]sx?$/.test(file) });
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
for (const surface of ["terminal", "desktop"] as const) {
  for (const sample of examples) {
    test(sample.name + " through bridge -> vox -> ui.log (" + surface + ")", async ($, on) => {
      const clock = mock.clock(on, { now: 1_700_000_000_000 });
      const engine = standIn(on, ${JSON.stringify(CALLER)}, idleState(${JSON.stringify(CALLER)}));
      engine.bridge.run = ${JSON.stringify(server.stateStore.run)};
      engine.bridge.nextNoticeBody = sample.response;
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
    return await exec("claude", ["plugin", "test", fixture]).then(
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

it("real MCP and CLI bridge outcomes reach actual vox ui.log on both engine surfaces", async () => {
  await clientFor(CALLER);
  const examples: EngineExample[] = [];
  for (const via of ["mcp", "cli"] as const) {
    const response = await listen();
    await say(via);
    examples.push({ name: `${via} refusal`, response: await response.text(), line: "🔇 Not spoken (no-live-call): Tests passed. Ready. 😀" });
  }
  expect((await startCall(base, { clientId: "engine-notice-page" })).status).toBe(200);
  for (const via of ["mcp", "cli"] as const) {
    const response = await listen();
    await say(via);
    examples.push({ name: `${via} handoff`, response: await response.text(), line: "🔊 Tests passed. Ready. 😀" });
  }
  const result = await runEngine(examples);
  expect(result.code, result.output).toBe(0);
});

it("a real-bridge engine probe rejects a mutation that adds a model-visible notice row", async () => {
  const response = await listen();
  await postJson(`${base}/api/tools/say`, { sessionId: CALLER, text: "Done." });
  const result = await runEngine([{ name: "model-input guard", response: await response.text(),
    line: "🔇 Not spoken (no-live-call): Done." }], true);
  expect(result.code, result.output).toBe(1);
  expect(result.output).toContain("unexpected model row");
  expect(result.output).toContain("Expected: []");
});


it("keeps notice reads behind loopback Host and Origin guards", async () => {
  const path = `/api/surface/say-notice?sessionId=${CALLER}`;
  expect((await getWithHost(base, path, "foreign.example")).status).toBe(403);
  const response = await fetch(base + path, { headers: { origin: "https://foreign.example" } });
  expect(response.status).toBe(403);
  await response.text();
});


it("validation errors cannot carry another or unknown caller's text to the bound waiter", async () => {
  const response = await listen();
  for (const sessionId of [OTHER, null]) {
    const rejected = await postJson(`${base}/api/tools/say`, { sessionId, text: "private".repeat(200) });
    expect(rejected.status).toBe(400);
  }
  expect(await response.json()).toEqual({ notice: null });
});
it("unparseable or non-text payloads create no invented notice", async () => {
  const response = await listen();
  const malformed = await fetch(`${base}/api/tools/say`, { method: "POST", headers: { "content-type": "application/json" }, body: "{" });
  expect(malformed.status).toBe(400);
  await malformed.text();
  expect((await postJson(`${base}/api/tools/say`, { sessionId: CALLER, text: 12 })).status).toBe(400);
  expect(await response.json()).toEqual({ notice: null });
});
