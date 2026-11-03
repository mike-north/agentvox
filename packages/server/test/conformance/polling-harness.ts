/**
 * The conformance suite's harness for the polling transport: a real `AgentVoxServer` on loopback
 * (see `bridge-fixture.ts`), reached only through `GET /api/surface/snapshot` and
 * `POST /api/surface/commands` with `answer: "poll"`.
 *
 * A {@link PollingClient} behaves as a careful polling surface does: it keeps its own `run`,
 * `since` and `seen` cursors, turns each poll's state and answers into the envelopes the suite
 * expects (`state`, `ack`, `rejected`), and acknowledges what it has received (`seen`) before it
 * sends its next command. Polls are serialized per client, so cursors never race. Events are not
 * part of polling, so none are produced.
 *
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Task 20)
 * @see ./surface-transport-suite.ts
 */
import type { BridgeEnvelope, SurfaceEnvelope, SurfaceIdentity } from "@agtvox/contracts";
import { SURFACE_COMMANDS_PATH } from "../../src/http/commands-api.js";
import { SURFACE_SNAPSHOT_PATH, type PollingSnapshot } from "../../src/http/surface-polling.js";
import { startBridge } from "./bridge-fixture.js";
import { CALL_OWNER, type SurfaceClient, type TransportHarness } from "./surface-transport-suite.js";

/** How long `next` waits by default. */
const DEFAULT_NEXT_TIMEOUT_MS = 2000;

/** How long `next` pauses between polls, so a wait does not spin. */
const POLL_PAUSE_MS = 5;

/** One surface polling the bridge, holding received envelopes until the suite takes them. */
class PollingClient implements SurfaceClient {
  readonly #baseUrl: string;
  readonly #surface: SurfaceIdentity;
  /** Envelopes received and not yet taken, oldest first. */
  readonly #inbox: BridgeEnvelope[] = [];
  #run: string | undefined;
  #since: number | undefined;
  /** The highest answer sequence received in the current run. */
  #seen = 0;
  /** Serializes polls so the cursors one poll reads are the ones the previous poll left. */
  #polling: Promise<void> = Promise.resolve();
  /** Serializes sends: each waits for the previous POST and first acknowledges received answers. */
  #sending: Promise<void> = Promise.resolve();
  #sendFailure: Error | null = null;

  constructor(baseUrl: string, surface: SurfaceIdentity) {
    this.#baseUrl = baseUrl;
    this.#surface = surface;
  }

  /** Polls once and files what came back. */
  poll(): Promise<void> {
    const run = this.#polling.then(() => this.#pollNow());
    this.#polling = run.catch(() => undefined);
    return run;
  }

  async #pollNow(): Promise<void> {
    const query = new URLSearchParams({ host: this.#surface.host, role: this.#surface.role, surfaceId: this.#surface.id });
    if (this.#run !== undefined) query.set("run", this.#run);
    if (this.#since !== undefined) query.set("since", String(this.#since));
    query.set("seen", String(this.#seen));
    const res = await fetch(`${this.#baseUrl}${SURFACE_SNAPSHOT_PATH}?${query.toString()}`);
    if (!res.ok) throw new Error(`poll answered ${String(res.status)}`);
    const snapshot = (await res.json()) as PollingSnapshot;
    if (this.#run !== undefined && snapshot.run !== this.#run) this.#seen = 0;
    this.#run = snapshot.run;
    if (snapshot.state !== undefined) {
      this.#inbox.push({ type: "state", run: snapshot.run, rev: snapshot.rev, state: snapshot.state });
      this.#since = snapshot.rev;
    }
    for (const answer of snapshot.answers) {
      if (answer.seq <= this.#seen) continue;
      this.#seen = answer.seq;
      this.#inbox.push(answer.envelope);
    }
  }

  send(envelope: SurfaceEnvelope): void {
    // A polling surface has no hello: its first poll is the handshake.
    if (envelope.type !== "command") return;
    const { id, name, args } = envelope;
    this.#sending = this.#sending.then(async () => {
      try {
        // Two polls: the first receives answers still in flight, the second tells the bridge it
        // has them, so a command id sent again is answered again rather than deduplicated.
        await this.poll();
        await this.poll();
        const res = await fetch(`${this.#baseUrl}${SURFACE_COMMANDS_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ surface: this.#surface, command: { type: "command", id, name, args }, answer: "poll" }),
        });
        if (res.status !== 202) throw new Error(`command POST answered ${String(res.status)}`);
      } catch (error) {
        this.#sendFailure = error instanceof Error ? error : new Error(String(error));
      }
    });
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
      if (this.#sendFailure !== null) throw this.#sendFailure;
      const index = this.#inbox.findIndex(isWanted);
      const found = this.#inbox[index];
      if (found !== undefined && isWanted(found)) {
        this.#inbox.splice(index, 1);
        return found;
      }
      if (Date.now() >= deadline) throw new Error(`no ${type} envelope within ${String(timeoutMs)} ms`);
      await this.poll();
      await new Promise((resolve) => setTimeout(resolve, POLL_PAUSE_MS));
    }
  }

  async close(): Promise<void> {
    await this.#sending;
  }
}

/** A fresh bridge and the polling harness around it. */
export async function makePollingHarness(): Promise<TransportHarness> {
  let bridge = await startBridge(0);
  const clients: PollingClient[] = [];
  return {
    connect: async (surface) => {
      const client = new PollingClient(`http://127.0.0.1:${String(bridge.port)}`, surface);
      clients.push(client);
      await client.poll();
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
