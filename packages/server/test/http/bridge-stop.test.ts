/**
 * Integration tests for `POST /api/bridge/stop` on a real bridge listening on an ephemeral port:
 * a stop while idle is agreed to and exits once the answer is written; a call that is not idle
 * refuses it with its phase unless the caller says `hangUp`, which ends the call first; browsers
 * (any `Origin`) and non-loopback hosts are refused; only POST exists.
 * An unfinished request on either listener cannot hold an agreed shutdown open.
 *
 * Expected answers are written from the stop contract (`packages/contracts/src/bridge-stop.ts`),
 * not read from program output.
 *
 * @see ../../../contracts/src/bridge-stop.ts
 */
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Router, type Listener } from "../../src/http/router.js";
import type { SurfaceIdentity } from "@agtvox/contracts";
import { DEFAULT_CONFIG } from "../../src/config.js";
import type { SidebandEvents, SidebandLike } from "../../src/openai/live-session.js";
import { SURFACE_COMMANDS_PATH } from "../../src/http/commands-api.js";
import { AgentVoxServer } from "../../src/server.js";
import { socketFetch } from "../../src/socket-http.js";
import { privateHome } from "../support/private-home.js";
import { getWithHost, postJson, postSocketJson, requireSocket, startCall } from "./helpers.js";

/** When true, a new voice transport ignores `session.close` until {@link Voice.releaseClose}, holding a hang-up in "ending". */
let holdClose = false;
let heldVoices: Voice[] = [];
/** When true, a voice transport's `session.close` send throws, as a sideband that has gone away does. */
let throwOnClose = false;
/** Every voice transport the bridge connected, so a test can close one the bridge could not. */
let allVoices: Voice[] = [];

/** A voice transport that needs no model, audio or network. */
class Voice implements SidebandLike {
  isOpen = true;
  /** Closes now, unless a test holds closes open. */
  requestClose(): void {
    if (holdClose) heldVoices.push(this);
    else this.close();
  }
  readonly #close: (() => void)[] = [];
  on<K extends keyof SidebandEvents>(event: K, listener: (...args: SidebandEvents[K]) => void): void {
    const fn: unknown = listener;
    if (event === "close") this.#close.push(fn as () => void);
  }
  send(event: { readonly type: string }): void {
    if (throwOnClose && event.type === "session.close") throw new Error("sideband gone");
    if (event.type === "session.close") this.requestClose();
  }
  close(): void {
    for (const fn of this.#close.splice(0)) fn();
  }
}

let server: AgentVoxServer;
let base: string;
let stopFetch: typeof fetch;
let dir: string;
let exits: number;
/** When set, OpenAI's session creation waits for it, holding a started call in "connecting". */
let creationGate: Promise<void> | null;
/** A held session resolution and its signal that lookup has reached the asynchronous boundary. */
let resolutionGate: { readonly wait: Promise<void>; readonly entered: () => void } | null;
const PAGE: SurfaceIdentity = { host: "page", role: "media", id: "stop-page" };
const BAND: SurfaceIdentity = { host: "claude-code", role: "control", id: "stop-band" };
let commandCount = 0;
/** What the bridge does for `exit`; the default counts. */
let onExit: () => void;
/** Every connection the bridge accepted, server side. */
let serverSockets: Set<Socket>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vox-stop-"));
  exits = 0;
  serverSockets = new Set();
  // eslint-disable-next-line @typescript-eslint/unbound-method -- re-invoked below with the router as `this`
  const realCreateServer = Router.prototype.createServer;
  vi.spyOn(Router.prototype, "createServer").mockImplementation(function (this: Router, listener: Listener) {
    const http = realCreateServer.call(this, listener);
    http.on("connection", (socket) => serverSockets.add(socket));
    return http;
  });
  holdClose = false;
  heldVoices = [];
  throwOnClose = false;
  allVoices = [];
  creationGate = null;
  resolutionGate = null;
  onExit = () => undefined;
  const home = privateHome();
  server = new AgentVoxServer({
    run: "stop-test-run",
    home,
    config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "test-key-not-real", openaiProjectId: "test-project" },
    publicDir: dir,
    presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
    liveSessionDeps: {
      createSession: async () => {
        if (creationGate !== null) await creationGate;
        return { session: { id: "stop-live" }, transport: { type: "webrtc", sdp: "v=0 fake answer" } };
      },
      connect: () => {
        const voice = new Voice();
        allVoices.push(voice);
        return voice;
      },
    },
    socketValidationSupported: () => Promise.resolve(true),
    resolveBoundSession: async (sessionId) => {
      const gate = resolutionGate;
      if (gate !== null) {
        gate.entered();
        await gate.wait;
      }
      return { sessionId, socketPath: join(dir, "no-socket"), token: null, label: "placed fixture", cwd: dir, interrupt: { kind: "none" } };
    },
    exit: () => {
      exits += 1;
      onExit();
    },
  });
  server.bindSession({ sessionId: "stop-session", socketPath: join(dir, "no-socket"), token: null, label: "stop fixture", cwd: dir, interrupt: { kind: "none" } });
  const port = await server.listen();
  base = `http://127.0.0.1:${String(port)}`;
  stopFetch = socketFetch(port, home);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await server.close();
  await rm(dir, { recursive: true, force: true });
});

