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
import { NoAnswerError, PhoneStartFailedError } from "../../src/web/mailbox-transport.js";
import { visibleState } from "../../src/http/surface-visibility.js";
import { HANG_UP_PHRASE } from "../../src/openai/trigger-phrases.js";
import { openMailboxState, sealDesiredState, sealMediaReady } from "../../src/mailbox/call-objects.js";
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
  readonly failure?: "signing" | "voice" | "voice-timeout";
  readonly resolving?: ReturnType<typeof gate>;
  readonly choice?: "session.bind" | "call.place" | "remoteLink.mintForSession";
  readonly laptop?: boolean;
  readonly replaceLaptop?: boolean;
  readonly laptopGate?: ReturnType<typeof gate>;
  readonly phoneSidebandConnecting?: boolean;
  readonly hangUpBeforeOffer?: boolean;
  readonly credentials?: ReturnType<typeof gate>;
  readonly refusalWrite?: ReturnType<typeof gate>;
  readonly answerWrite?: ReturnType<typeof gate>;
  /** Holds the call's first committed status write until the test releases storage. */
  readonly committedStatusWrite?: ReturnType<typeof gate>;
  /** The held committed status write gives up when the bridge abandons it, as a real upload does. */
  readonly committedStatusAbandonable?: boolean;
  readonly rejectAnswerWrite?: boolean;
  readonly manualPhoneMedia?: boolean;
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
  let offered = false;
  const waitForCredentials = async (): Promise<void> => {
    if (!offered || options.credentials === undefined || options.refusalWrite !== undefined) return;
    signing.enter();
    await options.credentials.waiting;
  };
  const failed = gate();
  const events: EmitInput<EventKind>[] = [];
  let voiceCreates = 0;
  const moves: string[] = [];
  let heldStatus: string | null = null;

  let heldAnswer = false;
  let heldCommittedStatus = false;
  /** Both platform resolution paths refer to the same synthetic session and gate. */
  const resolveSession = async (sessionId: string) => {
    if (options.resolving !== undefined) {
      options.resolving.enter();
      await options.resolving.waiting;
    }
    return { sessionId, socketPath: "/tmp/synthetic-handshake.sock",
      token: null, label: sessionId, cwd: "/synthetic-handshake", interrupt: { kind: "none" as const } };
  };
  const { server, port, holdClose, dropCall, sidebandCount, openSideband, disconnectSideband, voiceEvent, voiceSends } = await startBridge(0, {
    socketValidationSupported: () => Promise.resolve(false),
    resolveBoundSession: resolveSession,
    resolveListedSession: resolveSession,
    ...(options.phoneSidebandConnecting === true ? { connectingSideband: options.laptop === true ? 2 : 1 } : {}),
    createSession: async (_params, _credentials, signal) => {
      const create = ++voiceCreates;
      const isLaptop = create === 1 && (options.laptop === true || options.laptopGate !== undefined);
      if (isLaptop && options.laptopGate !== undefined) {
        options.laptopGate.enter();
        await options.laptopGate.waiting;
      }
      if (!isLaptop && options.voiceGate !== undefined) {
        options.voiceGate.enter();
        await options.voiceGate.waiting;
      }
      if (!isLaptop) {
        if (options.failure === "voice") throw new Error("synthetic voice failure");
        if (options.failure === "voice-timeout") {
          if (signal === undefined) throw new Error("phone create has no deadline");
          signal.throwIfAborted();
          await new Promise<never>((_resolve, reject) => {
            signal.addEventListener("abort", () => { reject(new Error("synthetic create timeout")); }, { once: true });
          });
        }
      }
      return { session: { id: `live_${String(create)}` }, transport: { type: "webrtc", sdp: FAKE_SDP_ANSWER } };
    },
    emit: (event) => {
      events.push(event);
      if (event.kind === "mailbox.answer-failed") failed.enter();
      if (event.kind === "call.moved-to-phone") moves.push(event.kind);
    },
    exit: () => undefined,
    mailbox: { store: { ...fake.store, async credentialExpiry() {
      await waitForCredentials();
      return fake.store.credentialExpiry();
    }, async putObject(key, body, contentType, signal) {
      if (!heldCommittedStatus && options.committedStatusWrite !== undefined && key.endsWith("/status") && key === `calls/${firstMailboxId}/status`) {
        heldCommittedStatus = true;
        options.committedStatusWrite.enter();
        const abandoned = options.committedStatusAbandonable === true && signal !== undefined
          ? new Promise<never>((_resolve, reject) => {
            signal.addEventListener("abort", () => { reject(new Error("synthetic upload abandoned")); }, { once: true });
          })
          : new Promise<never>(() => undefined);
        await Promise.race([options.committedStatusWrite.waiting, abandoned]);
      }
      if (key.endsWith("/answer") && key === `calls/${firstMailboxId}/answer`) {
        if (options.refusalWrite !== undefined) {
          options.refusalWrite.enter();
          await options.refusalWrite.waiting;
        }
        if (!heldAnswer && options.answerWrite !== undefined) {
          heldAnswer = true;
          options.answerWrite.enter();
          await options.answerWrite.waiting;
          if (options.rejectAnswerWrite === true) throw new Error("synthetic answer write failure");
        }
      }
      signal?.throwIfAborted();
      return fake.store.putObject(key, body, contentType, signal);
    }, async presign(method, key, ttlMs, contentType, versionId) {
      if (method === "GET" && key.endsWith("/status")) {
        heldStatus ??= key;
        if (options.holdOnlyFirst !== true || key === heldStatus) {
          signing.enter();
          if (options.refusalWrite !== undefined) await options.credentials?.waiting;
          else if (options.credentials === undefined) await signing.waiting;
          if (options.failure === "signing") throw new Error("synthetic signing failure");
        }
      }
      return fake.store.presign(method, key, ttlMs, contentType, versionId);
    } }, timings: FAST_MAILBOX_TIMINGS },
  });
  let laptopCloseHeld = false;
  let releaseLaptopClose: (() => void) | undefined;
  const pending: { exchange?: Promise<string>; expire?: () => Promise<void>; choice?: ReturnType<typeof send> } = {};
  let laptop: ReturnType<typeof server.createVoiceSession> | undefined;
  cleanups.push(async () => {
    options.resolving?.release();
    options.voiceGate?.release();
    options.laptopGate?.release();
    signing.release();
    options.credentials?.release();
    options.refusalWrite?.release();
    options.answerWrite?.release();
    options.committedStatusWrite?.release();
    releaseLaptopClose?.();
    await server.close();
    await laptop?.catch(() => undefined);
    await pending.choice;
    await pending.expire?.();
    await pending.exchange?.catch(() => undefined);
  });
  server.bindSession({ sessionId: "original-session", socketPath: "/tmp/synthetic-handshake.sock", token: null,
    label: "original-project", cwd: "/original-project", interrupt: { kind: "none" } });
  let sequence = 0;
  /** Every action passes through the production command router; secrets are never logged. */
  async function send(name: string, args: unknown = {}) {
    const body = { surface: { host: name === "call.place" ? "claude-code" : "cli", role: name === "remoteLink.mint" ? "launcher" : "control", id: "race-caller" },
      command: { type: "command", id: `race-${String(++sequence)}`, name, args } };
    if (name === "call.place") {
      const placed = await postSocketJson(requireSocket(server.socketPath), "/api/surface/commands", body);
      return bridgeEnvelopeSchema.parse(placed.body);
    }
    const response = await fetch(`http://127.0.0.1:${String(port)}/api/surface/commands`, {
      method: "POST", headers: { "content-type": "application/json", connection: "close" },
      body: JSON.stringify(body),
    });
    return bridgeEnvelopeSchema.parse(await response.json());
  }
  if (options.laptopGate !== undefined) {
    laptop = server.createVoiceSession({ sdpOffer: "v=0 laptop", clientId: "laptop-page", userName: null });
    void laptop.catch(() => undefined);
    await options.laptopGate.entered;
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
  const phone = await openOnPhone(fake, commandResultSchemas["remoteLink.mint"].parse(minted.result).link, false, false);
  if (options.replaceLaptop === true) {
    releaseLaptopClose = holdClose();
    laptop = server.createVoiceSession({ sdpOffer: "v=0 replacement laptop", clientId: "replacement-laptop", userName: null });
    void laptop.catch(() => undefined);
    await vi.waitFor(() => { expect(events.some((event) => event.kind === "call.replaced")).toBe(true); });
  }
  const firstMailboxId = phone.link.id;
  if (options.hangUpBeforeOffer === true) speakHangUp(voiceEvent);
  offered = true;
  const phoneMediaStarted = async (): Promise<void> => {
    voiceEvent({ type: "session.started", event_id: "phone-ready", session: { id: "live_2" } });
    await phone.acknowledgeMedia();
  };
  const exchange = phone.exchange("v=0 synthetic phone", "synthetic-phone").then(async (sdp) => {
    if (options.manualPhoneMedia !== true) {
      await phoneMediaStarted();
      if ((options.laptop === true || options.laptopGate !== undefined) && !laptopCloseHeld) await vi.waitFor(() => { expect(moves).toContain("call.moved-to-phone"); });
    }
    return sdp;
  });
  pending.exchange = exchange;
  pending.expire = phone.elapseAnswerWait;
  void exchange.catch(() => undefined);
  if (options.hangUpBeforeOffer !== true) await signing.entered;
  else if (options.refusalWrite !== undefined) await Promise.race([signing.entered, options.refusalWrite.entered]);

  return { server, fake, phone, exchange, send, signing, failed, laterChoice, voiceCreates: () => voiceCreates, dropCall,
    laptop, moves, events, phoneMediaStarted, releaseLaptopClose, sidebandCount, openSideband, disconnectSideband, voiceEvent, voiceSends,
    holdLaptopClose: () => {
      laptopCloseHeld = true;
      releaseLaptopClose = holdClose();
      return releaseLaptopClose;
    },
  };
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

it("bug: a phone whose offer was accepted hears nothing when the session it was for is replaced", async () => {
  const h = await heldOffer();
  h.server.bindSession({ sessionId: "later-session", socketPath: "/tmp/synthetic-later.sock", token: null,
    label: "later-project", cwd: "/later-project", interrupt: { kind: "none" } });
  h.signing.release();
  await expect(h.exchange).rejects.toBeInstanceOf(PhoneStartFailedError);
  expect(h.voiceCreates()).toBe(0);
  expect(h.server.stateStore.state.call.phase).toBe("idle");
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

/** The call as the laptop page is sent it: the page asks for the handover in its socket URL. */
function laptopPageCall(h: Awaited<ReturnType<typeof heldOffer>>) {
  return visibleState(h.server.stateStore.state, "media", { phoneHandover: true }).call;
}

it("tells the laptop page its call is moving from the phone's offer until the phone holds the call", async () => {
  const h = await heldOffer({ laptop: true });
  expect(laptopPageCall(h)).toMatchObject({ phase: "live", media: "laptop", phoneHandover: "pending" });
  // A page or terminal that did not ask is not sent a field its strict schema would refuse.
  expect(visibleState(h.server.stateStore.state, "media").call).not.toHaveProperty("phoneHandover");
  h.signing.release();
  expect(await h.exchange).toBe(FAKE_SDP_ANSWER);
  await vi.waitFor(() => { expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "phone" }); });
  expect(laptopPageCall(h)).not.toHaveProperty("phoneHandover");
});

it("stops saying the call is moving when the phone's set-up fails and the laptop keeps the call", async () => {
  const h = await heldOffer({ failure: "signing", laptop: true });
  expect(laptopPageCall(h).phoneHandover).toBe("pending");
  h.signing.release();
  await h.failed.entered;
  await vi.waitFor(() => { expect(laptopPageCall(h)).not.toHaveProperty("phoneHandover"); });
  expect(laptopPageCall(h)).toMatchObject({ phase: "live", media: "laptop" });
});

it("never reports a move for a phone that starts its own call", async () => {
  const h = await heldOffer();
  expect(laptopPageCall(h)).toMatchObject({ phase: "connecting", media: "phone" });
  expect(laptopPageCall(h)).not.toHaveProperty("phoneHandover");
});

it("a failed phone preparation preserves the existing laptop call and its mute", async () => {
  const h = await heldOffer({ failure: "signing", laptop: true });
  expect.soft(h.server.stateStore.state.muted).toBe(true);
  h.signing.release();
  await h.failed.entered;
  expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "laptop" });
  expect(h.server.stateStore.state.muted).toBe(true);
});

