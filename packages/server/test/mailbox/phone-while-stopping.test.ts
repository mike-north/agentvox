/**
 * A phone's offer that a real bridge answers once it has agreed to stop, including one it began
 * answering just before the stop was agreed: the phone is refused with the
 * sealed `stopping` outcome (read through the real answer schema by the page's own mailbox code) and
 * the laptop's call is not handed over, so the laptop page is never told it moved to the phone.
 *
 * Expected behavior is the stop contract (`packages/contracts/src/bridge-stop.ts`) and the answer
 * schema's `refused: "stopping"` outcome (`src/mailbox/link.ts`).
 *
 * @see ../../../contracts/src/bridge-stop.ts
 */
import type { SurfaceIdentity } from "@agtvox/contracts";
import type { MailboxStore } from "../../src/mailbox/s3-store.js";
import type { EventKind } from "../../src/observability/events.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentVoxServer } from "../../src/server.js";
import { postSocketJson, requireSocket } from "../http/helpers.js";
import { LaptopStoppingError } from "../../src/web/mailbox-transport.js";
import { startBridge, type StartedBridge } from "../conformance/bridge-fixture.js";
import { FAST_MAILBOX_TIMINGS, openOnPhone } from "./fake-phone.js";
import { fakeStore, type FakeStore } from "./fake-store.js";

const LAUNCHER: SurfaceIdentity = { host: "cli", role: "launcher", id: "stopping-launcher" };
const PAGE: SurfaceIdentity = { host: "page", role: "media", id: "laptop-page" };

let fake: FakeStore;
let started: StartedBridge;
let server: AgentVoxServer;
let baseUrl: string;
let exits: number;
/** Kinds of every event the bridge emitted. */
let events: EventKind[];
/** While set, the store's next credential lookup (the start of presigning an offer's routes) waits on it. */
let presignGate: { reached: () => void; release: Promise<void> } | null;

beforeEach(async () => {
  fake = fakeStore();
  exits = 0;
  events = [];
  presignGate = null;
  const store: MailboxStore = {
    ...fake.store,
    credentialExpiry: async () => {
      const gate = presignGate;
      if (gate !== null) {
        presignGate = null;
        gate.reached();
        await gate.release;
      }
      return fake.store.credentialExpiry();
    },
  };
  started = await startBridge(0, {
    mailbox: { store, timings: FAST_MAILBOX_TIMINGS },
    emit: (event) => {
      events.push(event.kind);
    },
    exit: () => {
      exits += 1;
    },
  });
  server = started.server;
  baseUrl = `http://127.0.0.1:${String(started.port)}`;
});

afterEach(async () => {
  await server.close();
});

async function command(surface: SurfaceIdentity, id: string, name: string, args: unknown): Promise<{ type: string; result?: { link: string } }> {
  const res = await fetch(`${baseUrl}/api/surface/commands`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: baseUrl },
    body: JSON.stringify({ surface, command: { type: "command", id, name, args } }),
  });
  return (await res.json()) as { type: string; result?: { link: string } };
}

async function mint(): Promise<string> {
  const answer = await command(LAUNCHER, "mint-stopping", "remoteLink.mint", {});
  if (answer.result === undefined) throw new Error("mint refused");
  return answer.result.link;
}

describe("a phone's offer while the bridge is stopping", () => {
  it("is refused as stopping when the stop was agreed with no call up", async () => {
    const link = await mint();
    // Idle: the stop is agreed without a hang-up; the exit hook leaves the bridge up, as in the
    // moments before a real exit.
    const stop = await postSocketJson(requireSocket(server.socketPath), "/api/bridge/stop", {});
    expect(stop.status).toBe(200);
    const phone = await openOnPhone(fake, link);
    const error = await phone.exchange("v=0 phone-offer", "phone-stopping").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LaptopStoppingError);
    expect(server.stateStore.state.call.phase).toBe("idle");
    expect(exits).toBe(1);
  });

  // Regression: stopping was checked only before the offer's routes were presigned. A hang-up stop
  // agreed during that presign, while the laptop's call was still ending, let the mailbox hand the
  // call over, so the laptop page was told it moved to a phone that never got it.
  it("does not move the laptop's call to the phone when a hang-up stop is agreed while the offer is being answered", async () => {
    const link = await mint();
    expect((await command(PAGE, "laptop-start", "call.start", { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 laptop" })).type).toBe("ack");
    const releaseClose = started.holdClose();
    let releasePresign!: () => void;
    const presigning = new Promise<void>((reached) => {
      presignGate = { reached, release: new Promise<void>((r) => (releasePresign = r)) };
    });
    const phone = await openOnPhone(fake, link);
    const exchanged = phone.exchange("v=0 phone-offer", "phone-stopping").catch((e: unknown) => e);
    await presigning;
    const stop = postSocketJson(requireSocket(server.socketPath), "/api/bridge/stop", { hangUp: true });
    await vi.waitFor(() => {
      expect(server.stateStore.state.call.phase).toBe("ending");
    });
    releasePresign();
    // The offer is answered either way; what matters is whether it moved the call on the way.
    await vi.waitFor(() => {
      expect(events.includes("call.moved-to-phone") || fake.objects.has(`calls/${phone.link.id}/answer`)).toBe(true);
    });
    releaseClose();
    expect((await stop).status).toBe(200);
    expect(await exchanged).toBeInstanceOf(LaptopStoppingError);
    expect(events).not.toContain("call.moved-to-phone");
    expect(events).toContain("mailbox.answered-stopping");
    expect(server.stateStore.state.call.phase).toBe("idle");
  });

  it("is refused as stopping after a hang-up stop ended the laptop's call, and no call comes up", async () => {
    const link = await mint();
    expect((await command(PAGE, "laptop-start", "call.start", { bindingGeneration: server.stateStore.state.session?.bindingGeneration ?? null, sdpOffer: "v=0 laptop" })).type).toBe("ack");
    const stop = await postSocketJson(requireSocket(server.socketPath), "/api/bridge/stop", { hangUp: true });
    expect(stop.status).toBe(200);
    const phone = await openOnPhone(fake, link);
    await expect(phone.exchange("v=0 phone-offer", "phone-stopping")).rejects.toBeInstanceOf(LaptopStoppingError);
    expect(server.stateStore.state.call.phase).toBe("idle");
  });
});
