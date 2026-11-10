/**
 * Integration tests for `POST /api/bridge/stop` on a real bridge listening on an ephemeral port:
 * a stop while idle is agreed to and exits once the answer is written; a call that is not idle
 * refuses it with its phase unless the caller says `hangUp`, which ends the call first; browsers
 * (any `Origin`) and non-loopback hosts are refused; only POST exists.
 *
 * Expected answers are written from the stop contract (`packages/contracts/src/bridge-stop.ts`),
 * not read from program output.
 *
 * @see ../../../contracts/src/bridge-stop.ts
 */
import { mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import type { SidebandEvents, SidebandLike } from "../../src/openai/live-session.js";
import { AgentVoxServer } from "../../src/server.js";
import { getWithHost, postJson, startCall } from "./helpers.js";

/** A voice transport that needs no model, audio or network. */
class Voice implements SidebandLike {
  isOpen = true;
  readonly #close: (() => void)[] = [];
  on<K extends keyof SidebandEvents>(event: K, listener: (...args: SidebandEvents[K]) => void): void {
    const fn: unknown = listener;
    if (event === "close") this.#close.push(fn as () => void);
  }
  send(event: { readonly type: string }): void {
    if (event.type === "session.close") this.close();
  }
  close(): void {
    for (const fn of this.#close.splice(0)) fn();
  }
}

let server: AgentVoxServer;
let base: string;
let dir: string;
let exits: number;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vox-stop-"));
  exits = 0;
  server = new AgentVoxServer({
    run: "stop-test-run",
    config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "test-key-not-real", openaiProjectId: "test-project" },
    publicDir: dir,
    presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
    liveSessionDeps: {
      createSession: () => Promise.resolve({ session: { id: "stop-live" }, transport: { type: "webrtc", sdp: "v=0 fake answer" } }),
      connect: () => new Voice(),
    },
    exit: () => {
      exits += 1;
    },
  });
  server.bindSession({ sessionId: "stop-session", socketPath: join(dir, "no-socket"), token: null, label: "stop fixture", cwd: dir, interrupt: { kind: "none" } });
  base = `http://127.0.0.1:${String((await server.listen()))}`;
});

afterEach(async () => {
  await server.close();
  await rm(dir, { recursive: true, force: true });
});

const STOP = (): string => `${base}/api/bridge/stop`;

/** Waits for the exit hook, which runs after the response has been written. */
async function exited(): Promise<number> {
  for (let i = 0; i < 100 && exits === 0; i++) await new Promise((r) => setTimeout(r, 10));
  return exits;
}

describe("POST /api/bridge/stop", () => {
  it("agrees to stop while idle, and exits after the answer", async () => {
    const answer = await postJson(STOP(), {});
    expect(answer).toEqual({ status: 200, body: { ok: true, outcome: "stopping" } });
    expect(await exited()).toBe(1);
  });

  it("treats an empty body as no options", async () => {
    const res = await fetch(STOP(), { method: "POST" });
    expect(res.status).toBe(200);
  });

  it("refuses with the phase while a call is live, and stops nothing", async () => {
    expect((await startCall(base, { clientId: "stop-page" })).status).toBe(200);
    const answer = await postJson(STOP(), {});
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
    const answer = await postJson(STOP(), { hangUp: true });
    expect(answer).toEqual({ status: 200, body: { ok: true, outcome: "stopping" } });
    expect(await exited()).toBe(1);
    const snapshot = await fetch(`${base}/api/surface/snapshot?host=cli&role=launcher&surfaceId=t`);
    expect(((await snapshot.json()) as { state: { call: { phase: string } } }).state.call.phase).toBe("idle");
  });

  it("refuses a request that carries any Origin, even the bridge's own", async () => {
    for (const origin of ["https://evil.example", base]) {
      const res = await fetch(STOP(), { method: "POST", headers: { origin, "content-type": "application/json" }, body: "{}" });
      expect(res.status).toBe(403);
    }
    await new Promise((r) => setTimeout(r, 50));
    expect(exits).toBe(0);
  });

  it("refuses a non-loopback Host", async () => {
    const { hostname, port } = new URL(base);
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({ hostname, port, path: "/api/bridge/stop", method: "POST", setHost: false, headers: { host: "evil.example", "content-type": "application/json" } }, (res) => {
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
      const answer = await postJson(STOP(), body);
      expect(answer.status).toBe(400);
      expect(exits).toBe(0);
    },
  );

  it("exits only once when asked twice", async () => {
    await postJson(STOP(), {});
    await postJson(STOP(), {});
    await exited();
    await new Promise((r) => setTimeout(r, 50));
    expect(exits).toBe(1);
  });
});

describe("a bridge built without an exit", () => {
  it("has no stop route", async () => {
    const bare = new AgentVoxServer({ run: "bare", config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "k", openaiProjectId: "p" }, publicDir: dir });
    const url = `http://127.0.0.1:${String(await bare.listen())}/api/bridge/stop`;
    try {
      expect((await postJson(url, {}).catch(() => ({ status: 404 }))).status).toBe(404);
    } finally {
      await bare.close();
    }
  });
});
