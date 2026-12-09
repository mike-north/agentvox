/**
 * Runs the shared surface transport conformance suite on the mailbox transport, with the phone as
 * the call owner, then the cases only the mailbox has: a mute and a hang-up written between two
 * of the bridge's polls, a stale desired state read late, a link already taken by another phone,
 * one attempt per link, and the phone never seeing a pending link.
 *
 * Expected behavior is the plan's step 5 and the mailbox design, never the implementation's output.
 *
 * @see ./surface-transport-suite.ts
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md ("Step 5: the phone on the mailbox transport")
 * @see ../../../../docs/superpowers/specs/2026-11-01-mailbox-remote-design.md
 */
import type { SurfaceIdentity } from "@agtvox/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDesiredState, sealDesiredState, type DesiredState } from "../../src/mailbox/call-objects.js";
import type { CallRoutes } from "../../src/mailbox/link.js";
import { LinkSpentError, LinkTakenError } from "../../src/web/mailbox-transport.js";
import { openOnPhone } from "../mailbox/fake-phone.js";
import { makeMailboxHarness, PHONE, PHONE_CLIENT_ID, type MailboxHarness } from "./mailbox-harness.js";
import { describeSurfaceTransport } from "./surface-transport-suite.js";

describeSurfaceTransport("mailbox", makeMailboxHarness, { callOwner: PHONE, ownerCommandIds: false, leftoverPhoneAnswered: false });

const BAND: SurfaceIdentity = { host: "claude-code", role: "control", id: "band-1" };

/** How long "nothing more happens" waits: several of the fast bridge's polls. */
const QUIET_MS = 300;

/** The channel the bridge's accepted answer gave the phone holding the call. */
function channelOf(harness: MailboxHarness): CallRoutes {
  const call = harness.call().phone.call();
  if (call === null) throw new Error("the phone holds no call channel");
  return call;
}

/** The phone's desired state as it now sits in the bucket, opened under the call key. */
async function desiredIn(harness: MailboxHarness, call: CallRoutes): Promise<DesiredState> {
  const body = harness.fake.objects.get(`calls/${call.id}/control`);
  if (body === undefined) throw new Error("no desired state yet");
  return openDesiredState(call.callKey, call.id, body);
}

describe("mailbox transport: cases of its own", () => {
  let harness: MailboxHarness;

  beforeEach(async () => {
    harness = await makeMailboxHarness();
  });

  afterEach(async () => {
    await harness.close();
  });

  it("applies a mute and a hang-up written between two of the bridge's polls, both acked", async () => {
    await harness.startCall();
    const phone = await harness.connect(PHONE);
    await phone.next("state");
    const band = await harness.connect(BAND);
    await band.next("state");

    const release = harness.holdDesiredStateReads();
    phone.send({ type: "command", id: "mute", name: "call.setMuted", args: { muted: true } });
    phone.send({ type: "command", id: "hang-up", name: "call.hangUp", args: {} });
    // Both writes land before the bridge reads again; the newest object carries both facts.
    const call = channelOf(harness);
    await vi.waitFor(async () => {
      expect(await desiredIn(harness, call)).toEqual({ seq: 2, muted: true, call: "ended", microphoneLost: false });
    });
    release();

    const muteAck = await phone.next("ack", (a) => a.commandId === "mute");
    const hangUpAck = await phone.next("ack", (a) => a.commandId === "hang-up");
    // One object, one ack: both settle at the revision it reached.
    expect(hangUpAck.rev).toBe(muteAck.rev);
    // Mute first, then the hang-up.
    const muted = await band.next("state", (s) => s.state.muted);
    expect(muted.state.call.phase).toBe("live");
    await band.next("state", (s) => s.state.call.phase === "idle");
    expect(harness.server().stateStore.state.call.phase).toBe("idle");
  });

  it("does not apply a stale desired state read late, even one whose seq the bridge never saw", async () => {
    await harness.startCall();
    const phone = await harness.connect(PHONE);
    await phone.next("state");
    const band = await harness.connect(BAND);
    await band.next("state");
    const call = channelOf(harness);

    // A mute and an unmute between two polls: the bridge reads only the unmute (seq 2).
    const release = harness.holdDesiredStateReads();
    phone.send({ type: "command", id: "mute", name: "call.setMuted", args: { muted: true } });
    phone.send({ type: "command", id: "unmute", name: "call.setMuted", args: { muted: false } });
    await vi.waitFor(async () => {
      expect(await desiredIn(harness, call)).toEqual({ seq: 2, muted: false, call: "up", microphoneLost: false });
    });
    release();
    await phone.next("ack", (a) => a.commandId === "unmute");

    // The mute's write, delivered late by the storage layer: older than what the bridge applied.
    harness.fake.objects.set(`calls/${call.id}/control`, await sealDesiredState(call.callKey, call.id, { seq: 1, muted: true, call: "up", microphoneLost: false }));
    await expect(band.next("state", (s) => s.state.muted, QUIET_MS)).rejects.toThrow();
    expect(harness.server().stateStore.state.muted).toBe(false);
  });

  it("shows the link as taken to a second phone that opens it while the first holds the call", async () => {
    await harness.startCall();
    const second = await openOnPhone(harness.fake, harness.call().link);
    await expect(second.exchange("v=0 second-offer\r\n", "phone-client-2")).rejects.toBeInstanceOf(LinkTakenError);
    expect(harness.server().stateStore.state.call).toMatchObject({ phase: "live", media: "phone", placement: null, tokenGeneration: 1 });
  });

  it("accepts one attempt per link: the phone cannot send a second offer, and the bridge reads no other", async () => {
    await harness.startCall();
    const { phone, link } = harness.call();
    await expect(phone.exchange("v=0 again\r\n", PHONE_CLIENT_ID)).rejects.toBeInstanceOf(LinkSpentError);

    const answerKey = `calls/${phone.link.id}/answer`;
    const firstAnswer = harness.fake.objects.get(answerKey);
    // Another holder of the link uploads an offer after the call ended; nothing answers it.
    const band = await harness.connect(BAND);
    await band.next("state");
    band.send({ type: "command", id: "hang-up", name: "call.hangUp", args: {} });
    await band.next("ack", (a) => a.commandId === "hang-up");
    const late = await openOnPhone(harness.fake, link);
    await expect(late.exchange("v=0 late\r\n", "phone-client-3")).rejects.toBeInstanceOf(LinkTakenError);
    expect(harness.fake.objects.get(answerKey)).toBe(firstAnswer);
  });

  it("never shows the phone a link: its state has no remoteLink, while the band's does", async () => {
    await harness.startCall();
    const phone = await harness.connect(PHONE);
    const band = await harness.connect(BAND);
    // The mailbox may still hold the committed connecting snapshot when the band sees a live call.
    const phoneState = await phone.next("state", (frame) => {
      expect(Object.hasOwn(frame.state, "remoteLink")).toBe(false);
      return frame.state.call.phase === "live";
    });
    const bandState = await band.next("state", (frame) => frame.state.call.phase === "live");
    expect(Object.hasOwn(bandState.state, "remoteLink")).toBe(true);
    const { standby, ...call } = phoneState.state.call;
    expect(standby?.enabled).toBe(false);
    expect(call).toEqual(bandState.state.call);
  });
});