it("a failed phone voice start leaves the laptop call live and muted", async () => {
  const voiceGate = gate();
  const h = await heldOffer({ failure: "voice", laptop: true, voiceGate });
  h.signing.release();
  await voiceGate.entered;
  expect.soft(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "laptop" });
  expect.soft(h.server.stateStore.state.muted).toBe(true);
  voiceGate.release();
  await h.failed.entered;
  expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "laptop" });
  expect(h.server.stateStore.state.muted).toBe(true);
  expect(await h.server.endVoice("laptop-page")).toBe(true);
  await expect(h.exchange).rejects.toBeInstanceOf(PhoneStartFailedError);
});

it("releases the expired setup while shared credentials still block its refusal write", async () => {
  const deadline = new AbortController();
  const credentials = gate();
  const refusalWrite = gate();
  vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  const h = await heldOffer({ laptop: true, credentials, refusalWrite, holdOnlyFirst: true });
  deadline.abort();
  await refusalWrite.entered;
  expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "laptop" });
  expect(h.voiceCreates()).toBe(1);
  expect(h.moves).toEqual([]);
  expect(h.fake.objects.has(`calls/${h.phone.link.id}/answer`)).toBe(false);
  const minted = await h.send("remoteLink.mint");
  if (minted.type !== "ack") throw new Error("test invitation unavailable");
  const second = await openOnPhone(h.fake, commandResultSchemas["remoteLink.mint"].parse(minted.result).link);
  const exchange = second.exchange("v=0 later phone", "later-phone");
  void exchange.catch(() => undefined);
  expect(await exchange).toBe(FAKE_SDP_ANSWER);
  await vi.waitFor(() => { expect(h.server.stateStore.state.call.media).toBe("phone"); });
  expect(h.voiceCreates()).toBe(2);
  expect(h.fake.objects.has(`calls/${h.phone.link.id}/answer`)).toBe(false);
  refusalWrite.release();
  credentials.release();
  await expect(h.exchange).rejects.toBeInstanceOf(PhoneStartFailedError);
});

