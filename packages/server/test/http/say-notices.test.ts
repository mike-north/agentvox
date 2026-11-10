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
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import type { SidebandEvents, SidebandLike } from "../../src/openai/live-session.js";
import { AgentVoxServer } from "../../src/server.js";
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
