/**
 * A completed voice start transfers ownership out of preparation. Releasing that reservation
 * afterward cannot cancel its setup or end a live call, including a later call that survives
 * an old answer-upload failure. The constructor observer records the real bridge collaborator;
 * all mailbox and voice lifecycle behavior still runs through the production implementations.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-01-mailbox-remote-design.md
 */
import { bridgeEnvelopeSchema, commandResultSchemas } from "@agtvox/contracts";
import { afterEach, expect, it, vi } from "vitest";
import type { MailboxServiceOptions, ReservedPhoneCall } from "../../src/mailbox/mailbox.js";
import { type BridgeExtras, FAKE_SDP_ANSWER, startBridge } from "../conformance/bridge-fixture.js";
import { fakeStore } from "../mailbox/fake-store.js";
import { FAST_MAILBOX_TIMINGS, openOnPhone } from "../mailbox/fake-phone.js";
import { postJson, startCall } from "./helpers.js";

/** Observes reservation contracts without exposing bridge-private setup state to production callers. */
const observed = vi.hoisted((): { options: MailboxServiceOptions[]; reservations: ReservedPhoneCall[] } => ({ options: [], reservations: [] }));
vi.mock(import("../../src/mailbox/mailbox.js"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    MailboxService: class extends actual.MailboxService {
      constructor(options: MailboxServiceOptions) {
        super({ ...options, reserveCall: (call, mailboxId) => {
          const reservation = options.reserveCall(call, mailboxId);
          if (reservation !== null) observed.reservations.push(reservation);
          return reservation;
        } });
        observed.options.push(options);
      }
    },
  };
});

/** Fixture cleanup always releases held storage before stopping its own bridge. */
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  observed.options.length = 0;
  observed.reservations.length = 0;
});

/** A real bridge and fake phone exchanges, optionally holding the first accepted answer upload. */
async function fixture(holdAnswer?: "deliver" | "fail", extras: Pick<BridgeExtras, "briefTerminalWork"> = {}) {
  const fake = fakeStore();
  let enter: () => void = () => undefined;
  let release: () => void = () => undefined;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const held = new Promise<void>((resolve) => { release = resolve; });
  let firstAnswer = true;
  let failedSetup: () => void = () => undefined;
  let voiceReady = false;
  const failed = new Promise<void>((resolve) => { failedSetup = resolve; });
  const instructions: string[] = [];
  const bridge = await startBridge(0, {
    ...extras,
    createSession: (params) => {
      instructions.push(params.session.instructions ?? "");
      return Promise.resolve({ session: { id: `live_${String(instructions.length)}` }, transport: { type: "webrtc", sdp: FAKE_SDP_ANSWER } });
    },
    emit: (event) => {
      if (event.kind === "mailbox.answer-failed") failedSetup();
      if (event.kind === "voice.ready") voiceReady = true;
    },
    mailbox: { store: { ...fake.store, async putObject(key, body, contentType) {
      if (holdAnswer && firstAnswer && key.endsWith("/answer")) {
        firstAnswer = false;
        enter();
        await held;
        if (holdAnswer === "fail") throw new Error("synthetic old answer upload failure");
      }
      return fake.store.putObject(key, body, contentType);
    } }, timings: FAST_MAILBOX_TIMINGS },
  });
  const { server, port } = bridge;
  cleanups.push(async () => { release(); await server.close(); });
  server.bindSession({ sessionId: "reservation-session", socketPath: "/tmp/synthetic-reservation.sock", token: null,
    label: "reservation-project", cwd: "/reservation-project", interrupt: { kind: "none" } });
  let sequence = 0;
  const send = async (name: string) => {
    const response = await fetch(`http://127.0.0.1:${String(port)}/api/surface/commands`, {
      method: "POST", headers: { "content-type": "application/json", connection: "close" },
      body: JSON.stringify({ surface: { host: "cli", role: name === "remoteLink.mint" ? "launcher" : "control", id: "reservation-test" },
        command: { type: "command", id: `reservation-${String(++sequence)}`, name, args: {} } }),
    });
    return bridgeEnvelopeSchema.parse(await response.json());
  };
  const phone = async () => {
    const minted = await send("remoteLink.mint");
    if (minted.type !== "ack") throw new Error("test invitation unavailable");
    return openOnPhone(fake, commandResultSchemas["remoteLink.mint"].parse(minted.result).link);
  };
  return { server, phone, send, entered, release, failed, bridge, instructions, voiceReady: () => voiceReady, baseUrl: `http://127.0.0.1:${String(port)}` };
}

