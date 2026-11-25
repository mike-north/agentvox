/**
 * An accepted phone offer owns its original session while call-channel storage is prepared.
 * These real-router regressions hold presigning or session lookup at a known boundary and
 * assert session isolation, honest starting state, and release of cancelled/failed work.
 * Only storage and voice transport are fake; no real session or mailbox is contacted.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-01-mailbox-remote-design.md
 */
import { bridgeEnvelopeSchema, commandResultSchemas } from "@agtvox/contracts";
import { afterEach, expect, it, vi } from "vitest";
import type { EmitInput, EventKind } from "../../src/observability/events.js";
import { NoAnswerError } from "../../src/web/mailbox-transport.js";
import { openMailboxState } from "../../src/mailbox/call-objects.js";
import { FAKE_SDP_ANSWER, startBridge } from "../conformance/bridge-fixture.js";
import { fakeStore } from "../mailbox/fake-store.js";
import { FAST_MAILBOX_TIMINGS, openOnPhone } from "../mailbox/fake-phone.js";
import { postSocketJson, requireSocket } from "./helpers.js";

/** One storage or resolver boundary controlled by the test, rather than elapsed time. */
function gate() {
  let enter: () => void = () => undefined;
  let release: () => void = () => undefined;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  return { enter, release, entered, waiting };
}

/** Each fixture owns its gates, phone exchange and bridge, including failed assertions. */
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.restoreAllMocks();
});

/** The failure or concurrent operation that this fixture must make observable. */
interface OfferOptions {
  readonly failure?: "signing" | "voice";
  readonly resolving?: ReturnType<typeof gate>;
  readonly choice?: "session.bind" | "call.place" | "remoteLink.mintForSession";
  readonly laptop?: boolean;
  /** Holds voice creation after signing, when the accepted call is still starting. */
  readonly voiceGate?: ReturnType<typeof gate>;
  /** A replacement phone can prepare while the cancelled offer's storage remains held. */
  readonly holdOnlyFirst?: boolean;
  /** The user confirms the currently displayed busy call before lookup is held. */
  readonly agreedReplacement?: boolean;
}

