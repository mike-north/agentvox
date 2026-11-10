/**
 * A phone's offer that reaches a real bridge after it agreed to stop: the phone is refused with the
 * sealed `stopping` outcome (read through the real answer schema by the page's own mailbox code) and
 * the laptop's call is not handed over, so the laptop page is never told it moved to the phone.
 *
 * Expected behavior is the stop contract (`packages/contracts/src/bridge-stop.ts`) and the answer
 * schema's `refused: "stopping"` outcome (`src/mailbox/link.ts`).
 *
 * @see ../../../contracts/src/bridge-stop.ts
 */
import type { SurfaceIdentity } from "@agtvox/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentVoxServer } from "../../src/server.js";
import { LaptopStoppingError } from "../../src/web/mailbox-transport.js";
import { startBridge } from "../conformance/bridge-fixture.js";
import { FAST_MAILBOX_TIMINGS, openOnPhone } from "./fake-phone.js";
import { fakeStore, type FakeStore } from "./fake-store.js";

const LAUNCHER: SurfaceIdentity = { host: "cli", role: "launcher", id: "stopping-launcher" };
const PAGE: SurfaceIdentity = { host: "page", role: "media", id: "laptop-page" };

let fake: FakeStore;
let server: AgentVoxServer;
let baseUrl: string;
let exits: number;

beforeEach(async () => {
  fake = fakeStore();
  exits = 0;
  const started = await startBridge(0, {
    mailbox: { store: fake.store, timings: FAST_MAILBOX_TIMINGS },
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
    headers: { "content-type": "application/json" },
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
  it("is refused as stopping, and the call a stop was agreed over is not handed to the phone", async () => {
    const link = await mint();
    // Idle: the stop is agreed without a hang-up; the exit hook leaves the bridge up, as in the
    // moments before a real exit.
    const stop = await fetch(`${baseUrl}/api/bridge/stop`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(stop.status).toBe(200);
    const phone = await openOnPhone(fake, link);
    const error = await phone.exchange("v=0 phone-offer", "phone-stopping").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LaptopStoppingError);
    expect(server.stateStore.state.call.phase).toBe("idle");
    expect(exits).toBe(1);
  });

  it("is refused as stopping after a hang-up stop ended the laptop's call, and no call comes up", async () => {
    const link = await mint();
    expect((await command(PAGE, "laptop-start", "call.start", { sdpOffer: "v=0 laptop" })).type).toBe("ack");
    const stop = await fetch(`${baseUrl}/api/bridge/stop`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ hangUp: true }) });
    expect(stop.status).toBe(200);
    const phone = await openOnPhone(fake, link);
    await expect(phone.exchange("v=0 phone-offer", "phone-stopping")).rejects.toBeInstanceOf(LaptopStoppingError);
    expect(server.stateStore.state.call.phase).toBe("idle");
  });
});