it("starts the phone with work observed on the laptop and keeps the brief silent through readiness", async () => {
  const h = await fixture(undefined, { briefTerminalWork: true });
  const laptop = await startCall(h.baseUrl, { clientId: "work-brief-laptop" });
  expect(laptop.body).toMatchObject({ type: "ack" });
  await postJson(`${h.baseUrl}/hooks/user-prompt-submit`, { session_id: "reservation-session", prompt: "Repair the heading parser." });
  await postJson(`${h.baseUrl}/hooks/stop`, { session_id: "reservation-session", last_assistant_message: "Should blank headings be accepted?" });

  const phone = await h.phone();
  expect(await phone.exchange("v=0 synthetic phone offer", "work-brief-phone")).toBe(FAKE_SDP_ANSWER);
  await vi.waitFor(() => { expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "phone" }); });

  expect(h.instructions).toHaveLength(2);
  expect(h.instructions[0]).not.toContain("Repair the heading parser.");
  expect(h.instructions[1]).toContain('"Repair the heading parser."');
  expect(h.instructions[1]).toContain('Possible open question: "Should blank headings be accepted?"');
  expect(h.bridge.voiceSends(1)).toEqual([]);
  h.bridge.voiceEvent({ type: "session.started", event_id: "phone-ready", session: { id: "live_2" } }, 1);
  expect(h.voiceReady()).toBe(true);
  expect(h.bridge.voiceSends(1).filter((event) => event.type === "session.commentary.append")).toEqual([]);
});

it("starts the phone without work typed on the laptop unless the user opts in", async () => {
  const h = await fixture();
  await startCall(h.baseUrl, { clientId: "work-brief-laptop" });
  await postJson(`${h.baseUrl}/hooks/user-prompt-submit`, { session_id: "reservation-session", prompt: "Repair the heading parser." });
  await postJson(`${h.baseUrl}/hooks/stop`, { session_id: "reservation-session", last_assistant_message: "Should blank headings be accepted?" });
  const phone = await h.phone();
  expect(await phone.exchange("v=0 synthetic phone offer", "work-brief-phone")).toBe(FAKE_SDP_ANSWER);
  expect(h.instructions).toHaveLength(2);
  expect(h.instructions[1]).not.toMatch(/heading|# Work at call setup/u);
});

it("bug: release after a successful start is a no-op on the reservation and live phase", async () => {
  const h = await fixture();
  const options = observed.options.at(-1);
  if (options === undefined) throw new Error("mailbox collaborator unavailable");
  const reservation = options.reserveCall({ sdpOffer: "v=0 synthetic", clientId: "reservation-phone", userName: null, standbyCues: false }, "reservation-mailbox");
  if (reservation === null) throw new Error("phone was refused");
  expect(await reservation.answerOffer(() => undefined, () => Promise.resolve())).toBe(FAKE_SDP_ANSWER);
  expect(reservation.cancellation.aborted).toBe(false);
  reservation.release();
  reservation.release();
  expect(reservation.cancellation.aborted).toBe(false);
  expect(h.server.stateStore.state.call).toMatchObject({ phase: "connecting", media: "phone" });
  reservation.answerWritten();
  expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "phone" });
});

it("bug: the mailbox finally path cannot cancel a successfully started phone", async () => {
  const h = await fixture();
  const phone = await h.phone();
  expect(await phone.exchange("v=0 synthetic", "reservation-phone")).toBe(FAKE_SDP_ANSWER);
  const reservation = observed.reservations[0];
  if (reservation === undefined) throw new Error("phone never reserved its call");
  expect(reservation.cancellation.aborted).toBe(false);
  await vi.waitFor(() => { expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "phone" }); });
});

it("keeps the phone connecting until its sealed SDP answer upload finishes", async () => {
  const h = await fixture("deliver");
  const phone = await h.phone();
  const exchange = phone.exchange("v=0 synthetic", "reservation-phone");
  try {
    await h.entered;
    expect(h.server.stateStore.state.call).toMatchObject({ phase: "connecting", media: "phone" });
  } finally {
    h.release();
    await expect(exchange).resolves.toBe(FAKE_SDP_ANSWER);
  }
  // The phone's media confirmation and the bridge's commit follow the delivered answer.
  await vi.waitFor(() => { expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "phone" }); });
});

it("bug: an old answer-upload failure cannot cancel a completed reservation or a later live phone", async () => {
  const h = await fixture("fail");
  const first = await h.phone();
  const oldExchange = first.exchange("v=0 first phone", "first-phone");
  void oldExchange.catch(() => undefined);
  await h.entered;
  await h.send("call.hangUp");
  const later = await h.phone();
  expect(await later.exchange("v=0 later phone", "later-phone")).toBe(FAKE_SDP_ANSWER);
  h.release();
  await h.failed;
  await first.elapseAnswerWait();
  await oldExchange.catch(() => undefined);
  expect(observed.reservations).toHaveLength(2);
  expect(observed.reservations.map((reservation) => reservation.cancellation.aborted)).toEqual([true, false]);
  await vi.waitFor(() => { expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "phone" }); });
});