const STOP = (): string => `${base}/api/bridge/stop`;

/** A stop request from the authenticated terminal listener. */
async function postStop(body: unknown): Promise<{ status: number; body: unknown }> {
  const response = await stopFetch(STOP(), { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}

/** Waits for the exit hook, which runs after the response has been written. */
async function exited(): Promise<number> {
  for (let i = 0; i < 100 && exits === 0; i++) await new Promise((r) => setTimeout(r, 10));
  return exits;
}

/** Posts a surface command and returns the bridge's answer. */
function command(surface: SurfaceIdentity, name: string, args: unknown = {}): Promise<{ status: number; body: unknown }> {
  commandCount += 1;
  const body = {
    surface,
    command: { type: "command", id: `stop-cmd-${String(commandCount)}`, name, args },
  };
  return name === "call.place" ? postSocketJson(requireSocket(server.socketPath), SURFACE_COMMANDS_PATH, body)
    : postJson(`${base}${SURFACE_COMMANDS_PATH}`, body);
}

/** The call phase the bridge publishes. */
async function phase(): Promise<string> {
  const snapshot = await fetch(`${base}/api/surface/snapshot?host=cli&role=launcher&surfaceId=phase`);
  return ((await snapshot.json()) as { state: { call: { phase: string; placement?: { status: string } } } }).state.call.phase;
}

async function until(predicate: () => Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Holds OpenAI's session creation; the returned function releases it. */
function holdCreation(): () => void {
  let release!: () => void;
  creationGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return () => {
    creationGate = null;
    release();
  };
}

/** Holds the next session lookup after it begins; the returned function releases it. */
function holdResolution(): { readonly entered: Promise<void>; readonly release: () => void } {
  let markEntered!: () => void;
  let releaseWait!: () => void;
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    releaseWait = resolve;
  });
  resolutionGate = { wait, entered: markEntered };
  return {
    entered,
    release: () => {
      resolutionGate = null;
      releaseWait();
    },
  };
}

/** Starts a call from the page without waiting for it to finish setting up. */
function startCallUnawaited(): Promise<{ status: number; body: unknown }> {
  return command(PAGE, "call.start", { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 offer" });
}

describe("POST /api/bridge/stop", () => {
  it("agrees to stop while idle, and exits after the answer", async () => {
    const answer = await postStop({});
    expect(answer).toEqual({ status: 200, body: { ok: true, outcome: "stopping", pid: process.pid } });
    expect(await exited()).toBe(1);
  });

  it.each(["tcp", "socket"])("flushes the stop response and finishes shutdown with an incomplete body on %s", async (listener) => {
    const target = listener === "tcp"
      ? { hostname: "127.0.0.1", port: new URL(base).port }
      : { socketPath: requireSocket(server.socketPath) };
    const partial = request({
      ...target,
      agent: false,
      path: SURFACE_COMMANDS_PATH,
      method: "POST",
      headers: { host: "127.0.0.1", "content-length": "2", expect: "100-continue" },
    });
    // Shutdown can reset the connection while the upload is still in progress.
    partial.on("error", () => undefined);
    let closing: Promise<void> | undefined;
    let closed = false;
    onExit = () => {
      closing = server.close().then(() => { closed = true; });
    };
    try {
      // Wait for the listener to acknowledge the HTTP request and leave its body incomplete.
      partial.write("{");
      await once(partial, "continue", { signal: AbortSignal.timeout(1_000) });
      expect(await postStop({})).toEqual({ status: 200, body: { ok: true, outcome: "stopping", pid: process.pid } });
      // Allow one second for the short HTTP drain and the listener close callbacks.
      await expect.poll(() => closed, { timeout: 1_000 }).toBe(true);
    } finally {
      partial.destroy();
      await closing;
    }
  });

  it("treats an empty body as no options", async () => {
    const res = await stopFetch(STOP(), { method: "POST" });
    expect(res.status).toBe(200);
    if (process.platform === "linux") {
      expect(res.headers.get("x-agentvox-process-start")).toMatch(/^\d+$/);
    }
  });

  it("refuses with the phase while a call is live, and stops nothing", async () => {
    expect((await startCall(base, { clientId: "stop-page" })).status).toBe(200);
    const answer = await postStop({});
    expect(answer).toEqual({
      status: 409,
      body: { ok: false, outcome: "call-not-idle", phase: "live", session: "stop fixture" },
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(exits).toBe(0);
    // The bridge still answers, and the call is still up.
    const snapshot = await fetch(`${base}/api/surface/snapshot?host=cli&role=launcher&surfaceId=t`);
    expect(((await snapshot.json()) as { state: { call: { phase: string } } }).state.call.phase).toBe("live");
  });

  it("with hangUp ends the call, then agrees to stop", async () => {
    await startCall(base, { clientId: "stop-page" });
    const answer = await postStop({ hangUp: true });
    expect(answer).toEqual({ status: 200, body: { ok: true, outcome: "stopping", pid: process.pid } });
    expect(await exited()).toBe(1);
    const snapshot = await fetch(`${base}/api/surface/snapshot?host=cli&role=launcher&surfaceId=t`);
    expect(((await snapshot.json()) as { state: { call: { phase: string } } }).state.call.phase).toBe("idle");
  });

  // The refusal covers every phase that is not idle, not only live: stopping from any of them cuts
  // a call someone may be in (or is about to join).
  it("refuses while a call is being set up (connecting), and stops nothing", async () => {
    const release = holdCreation();
    const started = startCallUnawaited();
    await until(async () => (await phase()) === "connecting", "connecting");
    expect(await postStop({})).toEqual({
      status: 409,
      body: { ok: false, outcome: "call-not-idle", phase: "connecting", session: "stop fixture" },
    });
    expect(exits).toBe(0);
    release();
    await started;
  });

  it("refuses while a call is placed and waiting for its page", async () => {
    expect((await command(BAND, "call.place", { sessionId: "placed-session" })).body).toMatchObject({ type: "ack" });
    expect(await postStop({})).toEqual({
      status: 409,
      body: { ok: false, outcome: "call-not-idle", phase: "placed", session: "placed fixture" },
    });
    expect(exits).toBe(0);
  });

  it("refuses while a hang-up is still ending the call", async () => {
    await startCall(base, { clientId: "stop-page" });
    holdClose = true;
    const hangingUp = command(PAGE, "call.hangUp");
    await until(async () => (await phase()) === "ending", "ending");
    expect(await postStop({})).toEqual({
      status: 409,
      body: { ok: false, outcome: "call-not-idle", phase: "ending", session: "stop fixture" },
    });
    expect(exits).toBe(0);
    holdClose = false;
    for (const voice of heldVoices) voice.close();
    await hangingUp;
  });

  it("with hangUp ends a connecting call, then agrees; the held start is rejected as hung up", async () => {
    const release = holdCreation();
    const started = startCallUnawaited();
    await until(async () => (await phase()) === "connecting", "connecting");
    expect(await postStop({ hangUp: true })).toEqual({ status: 200, body: { ok: true, outcome: "stopping", pid: process.pid } });
    release();
    expect((await started).body).toMatchObject({ type: "rejected", message: "The call was hung up while it was being set up." });
    expect(await phase()).toBe("idle");
    expect(await exited()).toBe(1);
  });

  it("with hangUp ends a placed call, then agrees", async () => {
    await command(BAND, "call.place", { sessionId: "placed-session" });
    expect(await postStop({ hangUp: true })).toEqual({ status: 200, body: { ok: true, outcome: "stopping", pid: process.pid } });
    const snapshot = await fetch(`${base}/api/surface/snapshot?host=cli&role=launcher&surfaceId=t`);
    expect(((await snapshot.json()) as { state: { call: { placement: unknown } } }).state.call.placement).toBeNull();
    expect(await exited()).toBe(1);
  });

  // Regression (S4): a call.start that arrived after the stop was agreed and before the process
  // exited came up (live, SDP answered) and the exit then cut it without anyone choosing that.
  it("refuses a call.start and a call.place once the stop was agreed, before the process exits", async () => {
    expect(await postStop({})).toEqual({ status: 200, body: { ok: true, outcome: "stopping", pid: process.pid } });
    // The test's exit hook leaves the bridge up, as the real one is for the moments before it exits.
    expect((await startCallUnawaited()).body).toMatchObject({
      type: "rejected",
      reason: "not-allowed-now",
      message: "The bridge is stopping.",
    });
    expect(await phase()).toBe("idle");
    expect((await command(BAND, "call.place", { sessionId: "placed-session" })).body).toMatchObject({
      type: "rejected",
      reason: "not-allowed-now",
      message: "The bridge is stopping.",
    });
  });

  it("refuses a pending call placement when its session lookup finishes after stop is accepted", async () => {
    const lookup = holdResolution();
    const placing = command(BAND, "call.place", { sessionId: "pending-placement-session" });
    await lookup.entered;

    expect(await postStop({})).toEqual({ status: 200, body: { ok: true, outcome: "stopping", pid: process.pid } });
    lookup.release();

    expect((await placing).body).toMatchObject({
      type: "rejected",
      reason: "not-allowed-now",
      message: "The bridge is stopping.",
    });
    expect(server.boundSession?.sessionId).toBe("stop-session");
    expect(server.stateStore.state.call.placement).toBeNull();
  });

  // Regression (S4, hang-up path): the flag must be set before the hang-up, so a start that
  // arrives once a `--hang-up` stop was agreed cannot bring up a call the exit then cuts.
  it("refuses a call.start once a hang-up stop was agreed, before the process exits", async () => {
    await startCall(base, { clientId: "stop-page" });
    expect(await postStop({ hangUp: true })).toEqual({ status: 200, body: { ok: true, outcome: "stopping", pid: process.pid } });
    expect((await startCallUnawaited()).body).toMatchObject({
      type: "rejected",
      reason: "not-allowed-now",
      message: "The bridge is stopping.",
    });
    expect(await phase()).toBe("idle");
  });

  // Regression (S4, hang-up path): a second page pressing Call while the hang-up is still ending
  // the call must be refused too, not only after the hang-up finished.
  it("refuses a call.start from a second page while a hang-up stop is still ending the call", async () => {
    await startCall(base, { clientId: "stop-page" });
    holdClose = true;
    const stopping = postStop({ hangUp: true });
    await until(async () => (await phase()) === "ending", "ending");
    expect((await command({ host: "page", role: "media", id: "second-page" }, "call.start", { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 offer" })).body).toMatchObject({
      type: "rejected",
      reason: "not-allowed-now",
    });
    holdClose = false;
    for (const voice of heldVoices) voice.close();
    expect((await stopping).status).toBe(200);
    expect(await phase()).toBe("idle");
  });

  // Regression (S4): when the hang-up fails, nothing stops, and the bridge must not keep refusing
  // every call as "stopping" until restarted.
  it("answers 500 without exiting when the hang-up throws, and takes calls again afterwards", async () => {
    await startCall(base, { clientId: "stop-page" });
    throwOnClose = true;
    const answer = await postStop({ hangUp: true });
    expect(answer.status).toBe(500);
    await new Promise((r) => setTimeout(r, 50));
    expect(exits).toBe(0);
    throwOnClose = false;
    for (const voice of allVoices) voice.close();
    await until(async () => (await phase()) === "idle", "idle");
    expect((await startCallUnawaited()).body).toMatchObject({ type: "ack" });
    expect(await phase()).toBe("live");
    await command(PAGE, "call.hangUp");
    await until(async () => (await phase()) === "idle", "idle after hang-up");
    expect((await command(BAND, "call.place", { sessionId: "placed-session" })).body).toMatchObject({ type: "ack" });
    expect(exits).toBe(0);
  });

  it("never agrees to a stop and also brings a concurrent call.start up", async () => {
    const [stopAnswer, startAnswer] = await Promise.all([postStop({}), startCallUnawaited()]);
    const started = (startAnswer.body as { type: string }).type === "ack";
    // Exactly one wins: a stop agreed means no call came up; a call that came up means the stop was refused.
    expect(stopAnswer.status === 200).toBe(!started);
    expect(await phase()).toBe(started ? "live" : "idle");
  });

  // N1: the exit may tear the process (and every socket) down at once, so it must run only after
  // the answer has been flushed to the client.
  it("exits only after the answer reached the client, even if exiting destroys the sockets at once", async () => {
    // The bridge's own (server-side) sockets, which a real process exit would tear down at once.
    onExit = () => {
      for (const socket of serverSockets) socket.destroy();
    };
    const answer = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = request({ socketPath: requireSocket(server.socketPath), path: "/api/bridge/stop", method: "POST", headers: { host: "127.0.0.1", "content-type": "application/json" } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") });
        });
        res.on("error", reject);
      });
      req.on("error", reject);
      req.end("{}");
    });
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toEqual({ ok: true, outcome: "stopping", pid: process.pid });
    expect(await exited()).toBe(1);
  });

  // N2: a client that gives up while the bridge is still deciding (a hang-up closing the call) has
  // already fired `close`; the agreed exit must still happen.
  it("still exits when the client disconnected before the answer was ready", async () => {
    await startCall(base, { clientId: "stop-page" });
    holdClose = true;
    const req = request({ socketPath: requireSocket(server.socketPath), path: "/api/bridge/stop", method: "POST", headers: { host: "127.0.0.1", "content-type": "application/json" } });
    req.on("error", () => undefined);
    req.end(JSON.stringify({ hangUp: true }));
    await until(async () => (await phase()) === "ending", "ending");
    req.destroy();
    await new Promise((r) => setTimeout(r, 50));
    holdClose = false;
    for (const voice of heldVoices) voice.close();
    expect(await exited()).toBe(1);
  });

  it("refuses a request that carries any Origin, even the bridge's own", async () => {
    for (const origin of ["https://evil.example", base]) {
      const res = await stopFetch(STOP(), { method: "POST", headers: { origin, "content-type": "application/json" }, body: "{}" });
      expect(res.status).toBe(403);
    }
    await new Promise((r) => setTimeout(r, 50));
    expect(exits).toBe(0);
  });

  it("refuses a non-loopback Host", async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({ socketPath: requireSocket(server.socketPath), path: "/api/bridge/stop", method: "POST", setHost: false, headers: { host: "evil.example", "content-type": "application/json" } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end("{}");
    });
    expect(status).toBe(403);
    expect(exits).toBe(0);
  });

  it("does not exist for GET", async () => {
    expect((await getWithHost(base, "/api/bridge/stop", "127.0.0.1")).status).toBe(404);
    expect(exits).toBe(0);
  });

  it.each([["unknown field", { hangUp: true, force: true }], ["wrong type", { hangUp: "yes" }], ["not an object", "[1]"]])(
    "refuses an invalid body (%s)",
    async (_name, body) => {
      const answer = await postStop(body);
      expect(answer.status).toBe(400);
      expect(exits).toBe(0);
    },
  );

  it("exits only once when asked twice", async () => {
    await postStop({});
    await postStop({});
    await exited();
    await new Promise((r) => setTimeout(r, 50));
    expect(exits).toBe(1);
  });
});

describe("a bridge built without an exit", () => {
  it("leaves the stop route unmounted on the private socket", async () => {
    const home = privateHome();
    const bare = new AgentVoxServer({ run: "bare", home, config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "k", openaiProjectId: "p" }, publicDir: dir });
    try {
      const fetchFromBare = socketFetch(await bare.listen(), home);
      const response = await fetchFromBare("http://127.0.0.1/api/bridge/stop", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(response.status).toBe(404);
      expect(await response.text()).toBe("not found");
    } finally {
      await bare.close();
    }
  });
});