it("returns a failed-start refusal when the phone create deadline expires", async () => {
  const voiceGate = gate();
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  const h = await heldOffer({ failure: "voice-timeout", laptop: true, voiceGate });
  h.signing.release();
  await voiceGate.entered;
  expect(timeout).toHaveBeenCalledExactlyOnceWith(30_000);
  voiceGate.release();
  deadline.abort();
  await expect(h.exchange).rejects.toBeInstanceOf(PhoneStartFailedError);
  expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "laptop" });
});

it("bug: a phone sideband disconnect before readiness keeps the laptop live and muted", async () => {
  const h = await heldOffer({ laptop: true, phoneSidebandConnecting: true });
  h.signing.release();
  await vi.waitFor(() => { expect(h.sidebandCount()).toBe(2); });
  h.disconnectSideband();
  await expect(h.exchange).rejects.toBeInstanceOf(PhoneStartFailedError);
  expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "laptop" });
  expect(h.server.stateStore.state.muted).toBe(true);
  expect(h.moves).toEqual([]);
}, 2_000);

it("bug: an idle phone is accepted before its connecting sideband fails", async () => {
  const h = await heldOffer({ phoneSidebandConnecting: true });
  const wentLive = vi.fn();
  const unsubscribe = h.server.stateStore.subscribe(({ state }) => {
    if (state.call.phase === "live" && state.call.media === "phone") wentLive();
  });
  cleanups.push(() => { unsubscribe(); return Promise.resolve(); });
  h.signing.release();
  await vi.waitFor(() => { expect(h.sidebandCount()).toBe(1); });
  h.disconnectSideband();
  await expect(h.exchange).rejects.toBeInstanceOf(PhoneStartFailedError);
  expect(wentLive).not.toHaveBeenCalled();
  expect(h.server.stateStore.state.call.phase).toBe("idle");
});

