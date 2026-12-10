/**
 * `POST /api/tools/ready` through the real bridge and router: an agent gets a call ready for its
 * own session. Expected outcomes come from `readyResultSchema`'s comment in the contracts package
 * and the plan in docs/superpowers/specs/2026-12-09-ready-call.md: `ready` may bind an idle
 * bridge, and never starts, places, moves or ends a call.
 *
 * @see ../../../../docs/superpowers/specs/2026-12-09-ready-call.md
 */
import { mkdtempSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bridgeSocketPath, type BridgeState, type SurfaceIdentity } from "@agtvox/contracts";
import type { ConnectClientEvent } from "openai/resources/live/sideband/sideband";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BoundSession } from "../../src/claude/bound-session.js";
import { SessionResolutionError } from "../../src/claude/sessions.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { focusPage } from "../../src/host/browser-tabs.js";
import { SURFACE_COMMANDS_PATH } from "../../src/http/commands-api.js";
import type { LiveSessionDeps, SidebandEvents, SidebandLike } from "../../src/openai/live-session.js";
import { AgentVoxServer, READY_SERVER_DEADLINE_MS } from "../../src/server.js";
import { privateHome } from "../support/private-home.js";
import { postJson, postSocketJson } from "./helpers.js";

/** A sideband that accepts everything and closes when asked. */
class FakeSideband implements SidebandLike {
  isOpen = true;
  readonly #onClose: (() => void)[] = [];
  open = true;

  on<K extends keyof SidebandEvents>(event: K, listener: (...args: SidebandEvents[K]) => void): void {
    // Only the close channel matters here; TypeScript cannot narrow K across the generic index.
    const l: unknown = listener;
    if (event === "close") this.#onClose.push(l as () => void);
  }

  send(event: ConnectClientEvent): void {
    if (event.type === "session.close") this.close();
  }

  close(): void {
    this.open = false;
    for (const l of this.#onClose.splice(0)) l();
  }
}

const PAGE: SurfaceIdentity = { host: "page", role: "media", id: "p1" };
const BAND: SurfaceIdentity = { host: "claude-code", role: "control", id: "band-1" };

let server: AgentVoxServer;
let baseUrl: string;
let socketPath: string;
let sidebands: FakeSideband[];
let resolveBound: (sessionId: string) => Promise<BoundSession>;
let commandId = 0;

function sessionFor(sessionId: string): BoundSession {
  return { sessionId, socketPath: `/tmp/cc-socks/${sessionId}.sock`, token: "tok-test-not-real", label: `proj-${sessionId}`, cwd: `/x/proj-${sessionId}`, interrupt: { kind: "none" } };
}

async function start(openaiApiKey = "test-key-not-real"): Promise<void> {
  sidebands = [];
  resolveBound = (id) => Promise.resolve(sessionFor(id));
  const deps: LiveSessionDeps = {
    createSession: () => Promise.resolve({ session: { id: "live_1" }, transport: { type: "webrtc", sdp: "v=0 answer" } }),
    connect: () => {
      const sideband = new FakeSideband();
      sidebands.push(sideband);
      return sideband;
    },
  };
  const home = privateHome();
  server = new AgentVoxServer({
    config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey, openaiProjectId: "test-project" },
    publicDir: mkdtempSync(join(tmpdir(), "agentvox-public-")),
    home,
    liveSessionDeps: deps,
    socketValidationSupported: () => Promise.resolve(true),
    validateSessionSocket: () => Promise.resolve(process.pid),
    resolveBoundSession: (id) => resolveBound(id),
    rereadVoiceSettings: () => ({ openaiApiKey, openaiProjectId: "test-project" }),
    presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
  });
  const port = await server.listen();
  baseUrl = `http://127.0.0.1:${String(port)}`;
  socketPath = bridgeSocketPath(home, port);
}

beforeEach(() => start());
afterEach(() => server.close());

function ready(sessionId: string): Promise<{ status: number; body: unknown }> {
  return postSocketJson(socketPath, "/api/tools/ready", { sessionId });
}

function send(surface: SurfaceIdentity, name: string, args: unknown = {}): Promise<{ status: number; body: unknown }> {
  commandId += 1;
  const body = { surface, command: { type: "command", id: `c${String(commandId)}`, name, args } };
  return name === "call.place" ? postSocketJson(socketPath, SURFACE_COMMANDS_PATH, body)
    : postJson(`${baseUrl}${SURFACE_COMMANDS_PATH}`, body);
}

function state(): BridgeState {
  return server.stateStore.state;
}

/** Synchronizes the browser command and request without relying on how fast either starts. */
function gate<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/** Binds `sessionId` and puts a laptop call up on it from the page. */
async function liveCallOn(sessionId: string): Promise<void> {
  server.bindSession(sessionFor(sessionId));
  expect((await send(PAGE, "call.start", { bindingGeneration: state().session?.bindingGeneration, sdpOffer: "v=0 offer\r\n" })).body).toMatchObject({ type: "ack" });
  expect(state().call.phase).toBe("live");
}

