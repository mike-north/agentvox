/**
 * The assembled bridge's events carry the correlation ids in scope: a real `AgentVoxServer` with
 * the OpenAI network seams faked and a recording sink. Assertions are on `kind` and ids, never on
 * message text, since reports match on those.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-observability-design.md (§3.1, correlation ids)
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Task 5)
 */
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConnectClientEvent, ConnectServerEvent } from "openai/resources/live/sideband/sideband";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import type { EmitInput, EventKind } from "../../src/observability/events.js";
import type { SidebandEvents, SidebandLike } from "../../src/openai/live-session.js";
import { AgentVoxServer } from "../../src/server.js";

/** A sideband the test drives: it lets the test emit server events and closes on request. */
class FakeSideband implements SidebandLike {
  readonly #listeners = new Map<keyof SidebandEvents, ((...args: never[]) => void)[]>();

  on<K extends keyof SidebandEvents>(event: K, listener: (...args: SidebandEvents[K]) => void): void {
    const list = this.#listeners.get(event) ?? [];
    list.push(listener as (...args: never[]) => void);
    this.#listeners.set(event, list);
  }

  send(event: ConnectClientEvent): void {
    if (event.type === "session.close") this.close();
  }

  close(): void {
    for (const l of this.#listeners.get("close") ?? []) l();
  }

  emit(event: ConnectServerEvent): void {
    for (const l of this.#listeners.get("event") ?? []) (l as (e: ConnectServerEvent) => void)(event);
  }
}

const SESSION_ID = "sess-fixture-1";

let dir: string;
let inbox: NetServer;
let socketPath: string;
let server: AgentVoxServer;
let sideband: FakeSideband;
let events: EmitInput<EventKind>[];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "agentvox-events-"));
  socketPath = join(dir, "4242.sock");
  inbox = createServer((socket) => {
    socket.on("error", () => undefined);
    socket.on("data", () => {
      socket.end();
    });
  });
  await new Promise<void>((ready) => inbox.listen(socketPath, ready));
  events = [];
  sideband = new FakeSideband();
  server = new AgentVoxServer({
    config: { ...DEFAULT_CONFIG, port: 0, openBrowser: false, openaiApiKey: "sk-test-not-real", openaiProjectId: "p" },
    publicDir: dir,
    run: "r_0a1b2c",
    emit: (event) => {
      events.push(event);
    },
    presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) } },
    liveSessionDeps: {
      createSession: () => Promise.resolve({ session: { id: "live_1" }, transport: { type: "webrtc", sdp: "v=0 answer" } }),
      connect: () => sideband,
    },
  });
});

afterEach(async () => {
  await server.close();
  await new Promise<void>((done) => inbox.close(() => { done(); }));
  await rm(dir, { recursive: true, force: true });
});

function bindFixture(): void {
  server.bindSession({ sessionId: SESSION_ID, socketPath, token: null, label: "proj", cwd: "/x/proj", interrupt: { kind: "none" } });
}

async function until(kind: EventKind): Promise<EmitInput<EventKind>> {
  const deadline = Date.now() + 2000;
  for (;;) {
    const found = events.find((e) => e.kind === kind);
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`no ${kind} event; got ${events.map((e) => e.kind).join(", ")}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("the bridge's events carry the ids in scope", () => {
  it("publishes its state under the run id it was given", () => {
    expect(server.stateStore.run).toBe("r_0a1b2c");
  });

  it("emits session.bound with the bound session's id", () => {
    bindFixture();
    expect(events.filter((e) => e.kind === "session.bound")).toEqual([
      expect.objectContaining({ level: "info", src: "bridge", ids: { session: SESSION_ID } }),
    ]);
  });

  it("emits voice.started with the call's id", async () => {
    bindFixture();
    await server.createVoiceSession({ sdpOffer: "v=0 offer", clientId: "tab-1", userName: null });
    expect(events.find((e) => e.kind === "voice.started")?.ids).toMatchObject({ call: "live_1", session: SESSION_ID, surface: "tab-1" });
  });

  it("emits request.handed-over with the request and call ids for a delegation with no plugin attached", async () => {
    bindFixture();
    await server.createVoiceSession({ sdpOffer: "v=0 offer", clientId: "tab-1", userName: null });
    sideband.emit({ type: "session.input_transcript.delta", event_id: "e1", delta: "list the files", start_ms: 100, end_ms: 600 });
    sideband.emit({
      type: "session.delegation.created",
      event_id: "e2",
      offset_ms: 700,
      delegation: { id: "item_1", target: "client", type: "delegation" },
    });
    expect((await until("request.handed-over")).ids).toMatchObject({ request: "item_1", call: "live_1", session: SESSION_ID });
  });
});