/** The voice service confirms the user's request while the laptop holds the call. */
function speakHangUp(voiceEvent: (event: unknown, sideband: number) => void): void {
  voiceEvent({ type: "session.input_transcript.delta", event_id: "i1", delta: "Hang up please.", start_ms: 0, end_ms: 1 }, 0);
  voiceEvent({ type: "session.output_transcript.delta", event_id: "o1", delta: `${HANG_UP_PHRASE}. `, start_ms: 2, end_ms: 10_000 }, 0);
}

it("bug: opening the phone during spoken hang-up playout takes over the laptop", async () => {
  const h = await heldOffer({ laptop: true, phoneSidebandConnecting: true });
  h.signing.release();
  await vi.waitFor(() => { expect(h.sidebandCount()).toBe(2); });
  speakHangUp(h.voiceEvent);
  expect(h.events.some((event) => event.kind === "hangup.scheduled")).toBe(true);
  expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "laptop" });
  h.openSideband();
  await expect(h.exchange).rejects.toBeInstanceOf(PhoneStartFailedError);
  await vi.waitFor(() => {
    expect(h.events).toContainEqual(expect.objectContaining({ kind: "call.ended", data: { by: "agent" } }));
  }, { timeout: 2_000 });
  expect(h.server.stateStore.state.call.phase).toBe("idle");
  expect(h.moves).toEqual([]);
});