describe("POST /api/tools/ready", () => {
  it("binds an idle bridge to the asking session and starts nothing", async () => {
    const res = await ready("s-thread");
    expect(res).toEqual({ status: 200, body: { outcome: "ready", session: { label: "proj-s-thread" }, pageRaised: false } });
    expect(state().session?.id).toBe("s-thread");
    expect(state().call).toMatchObject({ phase: "idle", placement: null });
    expect(sidebands).toHaveLength(0);
  });

  it("moves an idle binding off another session that has no call", async () => {
    server.bindSession(sessionFor("s-terminal"));
    expect((await ready("s-thread")).body).toMatchObject({ outcome: "ready" });
    expect(state().session?.id).toBe("s-thread");
  });

  it("cancels the active browser command on disconnect after binding commits", async () => {
    const decisionDeadline = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const deadlines = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      ms === READY_SERVER_DEADLINE_MS ? decisionDeadline.signal : timeout(ms));
    const entered = gate<AbortSignal | undefined>();
    const release = gate<undefined>();
    const completed = gate<boolean>();
    const raised: string[] = [];
    const focus = vi.spyOn(server, "focusPage").mockImplementation(async (callableOnly, signal) => {
      const result = await focusPage(baseUrl, async (file, args, commandSignal) => {
        if (file === "pgrep") return "123\n";
        entered.resolve(commandSignal);
        await release.promise;
        commandSignal?.throwIfAborted();
        raised.push(args[2] ?? "");
        return "focused\n";
      }, "darwin", callableOnly, signal);
      completed.resolve(result);
      return result;
    });
    const req = request({
      socketPath,
      path: "/api/tools/ready",
      method: "POST",
      headers: { host: "127.0.0.1", "content-type": "application/json" },
    });
    req.on("error", () => { /* The client deliberately closes before receiving an answer. */ });
    req.end(JSON.stringify({ sessionId: "s-thread" }));
    try {
      const commandSignal = await entered.promise;
      expect(state().session?.id).toBe("s-thread");
      // The decision is complete. The browser search has its own deadline.
      decisionDeadline.abort();
      expect(commandSignal?.aborted).toBe(false);
      req.destroy();
      await vi.waitFor(() => { expect(commandSignal?.aborted).toBe(true); }, 750);
    } finally {
      req.destroy();
      release.resolve(undefined);
      focus.mockRestore();
      deadlines.mockRestore();
    }
    expect(await completed.promise).toBe(false);
    expect(raised).toEqual([]);
    expect(state().session?.id).toBe("s-thread");
    expect(state().call.phase).toBe("idle");
  });

  it("refuses a delayed Call offer after ready replaces the binding selected at the press", async () => {
    await ready("s-original");
    const bindingGeneration = state().session?.bindingGeneration;
    expect(bindingGeneration).toBeTypeOf("number");
    await ready("s-replacement");
    const stale = await send(PAGE, "call.start", { sdpOffer: "v=0 offer\r\n", bindingGeneration });
    expect(stale.body).toMatchObject({ type: "rejected", reason: "not-allowed-now", message: "The selected session changed. Press Call again." });
    expect(state().session?.id).toBe("s-replacement");
    expect(state().call.phase).toBe("idle");
    expect(sidebands).toHaveLength(0);
    const current = await send(PAGE, "call.start", {
      sdpOffer: "v=0 offer\r\n", bindingGeneration: state().session?.bindingGeneration,
    });
    expect(current.body).toMatchObject({ type: "ack" });
    expect(state().call.phase).toBe("live");
  });

  it("bug: a delayed Call offer cannot start after its selected binding retires", async () => {
    const selected = sessionFor("s-original");
    expect((await ready("s-original")).body).toMatchObject({ outcome: "ready" });
    const bindingGeneration = state().session?.bindingGeneration;
    expect(bindingGeneration).toBeTypeOf("number");

    // The retirement completes while the page still holds the generation captured at the press.
    const retirement = await postSocketJson(socketPath, "/api/session-retirement", {
      sessionId: selected.sessionId, socketPath: selected.socketPath, sequence: 1,
    });
    expect(retirement.status).toBe(200);
    expect(server.boundSession).toBeNull();
    expect.soft(state().session).toBeNull();

    const stale = await send(PAGE, "call.start", { sdpOffer: "v=0 offer\r\n", bindingGeneration });
    expect(stale.body).toMatchObject({ type: "rejected", reason: "not-allowed-now", message: "The selected session changed. Press Call again." });
    expect(state().call.phase).toBe("idle");
    expect(sidebands).toHaveLength(0);
  });

  it("answers ready again, changing nothing, when already bound here with no call", async () => {
    await ready("s-thread");
    const rev = server.stateStore.rev;
    expect((await ready("s-thread")).body).toMatchObject({ outcome: "ready", session: { label: "proj-s-thread" } });
    expect(server.stateStore.rev).toBe(rev);
  });

  it("leaves a live call on another session alone and names it (busy)", async () => {
    await liveCallOn("s-other");
    const res = await ready("s-thread");
    expect(res.body).toEqual({ outcome: "busy", starting: false, session: { label: "proj-s-other" } });
    expect(state().session?.id).toBe("s-other");
    expect(state().call.phase).toBe("live");
    expect(sidebands[0]?.open).toBe(true);
  });

  it("leaves a call placed from another session alone, saying it is starting", async () => {
    expect((await send(BAND, "call.place", { sessionId: "s-other" })).body).toMatchObject({ type: "ack" });
    const res = await ready("s-thread");
    expect(res.body).toEqual({ outcome: "busy", starting: true, session: { label: "proj-s-other" } });
    expect(state().session?.id).toBe("s-other");
    expect(state().call.placement?.status).toBe("waiting");
  });

  it("answers here when the call is already on the asking session", async () => {
    await liveCallOn("s-thread");
    expect((await ready("s-thread")).body).toEqual({ outcome: "here", session: { label: "proj-s-thread" }, pageRaised: false });
    expect(state().call.phase).toBe("live");
  });

  it("answers unknown-session and keeps the binding when the session cannot be found", async () => {
    server.bindSession(sessionFor("s-terminal"));
    resolveBound = () => Promise.reject(new SessionResolutionError("No such session."));
    const res = await ready("s-gone");
    expect(res.body).toMatchObject({ outcome: "unknown-session" });
    expect(state().session?.id).toBe("s-terminal");
  });

  it("is refused on the TCP listener, where a browser or another host's peer could reach it", async () => {
    const res = await fetch(`${baseUrl}/api/tools/ready`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: "s-thread" }) });
    expect(res.status).toBe(404);
    expect(state().session).toBeNull();
  });

  it("refuses a body that names no session", async () => {
    expect((await postSocketJson(socketPath, "/api/tools/ready", {})).status).toBe(400);
  });
});

