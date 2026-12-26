/**
 * The conformance suite's harness for the mailbox transport: a real `AgentVoxServer` on loopback
 * (see `bridge-fixture.ts`) with remote links on over the in-memory store, and a phone that holds
 * the call through it with the page's own mailbox code (`test/mailbox/fake-phone.ts`). Only the
 * phone speaks the mailbox: the call owner is {@link PHONE}, and every other surface of a case
 * reaches the bridge over its WebSocket, as the band and the laptop page do.
 *
 * A {@link PhoneClient} is a `SurfaceClient` over the phone's `MailboxConnection`: each confirmed
 * state it follows becomes a `state` envelope, and each command the suite sends is the phone's
 * `send`, whose outcome becomes the `ack` or `rejected` envelope for that command's id. The phone
 * never sends a command envelope itself: what it says reaches the bucket as desired state, and the
 * bridge derives the commands. Its handshake is the answered offer, so it needs a call up first.
 *
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md ("Step 5: the phone on the mailbox transport")
 * @see ./surface-transport-suite.ts
 */
import {
  commandArgsSchemas,
  isCommandName,
  type BridgeEnvelope,
  type CommandName,
  type SurfaceEnvelope,
  type SurfaceIdentity,
} from "@agtvox/contracts";
import { expect, vi } from "vitest";
import { SURFACE_COMMANDS_PATH } from "../../src/http/commands-api.js";
import { SURFACE_SOCKET_PATH } from "../../src/http/surface-socket.js";
import type { MailboxStore } from "../../src/mailbox/s3-store.js";
import type { AgentVoxServer } from "../../src/server.js";
import type { CommandOutcome } from "../../src/web/bridge-connection.js";
import type { MailboxConnection } from "../../src/web/mailbox-connection.js";
import { FAST_MAILBOX_TIMINGS, openOnPhone, type FakePhone } from "../mailbox/fake-phone.js";
import { fakeStore, type FakeStore } from "../mailbox/fake-store.js";
import { startBridge } from "./bridge-fixture.js";
import type { SurfaceClient, TransportHarness } from "./surface-transport-suite.js";
import { WebSocketClient } from "./websocket-harness.js";

/**
 * The call owner over the mailbox: the phone. The bridge knows it by its mailbox id, which a link
 * fixes only when it is minted; the suite never sends this identity anywhere.
 */
export const PHONE: SurfaceIdentity = { host: "phone", role: "remote-media", id: "phone" };

/** The launcher that mints each call's link, as `vox link` does. */
const LAUNCHER: SurfaceIdentity = { host: "cli", role: "launcher", id: "link-run-1" };

/** The phone's own client id in its offer. */
export const PHONE_CLIENT_ID = "phone-client-1";

/** How long `next` waits by default. */
const DEFAULT_NEXT_TIMEOUT_MS = 2000;

/** How long `next` pauses between looks at the inbox. */
const LOOK_PAUSE_MS = 5;

/** Sends `name` with `args` as the page would: a known command with valid arguments only. */
function sendAs(conn: MailboxConnection, name: string, args: unknown): Promise<CommandOutcome<CommandName>> {
  if (!isCommandName(name)) return Promise.resolve({ ok: false, reason: "unknown-command", message: `No command ${name}.` });
  const parsed = commandArgsSchemas[name].safeParse(args);
  if (!parsed.success) return Promise.resolve({ ok: false, reason: "invalid-args", message: parsed.error.message });
  return conn.send(name, parsed.data);
}

/** The phone during its call, as the suite sees a surface. */
class PhoneClient implements SurfaceClient {
  readonly #conn: MailboxConnection;
  /** Envelopes received and not yet taken, oldest first. */
  readonly #inbox: BridgeEnvelope[] = [];
  #failure: Error | null = null;