/** A synthetic phone offer on its own ephemeral listener, held before a voice session can open. */
async function heldOffer(options: OfferOptions = {}) {
  const fake = fakeStore();
  const signing = gate();
  const failed = gate();
  const events: EmitInput<EventKind>[] = [];
  let voiceCreates = 0;
  let heldStatus: string | null = null;
  /** Both platform resolution paths refer to the same synthetic session and gate. */
  const resolveSession = async (sessionId: string) => {
    if (options.resolving !== undefined) {
      options.resolving.enter();
      await options.resolving.waiting;
    }
    return { sessionId, socketPath: "/tmp/synthetic-handshake.sock",
      token: null, label: sessionId, cwd: "/synthetic-handshake", interrupt: { kind: "none" as const } };
  };
  const { server, port } = await startBridge(0, {
    socketValidationSupported: () => Promise.resolve(false),
    resolveBoundSession: resolveSession,
    resolveListedSession: resolveSession,
    createSession: async () => {
      voiceCreates++;
      if (options.voiceGate !== undefined) {
        options.voiceGate.enter();
        await options.voiceGate.waiting;
      }
      if (options.failure === "voice") throw new Error("synthetic voice failure");
      return { session: { id: `live_${String(voiceCreates)}` }, transport: { type: "webrtc", sdp: FAKE_SDP_ANSWER } };
    },
    emit: (event) => {
      events.push(event);
      if (event.kind === "mailbox.answer-failed") failed.enter();
    },
    exit: () => undefined,
    mailbox: { store: { ...fake.store, async presign(method, key, ttlMs, contentType, versionId) {
      if (method === "GET" && key.endsWith("/status")) {
        heldStatus ??= key;
        if (options.holdOnlyFirst !== true || key === heldStatus) {
          signing.enter();
          await signing.waiting;
          if (options.failure === "signing") throw new Error("synthetic signing failure");
        }
      }
      return fake.store.presign(method, key, ttlMs, contentType, versionId);
    } }, timings: FAST_MAILBOX_TIMINGS },
  });
  const pending: { exchange?: Promise<string>; expire?: () => Promise<void>; choice?: ReturnType<typeof send> } = {};
  cleanups.push(async () => {
    options.resolving?.release();
    options.voiceGate?.release();
    signing.release();
    await server.close();
    await pending.choice;
    await pending.expire?.();
    await pending.exchange?.catch(() => undefined);
  });
  server.bindSession({ sessionId: "original-session", socketPath: "/tmp/synthetic-handshake.sock", token: null,
    label: "original-project", cwd: "/original-project", interrupt: { kind: "none" } });
  let sequence = 0;
  /** Every action passes through the production command router; secrets are never logged. */
  async function send(name: string, args: unknown = {}) {
    const response = await fetch(`http://127.0.0.1:${String(port)}/api/surface/commands`, {
      method: "POST", headers: { "content-type": "application/json", connection: "close" },
      body: JSON.stringify({ surface: { host: "cli", role: name === "remoteLink.mint" ? "launcher" : "control", id: "race-caller" },
        command: { type: "command", id: `race-${String(++sequence)}`, name, args } }),
    });
    return bridgeEnvelopeSchema.parse(await response.json());
  }
  if (options.laptop === true) {
    await server.createVoiceSession({ sdpOffer: "v=0 laptop", clientId: "laptop-page", userName: null });
    await send("call.setMuted", { muted: true });
  }
  let replacing: string | undefined;
  if (options.agreedReplacement === true) {
    const busy = await send("call.place", { sessionId: "later-session" });
    if (busy.type !== "ack") throw new Error("the existing call must be named before confirmation");
    const result = commandResultSchemas["call.place"].parse(busy.result);
    if (result.outcome !== "busy") throw new Error("there must be an existing call to replace");
    replacing = result.call;
  }
  const laterChoice = options.choice === undefined ? undefined : send(options.choice, {
    sessionId: "later-session", ...(replacing === undefined ? {} : { replacing }),
  });
  if (laterChoice !== undefined) pending.choice = laterChoice;
  if (options.resolving !== undefined) await options.resolving.entered;
  const minted = await send("remoteLink.mint");
  if (minted.type !== "ack") throw new Error("test invitation unavailable");
  const phone = await openOnPhone(fake, commandResultSchemas["remoteLink.mint"].parse(minted.result).link);
  const exchange = phone.exchange("v=0 synthetic phone", "synthetic-phone");
  pending.exchange = exchange;
  pending.expire = phone.elapseAnswerWait;
  void exchange.catch(() => undefined);
  await signing.entered;
  return { server, fake, phone, exchange, send, signing, failed, laterChoice, events, voiceCreates: () => voiceCreates };
}

it.each(["session.bind", "call.place", "remoteLink.mintForSession"])("bug: %s cannot retarget an accepted phone offer while call-channel signing waits", async (name) => {
  const h = await heldOffer();
  const later = await h.send(name, { sessionId: "later-session" });
  h.signing.release();
  expect(await h.exchange).toBe(FAKE_SDP_ANSWER);
  const channel = h.phone.call();
  if (channel === null) throw new Error("The accepted phone must hold its own channel");
  await vi.waitFor(() => { expect(h.fake.objects.get(`calls/${channel.id}/status`)?.byteLength).toBeGreaterThan(0); });
  const body = h.fake.objects.get(`calls/${channel.id}/status`);
  if (body === undefined) throw new Error("The accepted phone must receive its call state");
  const state = await openMailboxState(channel.callKey, channel.id, body);
  if (name !== "call.place") {
    expect.soft(later.type).toBe("rejected");
    if (later.type === "rejected") expect.soft(later.message).toContain("original-project");
  } else {
    expect.soft(later).toMatchObject({ type: "ack", result: { outcome: "busy", starting: true, session: { label: "original-project" } } });
  }
  expect.soft(h.server.boundSession?.sessionId).toBe("original-session");
  expect(state.state.session?.id).toBe("original-session");
});

it("an accepted offer is visibly connecting before any voice session opens", async () => {
  const h = await heldOffer();
  expect(h.server.stateStore.state.call).toMatchObject({ phase: "connecting", media: "phone" });
  expect(h.voiceCreates()).toBe(0);
});

