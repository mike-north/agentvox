/**
 * The conformance suite's harness for the WebSocket transport: a real `AgentVoxServer` on
 * loopback with only OpenAI's network replaced, reached through Node's global `WebSocket` at
 * `/api/surface`. A restart stops that bridge and starts a new one on the same port, as a person
 * restarting `vox start` would.
 *
 * @see https://www.rfc-editor.org/rfc/rfc6455 (WebSocket)
 * @see ./surface-transport-suite.ts
 */
import { bridgeFrameSchema, type BridgeEnvelope, type SurfaceEnvelope, type SurfaceIdentity } from "@agtvox/contracts";
import { SURFACE_SOCKET_PATH } from "../../src/http/surface-socket.js";
import { startBridge } from "./bridge-fixture.js";
import { CALL_OWNER, type SurfaceClient, type TransportHarness } from "./surface-transport-suite.js";

/** How long `next` waits by default. */
const DEFAULT_NEXT_TIMEOUT_MS = 2000;

/** One surface's WebSocket, holding received envelopes until the suite takes them. */
export class WebSocketClient implements SurfaceClient {
  readonly #ws: WebSocket;
  /** Envelopes received and not yet taken, oldest first. Heartbeats are framing, not envelopes. */
  readonly #inbox: BridgeEnvelope[] = [];
  readonly #waiters = new Set<() => void>();
  readonly #closed: Promise<void>;

  private constructor(ws: WebSocket) {
    this.#ws = ws;
    ws.addEventListener("message", (event) => {
      const frame = bridgeFrameSchema.parse(JSON.parse(String(event.data)));
      if (frame.type === "heartbeat") return;
      this.#inbox.push(frame);
      for (const wake of [...this.#waiters]) wake();
    });
    this.#closed = new Promise((resolve) => {
      ws.addEventListener("close", () => {
        resolve();
      });
    });
  }

  static async open(url: string, surface: SurfaceIdentity): Promise<WebSocketClient> {
    const ws = new WebSocket(url);
    const client = new WebSocketClient(ws);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => {
        resolve();
      });
      ws.addEventListener("error", () => {
        reject(new Error(`could not open ${url}`));
      });
    });
    client.send({ type: "hello", protocol: 1, surface });
    return client;
  }

  send(envelope: SurfaceEnvelope): void {
    this.#ws.send(JSON.stringify(envelope));
  }

  async next<T extends BridgeEnvelope["type"]>(
    type: T,
    match: (envelope: Extract<BridgeEnvelope, { type: T }>) => boolean = () => true,
    timeoutMs = DEFAULT_NEXT_TIMEOUT_MS,
  ): Promise<Extract<BridgeEnvelope, { type: T }>> {
    const isWanted = (e: BridgeEnvelope): e is Extract<BridgeEnvelope, { type: T }> =>
      e.type === type && match(e as Extract<BridgeEnvelope, { type: T }>);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const index = this.#inbox.findIndex(isWanted);
      const found = this.#inbox[index];
      if (found !== undefined && isWanted(found)) {
        this.#inbox.splice(index, 1);
        return found;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`no ${type} envelope within ${String(timeoutMs)} ms`);
      await new Promise<void>((resolve) => {
        const wake = (): void => {
          this.#waiters.delete(wake);
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(wake, remaining);
        this.#waiters.add(wake);
      });
    }
  }

  async close(): Promise<void> {
    if (this.#ws.readyState !== WebSocket.CLOSED) this.#ws.close();
    await this.#closed;
  }
}

/** A fresh bridge and the WebSocket harness around it. */
export async function makeWebSocketHarness(): Promise<TransportHarness> {
  let bridge = await startBridge(0);
  const clients: WebSocketClient[] = [];
  return {
    connect: async (surface) => {
      const client = await WebSocketClient.open(`ws://127.0.0.1:${String(bridge.port)}${SURFACE_SOCKET_PATH}`, surface);
      clients.push(client);
      return client;
    },
    startCall: async () => {
      await bridge.server.createVoiceSession({ sdpOffer: "v=0 offer\r\n", clientId: CALL_OWNER.id, userName: null });
    },
    restartBridge: async () => {
      await bridge.server.close();
      bridge = await startBridge(bridge.port);
    },
    close: async () => {
      await Promise.all(clients.map((client) => client.close()));
      await bridge.server.close();
    },
  };
}