it("refuses an offer received during spoken hang-up even if the laptop drops before playout finishes", async () => {
  const refusalWrite = gate();
  const h = await heldOffer({ laptop: true, hangUpBeforeOffer: true, refusalWrite, phoneSidebandConnecting: true, manualPhoneMedia: true });
  expect(h.events.some((event) => event.kind === "hangup.scheduled")).toBe(true);
  h.signing.release();
  let refusing = false;
  void refusalWrite.entered.then(() => { refusing = true; });
  await vi.waitFor(() => { expect(refusing || h.sidebandCount() === 2).toBe(true); });
  expect(h.voiceCreates()).toBe(1);
  h.dropCall("synthetic laptop disconnect");
  refusalWrite.release();
  await expect(h.exchange).rejects.toBeInstanceOf(PhoneStartFailedError);
  expect(h.server.stateStore.state.call.phase).toBe("idle");
  expect(h.moves).toEqual([]);
});

it.each(["stalled", "rejected"] as const)("preserves the laptop when the staged answer write is %s", async (failure) => {
  const deadline = new AbortController();
  const answerWrite = gate();
  vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  const h = await heldOffer({ laptop: true, answerWrite, rejectAnswerWrite: true, manualPhoneMedia: true });
  h.signing.release();
  await answerWrite.entered;
  expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "laptop" });
  if (failure === "stalled") deadline.abort();
  else answerWrite.release();
  await h.failed.entered;
  expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "laptop" });
  expect(h.moves).toEqual([]);
  if (failure === "rejected") await expect(h.exchange).rejects.toBeInstanceOf(PhoneStartFailedError);
  else {
    await h.phone.elapseAnswerWait();
    await expect(h.exchange).rejects.toBeInstanceOf(NoAnswerError);
  }
});

it("expires an idle phone with its accepted answer PUT held and admits a second phone", async () => {
  const deadline = new AbortController();
  const answerWrite = gate();
  vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  const h = await heldOffer({ answerWrite, holdOnlyFirst: true });
  h.signing.release();
  await answerWrite.entered;
  expect(h.server.stateStore.state.call).toMatchObject({ phase: "connecting", media: "phone" });
  deadline.abort();
  await h.failed.entered;
  expect(h.server.stateStore.state.call.phase).toBe("idle");

  const minted = await h.send("remoteLink.mint");
  if (minted.type !== "ack") throw new Error("test invitation unavailable");
  const second = await openOnPhone(h.fake, commandResultSchemas["remoteLink.mint"].parse(minted.result).link);
  expect(await second.exchange("v=0 second phone", "second-phone")).toBe(FAKE_SDP_ANSWER);
  await vi.waitFor(() => { expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "phone" }); });
  expect(h.voiceCreates()).toBe(2);
  expect(h.voiceSends(0)).toContainEqual(expect.objectContaining({ type: "session.close" }));
  expect(h.voiceSends(1)).not.toContainEqual(expect.objectContaining({ type: "session.close" }));
  await h.phone.elapseAnswerWait();
  await expect(h.exchange).rejects.toBeInstanceOf(NoAnswerError);
});

it("publishes the phone answer while the laptop owns the call and moves only after media starts", async () => {
  const h = await heldOffer({ laptop: true, phoneSidebandConnecting: true, manualPhoneMedia: true });
  h.signing.release();
  await vi.waitFor(() => { expect(h.sidebandCount()).toBe(2); });
  h.openSideband();
  expect(await h.exchange).toBe(FAKE_SDP_ANSWER);
  expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "laptop" });
  expect(h.moves).toEqual([]);
  await h.phoneMediaStarted();
  await vi.waitFor(() => { expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "phone" }); });
  expect(h.moves).toEqual(["call.moved-to-phone"]);
});

it("bug: a phone hang-up stated before its media acknowledgement lands keeps the laptop's call (the acknowledgement overwrote the hang-up)", async () => {
  const h = await heldOffer({ laptop: true, phoneSidebandConnecting: true, manualPhoneMedia: true });
  h.signing.release();
  await vi.waitFor(() => { expect(h.sidebandCount()).toBe(2); });
  h.openSideband();
  expect(await h.exchange).toBe(FAKE_SDP_ANSWER);
  const channel = h.phone.call();
  if (channel === null) throw new Error("The accepted phone must hold its own channel");
  // The phone's acknowledgement PUT is still in flight when its user taps End: the hang-up lands
  // first and the acknowledgement after it, before the bridge next reads either.
  const hangUp = await sealDesiredState(channel.callKey, channel.id, { seq: 1, muted: false, call: "ended", microphoneLost: false });
  const acknowledgement = await sealMediaReady(channel.callKey, channel.id);
  h.fake.objects.set(`calls/${channel.id}/control`, hangUp);
  h.fake.objects.set(`calls/${channel.id}/media`, acknowledgement);
  await h.failed.entered;
  expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "laptop" });
  expect(h.moves).toEqual([]);
  expect(h.events.some((event) => event.kind === "mailbox.handing-over")).toBe(false);
  expect(h.voiceSends(0)).not.toContainEqual(expect.objectContaining({ type: "session.close" }));
  expect(h.voiceSends(1)).toContainEqual(expect.objectContaining({ type: "session.close" }));
  // The phone was never told it held the call.
  expect(h.fake.objects.get(`calls/${channel.id}/status`)?.byteLength ?? 0).toBe(0);
  // Its acknowledgement is not left behind for a call that never moved.
  await vi.waitFor(() => { expect(h.fake.objects.get(`calls/${channel.id}/media`)?.byteLength ?? 0).toBe(0); });
});