  constructor(phone: FakePhone) {
    this.#conn = phone.connect({
      onState: (state, rev, run) => {
        this.#inbox.push({ type: "state", run, rev, state });
      },
      onLink: () => undefined,
    });
    this.#conn.start();
  }

  send(envelope: SurfaceEnvelope): void {
    // The phone's handshake was its offer; it has no hello to send.
    if (envelope.type !== "command") return;
    const { id, name, args } = envelope;
    void sendAs(this.#conn, name, args).then((outcome) => {
      if (outcome.ok) {
        this.#inbox.push({ type: "ack", commandId: id, rev: outcome.rev });
      } else if (outcome.reason === "bridge-restarted") {
        this.#failure = new Error(`${name} was cut off by a bridge restart`);
      } else {
        this.#inbox.push({ type: "rejected", commandId: id, reason: outcome.reason, message: outcome.message });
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
      if (this.#failure !== null) throw this.#failure;
      const index = this.#inbox.findIndex(isWanted);
      const found = this.#inbox[index];
      if (found !== undefined && isWanted(found)) {
        this.#inbox.splice(index, 1);
        return found;
      }
      if (Date.now() >= deadline) throw new Error(`no ${type} envelope within ${String(timeoutMs)} ms`);
      await new Promise((resolve) => setTimeout(resolve, LOOK_PAUSE_MS));
    }
  }

  async close(): Promise<void> {
    this.#conn.stop();
    await this.#conn.settled();
  }
}

/** The mailbox harness, plus what the mailbox's own cases reach into. */
export interface MailboxHarness extends TransportHarness {
  /** The in-memory bucket every bridge of this harness uses. */
  readonly fake: FakeStore;
  /** The bridge running now. */
  server(): AgentVoxServer;
  /** Mints a link as the launcher and returns it, fragment and all. */
  mint(): Promise<string>;
  /** The phone holding the call {@link TransportHarness.startCall} started, and its link. */
  call(): { readonly phone: FakePhone; readonly link: string };
  /**
   * Holds the bridge's reads of the phone's desired state until the returned release is called,
   * so the phone's writes in between are read together, as two writes between two polls are.
   */
  holdDesiredStateReads(): () => void;
}

/** A fresh bridge with remote links on, and the mailbox harness around it. */
export async function makeMailboxHarness(): Promise<MailboxHarness> {
  const fake = fakeStore();
  let held: Promise<void> | null = null;
  const store: MailboxStore = {
    ...fake.store,
    getObject: async (key, maxBytes) => {
      if (key.endsWith("/control") && held !== null) await held;
      return fake.store.getObject(key, maxBytes);
    },
  };
  const start = (port: number): ReturnType<typeof startBridge> =>
    startBridge(port, { mailbox: { store, timings: FAST_MAILBOX_TIMINGS } });
  let bridge = await start(0);
  let current: { phone: FakePhone; link: string } | null = null;
  const clients: SurfaceClient[] = [];

  const mint = async (): Promise<string> => {
    const res = await fetch(`http://127.0.0.1:${String(bridge.port)}${SURFACE_COMMANDS_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ surface: LAUNCHER, command: { type: "command", id: crypto.randomUUID(), name: "remoteLink.mint", args: {} } }),
    });
    const body = (await res.json()) as { type: string; result?: { link: string } };
    if (body.type !== "ack" || body.result === undefined) throw new Error(`mint refused: ${JSON.stringify(body)}`);
    return body.result.link;
  };

  return {
    fake,
    server: () => bridge.server,
    mint,
    call: () => {
      if (current === null) throw new Error("no phone call was started");
      return current;
    },
    holdDesiredStateReads: () => {
      let release: () => void = () => undefined;
      held = new Promise<void>((resolve) => {
        release = resolve;
      });
      return () => {
        held = null;
        release();
      };
    },
    connect: async (surface) => {
      if (surface.role === "remote-media") {
        if (current === null) throw new Error("the phone can follow the bridge only during its call");
        const client = new PhoneClient(current.phone);
        clients.push(client);
        return client;
      }
      const client = await WebSocketClient.open(`ws://127.0.0.1:${String(bridge.port)}${SURFACE_SOCKET_PATH}`, surface);
      clients.push(client);
      return client;
    },
    startCall: async () => {
      const link = await mint();
      const phone = await openOnPhone(fake, link);
      await phone.exchange("v=0 offer\r\n", PHONE_CLIENT_ID);
      await vi.waitFor(() => {
        expect(bridge.server.stateStore.state.call).toMatchObject({ phase: "live", media: "phone" });
      });
      current = { phone, link };
    },
    restartBridge: async () => {
      await bridge.server.close();
      current = null;
      bridge = await start(bridge.port);
    },
    close: async () => {
      await Promise.all(clients.map((client) => client.close()));
      await bridge.server.close();
    },
  };
}
