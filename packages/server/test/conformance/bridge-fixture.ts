/**
 * The bridge every conformance harness runs against: a real `AgentVoxServer` on loopback with only
 * OpenAI's network replaced by local answers. A harness starts it on a chosen port (0 for any), so
 * a restart can bring a new bridge up where surfaces expect the old one.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConnectClientEvent } from "openai/resources/live/sideband/sideband";
import { DEFAULT_CONFIG } from "../../src/config.js";
import type { LiveSessionDeps, SidebandEvents, SidebandLike } from "../../src/openai/live-session.js";
import { AgentVoxServer } from "../../src/server.js";

/** A sideband that accepts everything and drops once the session asks to close. */
class FakeSideband implements SidebandLike {
  readonly #onClose: (() => void)[] = [];

  on<K extends keyof SidebandEvents>(event: K, listener: (...args: SidebandEvents[K]) => void): void {
    // Only the close channel matters here; TypeScript cannot narrow K across the generic index.
    const l: unknown = listener;
    if (event === "close") this.#onClose.push(l as () => void);
  }

  send(event: ConnectClientEvent): void {
    if (event.type === "session.close") this.close();
  }

  close(): void {
    for (const l of this.#onClose.splice(0)) l();
  }
}

/** OpenAI's network, answered locally. */
function fakeOpenAi(): LiveSessionDeps {
  let created = 0;
  return {
    createSession: () => {
      created += 1;
      return Promise.resolve({ session: { id: `live_${String(created)}` }, transport: { type: "webrtc", sdp: "v=0 answer" } });
    },
    connect: () => new FakeSideband(),
  };
}

export async function startBridge(port: number): Promise<{ server: AgentVoxServer; port: number }> {
  const server = new AgentVoxServer({
    config: { ...DEFAULT_CONFIG, port, openBrowser: false, openaiApiKey: "test-key-not-real", openaiProjectId: "test-project" },
    publicDir: mkdtempSync(join(tmpdir(), "agentvox-public-")),
    liveSessionDeps: fakeOpenAi(),
    presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
  });
  return { server, port: await server.listen() };
}