it("bug: a phone offer expires behind a stalled laptop create and cannot take over later", async () => {
  const laptopGate = gate();
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  const h = await heldOffer({ laptopGate });
  h.signing.release();
  expect.soft(timeout).toHaveBeenCalledExactlyOnceWith(30_000);
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  deadline.abort();
  await vi.waitFor(() => { expect(h.server.stateStore.state.call.media).toBe("laptop"); });
  await expect(h.exchange).rejects.toBeInstanceOf(PhoneStartFailedError);
  await h.phone.elapseAnswerWait();
  laptopGate.release();
  await h.laptop;
  // A later start drains the setup queue, including any accidentally retained phone start.
  await h.server.createVoiceSession({ sdpOffer: "v=0 another laptop", clientId: "later-laptop", userName: null });
  expect(h.voiceCreates()).toBe(2);
  expect(h.moves).toEqual([]);
});

it("bug: spoken hang-up cancels an accepted phone while its voice create is pending", async () => {
  const voiceGate = gate();
  const h = await heldOffer({ laptop: true, voiceGate });
  h.signing.release();
  await voiceGate.entered;
  h.voiceEvent({ type: "session.input_transcript.delta", event_id: "i1", delta: "Hang up please.", start_ms: 0, end_ms: 1 });
  h.voiceEvent({ type: "session.output_transcript.delta", event_id: "o1", delta: `${HANG_UP_PHRASE}. `, start_ms: 2, end_ms: 3 });
  await vi.waitFor(() => { expect(h.server.stateStore.state.call.phase).toBe("idle"); });
  voiceGate.release();
  await expect(h.exchange).rejects.toBeInstanceOf(PhoneStartFailedError);
  expect(h.server.stateStore.state.call.phase).toBe("idle");
  expect(h.moves).toEqual([]);
});

it("bug: a queued phone handover starts unmuted when the laptop opens ahead of it", async () => {
  const laptopGate = gate();
  const voiceGate = gate();
  const h = await heldOffer({ laptopGate, voiceGate });
  h.signing.release();
  // Let the phone finish signing and request voice while the laptop create is still held.
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  laptopGate.release();
  await h.laptop;
  await voiceGate.entered;
  expect(await h.send("call.setMuted", { muted: true })).toMatchObject({ type: "ack" });
  expect(h.server.stateStore.state.muted).toBe(true);
  voiceGate.release();
  await h.exchange;
  expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "phone" });
  expect(h.server.stateStore.state.muted).toBe(false);
});

it("bug: a phone handover keeps a mute requested for the next queued laptop call", async () => {
  const voiceGate = gate();
  const h = await heldOffer({ laptop: true, voiceGate });
  h.signing.release();
  await voiceGate.entered;
  const local = h.server.createVoiceSession({ sdpOffer: "v=0 later laptop", clientId: "later-laptop", userName: null });
  expect(await h.send("call.setMuted", { muted: true })).toMatchObject({ type: "ack" });
  voiceGate.release();
  await h.exchange;
  await local;
  expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "laptop" });
  expect(h.server.stateStore.state.muted).toBe(true);
});

it.each(["hang-up", "shutdown"] as const)("a committed phone setup still honors %s", async (action) => {
  const h = await heldOffer({ laptop: true });
  const releaseClose = h.holdLaptopClose();
  h.signing.release();
  await vi.waitFor(() => { expect(h.server.stateStore.state.call.phase).toBe("ending"); });
  const end = action === "hang-up" ? h.send("call.hangUp") : h.server.close();
  try {
    await vi.waitFor(() => {
      expect(h.events.some((event) => event.kind === (action === "hang-up" ? "mailbox.answer-failed" : "mailbox.answered-stopping"))).toBe(true);
    });
  } finally {
    releaseClose();
    await end;
  }
  expect(h.moves).toEqual([]);
  expect(h.server.stateStore.state.call.phase).toBe("idle");
});