it.each(["signing", "voice"] as const)("a failed %s preparation releases its reservation so a later Call can bind", async (failure) => {
  const h = await heldOffer({ failure });
  h.signing.release();
  await h.failed.entered;
  const starts = h.events.filter((event) => event.kind === "voice.start-failed");
  expect(starts).toHaveLength(failure === "voice" ? 1 : 0);
  if (failure === "voice") {
    const answers = h.events.filter((event) => event.kind === "mailbox.answer-failed");
    expect(answers).toHaveLength(1);
    const mailbox = answers[0]?.ids?.mailbox;
    expect(mailbox).toEqual(expect.any(String));
    expect(starts[0]?.ids?.mailbox).toBe(mailbox);
  }
  await vi.waitFor(() => { expect(h.server.stateStore.state.call.phase).toBe("idle"); });
  expect(await h.send("call.place", { sessionId: "later-session" })).toMatchObject({ type: "ack", result: { outcome: "placing" } });
  expect(h.server.boundSession?.sessionId).toBe("later-session");
});

it("a phone hung up during OpenAI creation records no voice failure after a late rejection", async () => {
  const voiceGate = gate();
  const h = await heldOffer({ failure: "voice", voiceGate });
  h.signing.release();
  await voiceGate.entered;
  expect(await h.send("call.hangUp")).toMatchObject({ type: "ack" });
  voiceGate.release();
  await h.failed.entered;
  expect(h.events.filter((event) => event.kind === "voice.start-failed")).toHaveLength(0);
});

it("bug: hang-up releases preparation, and late signing cannot resurrect the phone on a later session", async () => {
  const h = await heldOffer();
  expect(await h.send("call.hangUp")).toMatchObject({ type: "ack" });
  expect(h.server.stateStore.state.call.phase).toBe("idle");
  expect(await h.send("call.place", { sessionId: "later-session" })).toMatchObject({ type: "ack", result: { outcome: "placing" } });
  h.signing.release();
  await h.failed.entered;
  expect(h.voiceCreates()).toBe(0);
  expect(h.phone.call()).toBeNull();
  expect(h.server.stateStore.state.call.phase).toBe("idle");
  expect(h.server.boundSession?.sessionId).toBe("later-session");
});

it("bug: stopping the mailbox releases preparation and discards late signing", async () => {
  const h = await heldOffer();
  await h.server.close();
  expect(h.server.stateStore.state.call.phase).toBe("idle");
  h.signing.release();
  // Shutdown marks the bridge as stopping, so the late answer is refused as stopping rather
  // than failing: the phone learns why instead of waiting out its answer timeout.
  await expect(h.exchange).rejects.toThrow(/stopping/i);
  expect(h.voiceCreates()).toBe(0);
  expect(h.phone.call()).toBeNull();
  expect(h.server.stateStore.state.call.phase).toBe("idle");
});

it("a terminal stop names the connecting session and requires hang-up before releasing it", async () => {
  const h = await heldOffer();
  const socket = requireSocket(h.server.socketPath);
  expect(await postSocketJson(socket, "/api/bridge/stop", {})).toMatchObject({
    body: { ok: false, outcome: "call-not-idle", phase: "connecting", session: "original-project" },
  });
  expect(await postSocketJson(socket, "/api/bridge/stop", { hangUp: true })).toMatchObject({
    body: { ok: true, outcome: "stopping" },
  });
  expect(h.server.stateStore.state.call.phase).toBe("idle");
  h.signing.release();
  await expect(h.exchange).rejects.toThrow(/stopping/i);
  expect(h.voiceCreates()).toBe(0);
});

it.each(["session.bind", "call.place", "remoteLink.mintForSession"] as const)("bug: %s rechecks an offer accepted while session resolution waits", async (name) => {
  const resolving = gate();
  const h = await heldOffer({ resolving, choice: name });
  resolving.release();
  const result = await h.laterChoice;
  if (name === "call.place") {
    // A Call whose lookup finds the phone's call now starting is told about that call, so the
    // person can choose to end it, rather than binding over it.
    expect(result).toMatchObject({ type: "ack", result: { outcome: "busy", starting: true, session: { label: "original-project" } } });
  } else {
    expect(result?.type).toBe("rejected");
    if (result?.type === "rejected") expect(result.message).toContain("original-project");
  }
  expect(h.server.boundSession?.sessionId).toBe("original-session");
  h.signing.release();
  expect(await h.exchange).toBe(FAKE_SDP_ANSWER);
  expect(h.server.boundSession?.sessionId).toBe("original-session");
});

it("a failed phone preparation preserves the existing laptop call and its mute", async () => {
  const h = await heldOffer({ failure: "signing", laptop: true });
  expect.soft(h.server.stateStore.state.muted).toBe(true);
  h.signing.release();
  await h.failed.entered;
  expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "laptop" });
  expect(h.server.stateStore.state.muted).toBe(true);
});