describe("POST /api/tools/ready without voice settings", () => {
  beforeEach(async () => {
    await server.close();
    await start("");
  });

  it("answers unavailable and binds nothing, since Call could not work", async () => {
    const res = await ready("s-thread");
    expect(res.body).toMatchObject({ outcome: "unavailable" });
    expect((res.body as { message: string }).message).toContain("OPENAI_API_KEY");
    expect(state().session).toBeNull();
  });
});

describe("ready against changes made while it looks the session up", () => {
  /** Holds the session lookup until the test releases it, as a slow inbox check would. */
  function holdLookup(): { readonly entered: Promise<void>; readonly release: () => void } {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    resolveBound = async (id) => {
      enter();
      await waiting;
      return sessionFor(id);
    };
    return { entered, release };
  }

  it("binds nothing when a page starts a call on the bound session during the lookup", async () => {
    server.bindSession(sessionFor("s-other"));
    const held = holdLookup();
    const pending = ready("s-thread");
    await held.entered;
    expect((await send(PAGE, "call.start", { bindingGeneration: state().session?.bindingGeneration, sdpOffer: "v=0 offer\r\n" })).body).toMatchObject({ type: "ack" });
    held.release();
    expect((await pending).body).toEqual({ outcome: "busy", starting: false, session: { label: "proj-s-other" } });
    expect(state().session?.id).toBe("s-other");
    expect(state().call.phase).toBe("live");
  });

  it("releases the session-choice queue on abandonment before a stalled ready lookup finishes", async () => {
    server.bindSession(sessionFor("s-other"));
    const held = holdLookup();
    const caller = new AbortController();
    const pending = server.readyCall("s-thread", caller.signal);
    await held.entered;
    caller.abort();
    const placing = send(BAND, "call.place", { sessionId: "s-other" });
    try {
      await vi.waitFor(() => { expect(state().call.placement?.status).toBe("waiting"); });
      expect((await placing).body).toMatchObject({ type: "ack", result: { outcome: "placing" } });
      expect(await pending).toMatchObject({ outcome: "unavailable" });
    } finally {
      held.release();
      await placing;
    }
    // Drain the abandoned lookup's continuations before checking that it cannot change the binding.
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    expect(state().session?.id).toBe("s-other");
    expect(state().call.placement?.status).toBe("waiting");
  });

  it("binds nothing when the bridge starts stopping during the lookup", async () => {
    const held = holdLookup();
    const pending = server.readyCall("s-thread");
    await held.entered;
    const closing = server.close();
    held.release();
    expect(await pending).toMatchObject({ outcome: "unavailable" });
    await closing;
    expect(state().session).toBeNull();
  });
});

describe("ready on a host that finds sessions by listing", () => {
  beforeEach(async () => {
    await server.close();
    const home = privateHome();
    server = new AgentVoxServer({
      config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "test-key-not-real", openaiProjectId: "test-project" },
      publicDir: mkdtempSync(join(tmpdir(), "agentvox-public-")),
      home,
      socketValidationSupported: () => Promise.resolve(false),
      // The listing matches names as well as ids: an absent id that names another session finds it.
      resolveListedSession: () => Promise.resolve(sessionFor("s-someone-else")),
      presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
    });
    const port = await server.listen();
    socketPath = bridgeSocketPath(home, port);
  });

  it("bug: binds only the caller's exact session, never one the listing matched by name", async () => {
    expect((await ready("s-thread")).body).toMatchObject({ outcome: "unknown-session" });
    expect(state().session).toBeNull();
  });
});