it("refuses a phone whose sideband closes while the laptop's handover is finishing", async () => {
  const h = await heldOffer({ laptop: true });
  const releaseClose = h.holdLaptopClose();
  const reportedPhone = vi.fn();
  const unsubscribe = h.server.stateStore.subscribe(({ state }) => {
    if (state.call.media === "phone") reportedPhone();
  });
  cleanups.push(() => { unsubscribe(); return Promise.resolve(); });
  h.signing.release();
  await vi.waitFor(() => {
    expect(h.server.stateStore.state.call.phase).toBe("ending");
    expect(h.voiceCreates()).toBe(2);
  });
  h.dropCall("synthetic phone disconnect");
  releaseClose();
  await h.failed.entered;
  expect(h.moves).toEqual([]);
  expect(reportedPhone).not.toHaveBeenCalled();
  expect(h.server.stateStore.state.call.phase).toBe("idle");
});

it("bug: an offer accepted for an ending laptop takes over its replacement", async () => {
  const h = await heldOffer({ laptop: true, replaceLaptop: true });
  h.signing.release();
  h.releaseLaptopClose?.();
  await h.laptop;
  await expect(h.exchange).rejects.toBeInstanceOf(PhoneStartFailedError);
  expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "laptop" });
  expect(h.voiceCreates()).toBe(2);
  expect(h.moves).toEqual([]);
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
  await vi.waitFor(() => { expect(h.server.stateStore.state.call).toMatchObject({ phase: "live", media: "phone" }); });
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

// `ready` (an agent getting a call ready for its own session) may only bind an idle bridge; a
// phone invitation in use or a laptop call closing for a phone takeover is not idle.
// @see ../../../../docs/superpowers/specs/2026-12-09-ready-call.md
it("bug: ready cannot move the binding while a laptop call is closing for a phone takeover", async () => {
  const h = await heldOffer({ laptop: true });
  const releaseClose = h.holdLaptopClose();
  h.signing.release();
  await vi.waitFor(() => { expect(h.server.stateStore.state.call.phase).toBe("ending"); });
  const result = await h.server.readyCall("later-session");
  expect(result).toEqual({ outcome: "busy", starting: false, session: { label: "original-project" } });
  expect(h.server.boundSession?.sessionId).toBe("original-session");
  releaseClose();
  await h.exchange;
  await vi.waitFor(() => { expect(h.moves).toContain("call.moved-to-phone"); });
  expect(h.server.boundSession?.sessionId).toBe("original-session");
});

it("bug: ready cannot retire an accepted phone offer while it is being prepared", async () => {
  const h = await heldOffer();
  // The accepted offer is a call starting on the original session.
  expect(await h.server.readyCall("later-session")).toEqual({ outcome: "busy", starting: true, session: { label: "original-project" } });
  expect(h.server.boundSession?.sessionId).toBe("original-session");
  h.signing.release();
  expect(await h.exchange).toBe(FAKE_SDP_ANSWER);
  expect(h.server.boundSession?.sessionId).toBe("original-session");
});

/** Every non-empty status the phone's channel received names only the call's own session. */
type HeldOffer = Awaited<ReturnType<typeof heldOffer>>;

async function expectOnlyOriginalSession(h: HeldOffer, channel: NonNullable<ReturnType<HeldOffer["phone"]["call"]>>): Promise<void> {
  const key = `calls/${channel.id}/status`;
  await vi.waitFor(async () => {
    const body = h.fake.objects.get(key);
    if (body === undefined) throw new Error("Waiting for the phone's final status");
    expect(await openMailboxState(channel.callKey, channel.id, body)).toMatchObject({
      state: { call: { phase: "idle" }, session: { id: "original-session", label: "original-project" } },
    });
  });
  for (const { body } of h.fake.writes.filter((write) => write.key === key && write.body.byteLength > 0)) {
    expect((await openMailboxState(channel.callKey, channel.id, body)).state.session).toMatchObject({
      id: "original-session", label: "original-project",
    });
  }
}