it("a later local start keeps setup order and remains the final call after phone preparation", async () => {
  const h = await heldOffer();
  const local = h.server.createVoiceSession({ sdpOffer: "v=0 later laptop", clientId: "later-laptop", userName: null });
  // One event-loop turn lets the entirely local voice fake settle if it was incorrectly started.
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  expect.soft(h.voiceCreates()).toBe(0);
  h.signing.release();
  await h.exchange;
  await local;
  expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "laptop" });
});

it("a second accepted offer cannot replace a phone that acquired the call ahead of it", async () => {
  const h = await heldOffer();
  const minted = await h.send("remoteLink.mint");
  if (minted.type !== "ack") throw new Error("test invitation unavailable");
  const second = await openOnPhone(h.fake, commandResultSchemas["remoteLink.mint"].parse(minted.result).link);
  const exchange = second.exchange("v=0 second phone", "second-phone");
  void exchange.catch(() => undefined);
  // Consumption is observable before storage completes: both preparations now belong to this session.
  await vi.waitFor(() => { expect(h.server.stateStore.state.remoteLink).toBeNull(); });
  h.signing.release();
  await h.exchange;
  await expect(exchange).rejects.toThrow(/busy|already/i);
  expect(h.voiceCreates()).toBe(1);
});

it("a second phone cannot pass the first offer while its voice session is still opening", async () => {
  const voiceGate = gate();
  const h = await heldOffer({ voiceGate });
  h.signing.release();
  await voiceGate.entered;
  const minted = await h.send("remoteLink.mint");
  if (minted.type !== "ack") throw new Error("test invitation unavailable");
  const second = await openOnPhone(h.fake, commandResultSchemas["remoteLink.mint"].parse(minted.result).link);
  const exchange = second.exchange("v=0 second phone", "second-phone");
  void exchange.catch(() => undefined);
  await vi.waitFor(() => { expect(h.server.stateStore.state.remoteLink).toBeNull(); });
  voiceGate.release();
  await h.exchange;
  await expect(exchange).rejects.toThrow(/busy|already/i);
  expect(h.voiceCreates()).toBe(1);
});

it("a cancelled offer releases a later phone while its old storage operation is still pending", async () => {
  const h = await heldOffer({ holdOnlyFirst: true });
  await h.send("call.hangUp");
  expect(await h.send("call.place", { sessionId: "later-session" })).toMatchObject({ type: "ack", result: { outcome: "placing" } });
  const minted = await h.send("remoteLink.mint");
  if (minted.type !== "ack") throw new Error("test invitation unavailable");
  const second = await openOnPhone(h.fake, commandResultSchemas["remoteLink.mint"].parse(minted.result).link);
  expect(await second.exchange("v=0 later phone", "later-phone")).toBe(FAKE_SDP_ANSWER);
  h.signing.release();
  await h.failed.entered;
  expect(h.voiceCreates()).toBe(1);
  expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "phone" });
  expect(h.server.boundSession?.sessionId).toBe("later-session");
});

it("each router fixture owns an independent listener while another phone is starting", async () => {
  const first = await heldOffer();
  const second = await heldOffer();
  first.signing.release();
  second.signing.release();
  expect(await first.exchange).toBe(FAKE_SDP_ANSWER);
  expect(await second.exchange).toBe(FAKE_SDP_ANSWER);
  expect(first.voiceCreates()).toBe(1);
  expect(second.voiceCreates()).toBe(1);
});

it("an agreed replacement cancels an offer accepted during lookup and the phone gets its ordinary no-answer failure", async () => {
  const resolving = gate();
  const h = await heldOffer({ laptop: true, resolving, choice: "call.place", agreedReplacement: true });
  resolving.release();
  expect(await h.laterChoice).toMatchObject({ type: "ack", result: { outcome: "placing" } });
  h.signing.release();
  const noAnswer = expect(h.exchange).rejects.toBeInstanceOf(NoAnswerError);
  await h.phone.elapseAnswerWait();
  await noAnswer;
  expect(h.voiceCreates()).toBe(1);
  expect(h.server.stateStore.state.call.phase).toBe("idle");
  expect(h.server.boundSession?.sessionId).toBe("later-session");
});
