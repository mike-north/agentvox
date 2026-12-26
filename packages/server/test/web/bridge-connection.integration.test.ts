/**
 * Integration tests for the page's connection to the bridge, against the real thing: an
 * assembled `AgentVoxServer` (OpenAI's network replaced) and Node's global `WebSocket`, with the
 * connection's own timers. They cover a first state, a real rejection through the real socket, a
 * bridge restarted on the same port (a new `run`), and a restart in the middle of a live call:
 * the inputs `page-session.ts` turns into "the call ended, the bridge restarted".
 *
 * Expected values follow the plan's Task 14 and the architecture design's envelopes, written by
 * hand.
 *
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Task 14; review focus 4)
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Envelopes", "Transports")
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BridgeState, SurfaceIdentity } from "@agtvox/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { SURFACE_SOCKET_PATH } from "../../src/http/surface-socket.js";
import type { LiveSessionDeps, SidebandLike } from "../../src/openai/live-session.js";
import { AgentVoxServer } from "../../src/server.js";
import { BridgeConnection, type LinkState } from "../../src/web/bridge-connection.js";
import { privateHome } from "../support/private-home.js";

const SURFACE: SurfaceIdentity = { host: "page", role: "media", id: "page-1" };

/** A sideband that accepts everything and drops once the session asks to close. */
function fakeSideband(): SidebandLike {
  const onClose: (() => void)[] = [];
  return {
    on: (event, listener) => {
      // Only the close channel matters here; TypeScript cannot narrow the generic listener.
      const l: unknown = listener;
      if (event === "close") onClose.push(l as () => void);
    },
    isOpen: true,
    send: (event) => {
      if (event.type === "session.close") for (const l of onClose.splice(0)) l();
    },
    close: () => {
      for (const l of onClose.splice(0)) l();
    },
  };
}

const LIVE_DEPS: LiveSessionDeps = {
  createSession: () => Promise.resolve({ session: { id: "live_1" }, transport: { type: "webrtc", sdp: "v=0 answer" } }),
  connect: () => fakeSideband(),
};

/** Starts a bridge on `port` (0 for any free one) with no remote links configured. */
async function startBridge(port: number): Promise<{ server: AgentVoxServer; port: number }> {
  const server = new AgentVoxServer({
    config: { ...DEFAULT_CONFIG, port, openBrowser: false, openaiApiKey: "sk-test-not-real", openaiProjectId: "test-project" },
    publicDir: mkdtempSync(join(tmpdir(), "agentvox-public-")),
    home: privateHome(),
    liveSessionDeps: LIVE_DEPS,
    presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
    emit: () => undefined,
  });
  return { server, port: await server.listen() };
}

/** Polls `check` until it returns a value, or fails after `timeoutMs`. */
async function waitFor<T>(what: string, check: () => T | undefined, timeoutMs = 4_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("BridgeConnection against a real bridge", () => {
  const servers: AgentVoxServer[] = [];
  const connections: BridgeConnection[] = [];

  afterEach(async () => {
    for (const c of connections.splice(0)) c.stop();
    for (const s of servers.splice(0)) await s.close();
  });

  async function setUp(): Promise<{
    connection: BridgeConnection;
    states: { state: BridgeState; rev: number; run: string }[];
    links: LinkState[];
    /** Stops the running bridge. */
    stop: () => Promise<void>;
    /** Starts a new bridge on the same port, as a restart does. */
    startAgain: () => Promise<AgentVoxServer>;
    restart: () => Promise<AgentVoxServer>;
  }> {
    const first = await startBridge(0);
    servers.push(first.server);
    const states: { state: BridgeState; rev: number; run: string }[] = [];
    const links: LinkState[] = [];
    const connection = new BridgeConnection({
      url: `ws://127.0.0.1:${String(first.port)}${SURFACE_SOCKET_PATH}`,
      surface: SURFACE,
      createSocket: (url) => new WebSocket(url, { headers: { origin: new URL(url.replace(/^ws:/, "http:")).origin } }),
      onState: (state, rev, run) => states.push({ state, rev, run }),
      onEvent: () => undefined,
      onLink: (link) => links.push(link),
    });
    connections.push(connection);
    connection.start();
    const stop = async (): Promise<void> => {
      await servers.pop()?.close();
    };
    const startAgain = async (): Promise<AgentVoxServer> => {
      const next = await startBridge(first.port);
      servers.push(next.server);
      return next.server;
    };
    return {
      connection,
      states,
      links,
      stop,
      startAgain,
      restart: async () => {
        await stop();
        return startAgain();
      },
    };
  }

  it("gets an idle state from the bridge's current run and reads the link as open", async () => {
    const { states, links } = await setUp();
    const first = await waitFor("a first state", () => states[0]);
    expect(first.state.call.phase).toBe("idle");
    expect(first.run).toBe(servers[0]?.stateStore.run);
    expect(links).toEqual(["connecting", "open"]);
  });

  it("settles a command the bridge refuses with the bridge's reason", async () => {
    const { connection, states } = await setUp();
    await waitFor("a first state", () => states[0]);
    // No mailbox is configured, so the bridge refuses to mint a remote link.
    const outcome = await connection.send("remoteLink.mint", {});
    expect(outcome).toMatchObject({ ok: false, reason: "unavailable" });
  });

  it("follows the bridge to its new run when it restarts on the same port", async () => {
    const { states, restart } = await setUp();
    const before = await waitFor("a first state", () => states[0]);
    const next = await restart();
    const after = await waitFor("a state from the new run", () => states.find((s) => s.run !== before.run));
    expect(after.run).toBe(next.stateStore.run);
    expect(after.run).not.toBe(before.run);
  });

  it("a new run while live: reports the new run idle, and a mute pending across the restart settles bridge-restarted", async () => {
    const { connection, states, stop, startAgain } = await setUp();
    const first = await waitFor("a first state", () => states[0]);
    const started = await connection.send("call.start", { bindingGeneration: null, sdpOffer: "v=0 offer\r\n" });
    expect(started).toMatchObject({ ok: true, result: { sdpAnswer: "v=0 answer" } });
    await waitFor("the live call", () => states.find((s) => s.run === first.run && s.state.call.phase === "live"));

    await stop();
    // The user presses mute while the bridge is down: the command is issued under the old run.
    const muted = connection.send("call.setMuted", { muted: true });
    const next = await startAgain();

    await expect(muted).resolves.toMatchObject({ ok: false, reason: "bridge-restarted" });
    const after = await waitFor("a state from the new run", () => states.find((s) => s.run !== first.run));
    expect(after.state.call.phase).toBe("idle");
    expect(after.run).toBe(next.stateStore.run);
  }, 10_000);
});