// Regression (issue 306): ready stayed refused while an ended phone call's first status upload was
// stalled, and lifting that refusal alone published the new binding to the old phone.
it("bug: ready after a phone call ends neither waits for its stalled status upload nor exposes the new binding", async () => {
  const committedStatusWrite = gate();
  const h = await heldOffer({ committedStatusWrite });
  h.signing.release();
  expect(await h.exchange).toBe(FAKE_SDP_ANSWER);
  await committedStatusWrite.entered;
  const channel = h.phone.call();
  if (channel === null) throw new Error("The accepted phone must have its own channel");
  const ready = () => postSocketJson(requireSocket(h.server.socketPath), "/api/tools/ready", { sessionId: "later-session" });
  expect((await ready()).body).toMatchObject({ outcome: "busy", session: { label: "original-project" } });

  expect(await h.send("call.hangUp")).toMatchObject({ type: "ack" });
  expect(h.server.stateStore.state.call.phase).toBe("idle");
  expect((await ready()).body).toMatchObject({ outcome: "ready", session: { label: "later-session" } });
  expect(h.server.stateStore.state.session).toMatchObject({ id: "later-session" });
  expect(h.voiceCreates()).toBe(1);

  committedStatusWrite.release();
  await expectOnlyOriginalSession(h, channel);
});

it("bug: after ready rebinds past an ended phone call, the new session's phone link is not refused as busy", async () => {
  const committedStatusWrite = gate();
  const h = await heldOffer({ committedStatusWrite });
  h.signing.release();
  expect(await h.exchange).toBe(FAKE_SDP_ANSWER);
  await committedStatusWrite.entered;
  expect(await h.send("call.hangUp")).toMatchObject({ type: "ack" });
  expect((await postSocketJson(requireSocket(h.server.socketPath), "/api/tools/ready", { sessionId: "later-session" })).body)
    .toMatchObject({ outcome: "ready" });

  // The ended call's first status upload is still stalled while the new session's phone answers.
  const minted = await h.send("remoteLink.mint");
  if (minted.type !== "ack") throw new Error("the later session must be able to mint its own link");
  const laterPhone = await openOnPhone(h.fake, commandResultSchemas["remoteLink.mint"].parse(minted.result).link, false, false);
  expect(await laterPhone.exchange("v=0 later phone", "later-phone")).toBe(FAKE_SDP_ANSWER);
  expect(h.events.some((event) => event.kind === "mailbox.answered-busy")).toBe(false);
  expect(h.voiceCreates()).toBe(2);
  committedStatusWrite.release();
});

it("bug: a stalled first status upload is abandoned at its deadline and the ended call's status still reaches the phone", async () => {
  const committedStatusWrite = gate();
  const h = await heldOffer({ committedStatusWrite, committedStatusAbandonable: true });
  h.signing.release();
  expect(await h.exchange).toBe(FAKE_SDP_ANSWER);
  await committedStatusWrite.entered;
  const channel = h.phone.call();
  if (channel === null) throw new Error("The accepted phone must have its own channel");
  expect(await h.send("call.hangUp")).toMatchObject({ type: "ack" });
  expect((await postSocketJson(requireSocket(h.server.socketPath), "/api/tools/ready", { sessionId: "later-session" })).body)
    .toMatchObject({ outcome: "ready" });
  // Never released: only the bridge's own deadline lets the final status through.
  await expectOnlyOriginalSession(h, channel);
});

it("bug: ready cannot retire a phone link nobody has used yet", async () => {
  const fake = fakeStore();
  const resolveSession = (sessionId: string) => Promise.resolve({ sessionId, socketPath: "/tmp/synthetic-handshake.sock",
    token: null, label: sessionId, cwd: "/synthetic-handshake", interrupt: { kind: "none" as const } });
  const { server, port } = await startBridge(0, {
    socketValidationSupported: () => Promise.resolve(false),
    resolveBoundSession: resolveSession,
    resolveListedSession: resolveSession,
    mailbox: { store: fake.store, timings: FAST_MAILBOX_TIMINGS },
  });
  cleanups.push(() => server.close());
  server.bindSession({ sessionId: "original-session", socketPath: "/tmp/synthetic-handshake.sock", token: null,
    label: "original-project", cwd: "/original-project", interrupt: { kind: "none" } });
  const minted = await fetch(`http://127.0.0.1:${String(port)}/api/surface/commands`, {
    method: "POST", headers: { "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ surface: { host: "cli", role: "launcher", id: "link-cli" }, command: { type: "command", id: "mint-1", name: "remoteLink.mint", args: {} } }),
  });
  expect(bridgeEnvelopeSchema.parse(await minted.json())).toMatchObject({ type: "ack" });
  const pendingLink = server.stateStore.state.remoteLink;
  expect(pendingLink).not.toBeNull();

  expect(await server.readyCall("later-session")).toMatchObject({ outcome: "unavailable" });
  expect(server.boundSession?.sessionId).toBe("original-session");
  expect(server.stateStore.state.remoteLink).toEqual(pendingLink);
});
