/**
 * A phone's call through the mailbox against a real bridge: the `AgentVoxServer` with its real
 * mailbox service, dispatcher and state store, the in-memory store in place of S3, and the page's
 * own mailbox code playing the phone (`fake-phone.ts`).
 *
 * Expected behavior is the plan's step 5: the phone's desired state turns into `call.setMuted`
 * and `call.hangUp` from the phone's identity, a mute from elsewhere reaches the phone in the
 * bridge's state, and nothing secret reaches the event log.
 *
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md ("Step 5: the phone on the mailbox transport")
 * @see ../../../../docs/superpowers/specs/2026-11-01-mailbox-remote-design.md
 * @see ../../../../docs/superpowers/specs/2026-12-09-phone-rejoin-design.md
 * @see ../../../../docs/configuration.md ("Standby for quiet calls")
 */
import { bridgeEnvelopeSchema, SURFACE_PROTOCOL } from "@agtvox/contracts";
import type { BridgeState, SurfaceIdentity } from "@agtvox/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dirname } from "node:path";
import { WebSocket as NodeWebSocket } from "ws";
import { SurfaceSocket } from "../../src/http/surface-socket.js";
import { HANG_UP_PHRASE } from "../../src/openai/trigger-phrases.js";
import { fromBase64Url, newKey, open, seal, toBase64Url } from "../../src/mailbox/crypto.js";
import { inspectBridge } from "../../src/doctor-command.js";
import { LiveVoiceSession } from "../../src/openai/live-session.js";
import { socketFetch } from "../../src/socket-http.js";
import { ANSWER_SCHEMA, OFFER_SCHEMA, answerAad, offerAad, openClaimantAnswer } from "../../src/mailbox/link.js";
import { openMailboxState, sealDesiredState, sealMediaReady } from "../../src/mailbox/call-objects.js";
import { openRejoinAnswer, openRejoinResponse, sealRejoinOffer } from "../../src/mailbox/rejoin-wire.js";
import type { EmitInput, EventKind } from "../../src/observability/events.js";
import type { AgentVoxServer } from "../../src/server.js";
import type { LinkState } from "../../src/web/bridge-connection.js";
import type { MailboxConnection } from "../../src/web/mailbox-connection.js";
import { MuteControl, muteSyncFailureKind } from "../../src/web/mute-control.js";
import { FAKE_SDP_ANSWER, startBridge } from "../conformance/bridge-fixture.js";
import { postSocketJson, requireSocket } from "../http/helpers.js";
import { FAST_MAILBOX_TIMINGS, openOnPhone, type FakePhone } from "./fake-phone.js";
import { fakeStore, type FakeStore } from "./fake-store.js";

/** The launcher that mints the link, as `vox link` does. */
const LAUNCHER: SurfaceIdentity = { host: "cli", role: "launcher", id: "link-run-1" };

/** The phone's own SDP offer, distinctive so a test can look for it in the log. */
const PHONE_SDP = "v=0 phone-offer-sdp-not-for-logs";

let fake: FakeStore;
let server: AgentVoxServer;
let baseUrl: string;
let dropCall: (reason: string) => void;
let voiceEvent: (event: unknown) => void;
let events: EmitInput<EventKind>[];
let connection: MailboxConnection | null;
let loseSideband: () => void;
let voiceSends: Awaited<ReturnType<typeof startBridge>>["voiceSends"];
let holdClose: Awaited<ReturnType<typeof startBridge>>["holdClose"];

async function startPhoneBridge(phoneRejoinMinutes = 60, store = fakeStore(), statusHeartbeatMs = 60_000,
  extras?: Parameters<typeof startBridge>[1]): Promise<void> {
  fake = store;
  events = [];
  connection = null;
  const started = await startBridge(0, {
    phoneRejoinMinutes,
    // A heartbeat no test waits for: every change must reach the phone on its own write.
    mailbox: { store: fake.store, timings: { ...FAST_MAILBOX_TIMINGS, statusHeartbeatMs } },
    emit: (event) => {
      events.push(event);
    },
    ...extras,
  });
  server = started.server;
  dropCall = started.dropCall;
  voiceEvent = started.voiceEvent;
  loseSideband = started.disconnectSideband;
  voiceSends = started.voiceSends;
  holdClose = started.holdClose;
  baseUrl = `http://127.0.0.1:${String(started.port)}`;
}

beforeEach(async () => { await startPhoneBridge(); });

afterEach(async () => {
  connection?.stop();
  await server.close();
});

/** Mints a link as the launcher, over the bridge's command route. */
async function mint(commandId = "mint-1"): Promise<string> {
  const res = await fetch(`${baseUrl}/api/surface/commands`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ surface: LAUNCHER, command: { type: "command", id: commandId, name: "remoteLink.mint", args: {} } }),
  });
  const body = (await res.json()) as { type: string; result: { link: string } };
  if (body.type !== "ack") throw new Error(`mint refused: ${JSON.stringify(body)}`);
  return body.result.link;
}

/** How many microphone losses the phone reported to the bridge. */
function lossReports(): number {
  return events.filter((e) => e.kind === "call.microphone" && e.msg === "microphone lost").length;
}

/** What the phone's call connection has reported. */
interface Followed {
  readonly states: { state: BridgeState; rev: number }[];
  readonly links: LinkState[];
}

/** Mints a link, opens it on a phone, answers for a call and starts following it. */
async function phoneOnCall(legacyOffer = false): Promise<{ phone: FakePhone; link: string; followed: Followed; conn: MailboxConnection }> {
  const link = await mint();
  const phone = await openOnPhone(fake, link, legacyOffer);
  const takingOver = server.stateStore.state.call.media === "laptop";
  expect(await phone.exchange(PHONE_SDP, "phone-client-1")).toBe(FAKE_SDP_ANSWER);
  if (takingOver) {
    voiceEvent({ type: "session.started", event_id: "phone-media-started", session: { id: "live_2" } });
  }
  const followed: Followed = { states: [], links: [] };
  const conn = phone.connect({
    onState: (state, rev) => followed.states.push({ state, rev }),
    onLink: (l) => followed.links.push(l),
  });
  connection = conn;
  conn.start();
  await vi.waitFor(() => {
    expect(followed.states.at(-1)?.state.call).toMatchObject({ phase: "live", media: "phone", placement: null });
  });
  return { phone, link, followed, conn };
}

describe("a phone's call through the mailbox", () => {
  /** Reads the joined phone's private answer while driving its opt-in directly on the wire. */
  async function stageForRejoin(link?: string, standby = false) {
    const phone = await openOnPhone(fake, link ?? await mint(), false, false);
    const { id, key } = phone.link;
    const replyKey = newKey();
    const offer = { rejoin: true, callDrop: true, ...(standby ? { standby: true } : {}),
      attempt: 1, sdp: PHONE_SDP, clientId: "phone-rejoin", replyKey: toBase64Url(replyKey) };
    fake.objects.set(`calls/${id}/offer`, await seal(key, offerAad(id), JSON.stringify(offer)));
    const read = async () => {
      const bytes = fake.objects.get(`calls/${id}/answer`);
      expect(bytes).toBeDefined();
      if (bytes === undefined) throw new Error("phone answer missing");
      const answer = ANSWER_SCHEMA.parse(JSON.parse(await open(key, answerAad(id), bytes)));
      if ("cancelled" in answer || "refused" in answer.outcome) throw new Error("phone offer refused");
      return openClaimantAnswer(replyKey, id, 1, answer.outcome.accepted);
    };
    const answer = await vi.waitFor(read);
    if (answer.claim === undefined) throw new Error("claim missing");
    const callKey = fromBase64Url(answer.call.key);
    if (answer.call.routes === undefined) throw new Error("call-time rejoin routes missing");
    return { id, key, callKey, claim: answer.claim, routes: answer.call.routes };
  }

  async function joinForRejoin(link?: string, standby = false) {
    const call = await stageForRejoin(link, standby);
    await acknowledge(call.id, call.callKey);
    await vi.waitFor(() => { expect(server.stateStore.state.call).toMatchObject({ phase: "live", media: "phone" }); });
    return call;
  }

  async function acknowledge(id: string, callKey: Uint8Array, attempt?: number): Promise<void> {
    fake.objects.set(`calls/${id}/media`, await sealMediaReady(callKey, id, attempt));
  }

  async function disposition(id: string, callKey: Uint8Array) {
    const body = fake.objects.get(`calls/${id}/rejoin-answer`);
    if (body === undefined) throw new Error("terminal disposition missing");
    return openRejoinResponse(callKey, id, body);
  }

  it.each(["laptop hang-up", "bridge close", "new invitation", "laptop Call"] as const)(
    "records a call-wide disposition for %s", async (ending) => {
      const { id, callKey } = await joinForRejoin();
      const surface = ending === "laptop hang-up" ? LAUNCHER : { host: "page", role: "media", id: "laptop" };
      if (ending === "new invitation" || ending === "laptop Call") {
        dropCall("connection_lost");
        await vi.waitFor(() => { expect(server.stateStore.state.call.phase).toBe("awaiting-rejoin"); });
      }
      if (ending === "new invitation") await mint("replacement");
      else if (ending === "bridge close") await server.close();
      else {
        const start = ending === "laptop Call";
        const response = await fetch(`${baseUrl}/api/surface/commands`, {
          method: "POST", headers: { "content-type": "application/json", origin: baseUrl },
          body: JSON.stringify({ surface, command: { type: "command", id: "laptop-action",
            name: start ? "call.start" : "call.hangUp",
            args: start ? { sdpOffer: "v=0 replacement", bindingGeneration: null } : {} } }),
        });
        expect(await response.json()).toMatchObject({ type: "ack" });
      }
      const outcome = ending === "new invitation" || ending === "laptop Call"
        ? { refused: "revoked", continued: true }
        : ending === "laptop hang-up" ? { refused: "revoked" } : { refused: "ended" };
      await vi.waitFor(async () => { expect(await disposition(id, callKey)).toEqual({ attempt: 0, outcome }); });
    },
  );

  it("projects a dropped phone call as live for a polling client without the rejoin extension", async () => {
    await joinForRejoin();
    dropCall("connection_lost");
    const read = async (headers: Record<string, string>) => {
      const response = await fetch(`${baseUrl}/api/surface/snapshot?host=cli&role=launcher&surfaceId=link-run-1`, { headers });
      return response.json() as Promise<{ state: BridgeState }>;
    };
    expect((await read({})).state.call).toEqual({ phase: "live", media: "phone", placement: null });
    expect((await read({ "x-agentvox-rejoin": "1" })).state.call).toMatchObject({
      phase: "awaiting-rejoin", media: "phone", rejoinUntil: expect.any(Number) as unknown,
    });
  });

  it("reports the phone reconnecting deadline and window in doctor", async () => {
    await joinForRejoin();
    dropCall("connection_lost");
    const { rejoinUntil } = server.stateStore.state.call;
    if (rejoinUntil === undefined) throw new Error("missing rejoin deadline");
    const port = Number(new URL(baseUrl).port);
    const home = dirname(dirname(dirname(requireSocket(server.socketPath))));
    const readiness = socketFetch(port, home);
    const report = await inspectBridge(port, readiness, { home, cwd: home }, {});
    expect(report).toMatchObject({ ok: true, report: expect.stringContaining(
      `Call: phone reconnecting until ${new Date(rejoinUntil).toLocaleTimeString()}`,
    ) as unknown });
    if (!report.ok) throw new Error(report.message);
    expect(report.report).toContain("Phone rejoin: 60 minutes configured");
    const response = await readiness("http://127.0.0.1/api/phone-link-readiness", {
      headers: { "x-agentvox-rejoin": "1" },
    });
    expect(await response.json()).toMatchObject({ rejoin: { configuredMinutes: 60 } });
  });

  it.each(["before", "after"] as const)("ends a phone call when its shell session closes %s the drop", async (order) => {
    const sessionId = "10000000-0000-4000-8000-000000000001";
    expect(await server.startShellSession(sessionId)).toBe(true);
    const { id, callKey, claim } = await joinForRejoin();
    if (order === "after") {
      dropCall("connection_lost");
      expect(server.stateStore.state.call.phase).toBe("awaiting-rejoin");
    }
    const result = await postSocketJson(requireSocket(server.socketPath), "/api/shell/end", { sessionId });
    expect(result.body).toMatchObject({ ok: true });
    if (order === "before") {
      expect(server.stateStore.state.call.phase).toBe("live");
      dropCall("connection_lost");
    }
    expect(server.stateStore.state.call.phase).toBe("idle");
    await vi.waitFor(async () => {
      expect(await disposition(id, callKey)).toEqual({ attempt: 0, outcome: { refused: "ended" } });
    });
    const rejoinSlot = `calls/${id}/rejoin`;
    fake.objects.set(rejoinSlot, await sealRejoinOffer(callKey, id, {
      attempt: 1, sdp: PHONE_SDP, claim, replyKey: toBase64Url(newKey()), reason: "reload",
    }));
    // The terminal answer is call-wide and remains authoritative even after a later upload.
    expect(await disposition(id, callKey)).toEqual({ attempt: 0, outcome: { refused: "ended" } });
    expect(server.stateStore.state.call.phase).toBe("idle");
  });

  it("projects standby and phone rejoin independently over the companion socket", async () => {
    await server.close();
    await startPhoneBridge(60, fakeStore(), 60_000, { standbyEnabled: true });
    await joinForRejoin(undefined, true);
    const read = async (query: string) => {
      const socket = new NodeWebSocket(`${baseUrl.replace("http:", "ws:")}/api/surface${query}`, { origin: baseUrl });
      try {
        return await new Promise<BridgeState["call"]>((resolve, reject) => {
          socket.once("error", reject);
          socket.once("close", () => { reject(new Error("socket closed before its first state")); });
          socket.once("open", () => {
            socket.send(JSON.stringify({ type: "hello", protocol: SURFACE_PROTOCOL, surface: { host: "page", role: "media", id: "laptop" } }));
          });
          socket.on("message", (data: Buffer) => {
            const frame = bridgeEnvelopeSchema.safeParse(JSON.parse(data.toString()));
            if (frame.success && frame.data.type === "state") resolve(frame.data.state.call);
          });
        });
      } finally {
        socket.terminate();
      }
    };
    for (const rejoin of [false, true]) {
      for (const standby of [false, true]) {
        const query = `?callDrop=1&rejoin=${rejoin ? "1" : "0"}&standby=${standby ? "1" : "0"}`;
        const state = await read(query);
        expect(state).toEqual({ phase: "live", media: "phone", placement: null, ...(standby ? {
          standby: { enabled: true, paused: false, waitingNotes: 0, savings: { mode: "measured", milliseconds: 0, usd: 0 } },
        } : {}) });
      }
    }
    dropCall("connection_lost");
    expect(await read("?callDrop=1&standby=1")).toEqual({ phase: "live", media: "phone", placement: null });
    const retained = { phase: "awaiting-rejoin", media: "phone", placement: null, rejoinUntil: expect.any(Number) as unknown };
    expect(await read("?callDrop=1&rejoin=1")).toEqual(retained);
    expect(await read("?callDrop=1&rejoin=1&standby=1")).toEqual(retained);
  });

  it("writes an ending before erasing status when the staged phone fails after handover commit", async () => {
    await server.createVoiceSession({ clientId: "laptop", sdpOffer: "v=0 laptop", userName: null });
    const finishLaptop = holdClose();
    try {
      const { id, callKey } = await stageForRejoin();
      await acknowledge(id, callKey);
      await vi.waitFor(() => { expect(server.stateStore.state.call.phase).toBe("ending"); });
      loseSideband();
      finishLaptop();
      await vi.waitFor(async () => {
        expect(await disposition(id, callKey)).toEqual({ attempt: 0, outcome: { refused: "ended" } });
        expect(fake.objects.get(`calls/${id}/status`)).toHaveLength(0);
      });
      const ending = fake.writes.findIndex(({ key }) => key === `calls/${id}/rejoin-answer`);
      const erased = fake.writes.findIndex(({ key, body }) => key === `calls/${id}/status` && body.length === 0);
      expect(ending).toBeLessThan(erased);
      expect(server.stateStore.state.call.phase).toBe("idle");
    } finally {
      finishLaptop();
    }
  });

  it("writes an ended disposition when the phone call is hung up by voice", async () => {
    const { id, callKey } = await joinForRejoin();
    voiceEvent({ type: "session.input_transcript.delta", event_id: "input", delta: "Hang up please.", start_ms: 0, end_ms: 1 });
    voiceEvent({ type: "session.output_transcript.delta", event_id: "output", delta: `${HANG_UP_PHRASE}. `, start_ms: 2, end_ms: 10 });
    await vi.waitFor(async () => {
      expect(await disposition(id, callKey)).toEqual({ attempt: 0, outcome: { refused: "ended" } });
      expect(server.stateStore.state.call.phase).toBe("idle");
    });
  });

  it("publishes provider expiry as a distinct final disposition for the phone", async () => {
    const { id, callKey } = await joinForRejoin();
    dropCall("expired");
    expect(server.stateStore.state.call.phase).toBe("idle");
    await vi.waitFor(async () => {
      expect(await disposition(id, callKey)).toEqual({ attempt: 0, outcome: { refused: "voice-expired" } });
      const body = fake.objects.get(`calls/${id}/status`);
      if (body === undefined) throw new Error("terminal status missing");
      expect(await openMailboxState(callKey, id, body)).toMatchObject({ rejoinEnded: "voice-expired" });
    });
  });

  it("a newer say during a drop supersedes the waiting standby reply without requesting speech or a cue", async () => {
    await server.close();
    const token = `vrt_${"T".repeat(32)}`;
    await startPhoneBridge(60, fakeStore(), 60_000, { mintReplyToken: () => token, standbyEnabled: true });
    const say = (text: string) => postSocketJson(requireSocket(server.socketPath), "/api/tools/say", { text, replyToken: token });
    await joinForRejoin(undefined, true);
    voiceEvent({ type: "session.started", event_id: "ready", session: { id: "live_1" } });
    voiceEvent({ type: "session.paused", event_id: "pause" });
    expect((await say("First reply.")).body).toMatchObject({ outcome: "sent" });
    expect(server.stateStore.state.call.standby).toMatchObject({ paused: true, waitingNotes: 1 });
    dropCall("connection_lost");
    const sends = voiceSends().length;
    expect(events).toContainEqual(expect.objectContaining({ kind: "request.reply-kept" }));
    expect((await say("Newer reply.")).body).toMatchObject({ outcome: "no-live-call" });
    expect(events).toContainEqual(expect.objectContaining({ kind: "request.reply-released", data: { why: "newer-reply" } }));
    expect(server.stateStore.state.call.phase).toBe("awaiting-rejoin");
    expect(server.stateStore.state.call.standby).toBeUndefined();
    expect(voiceSends()).toHaveLength(sends);
  });

  it.each(["revoked", "expired"] as const)("keeps an in-flight replacement retired when %s before media commit", async (ending) => {
    const { id, callKey, claim } = await joinForRejoin();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      dropCall("connection_lost");
      fake.objects.set(`calls/${id}/rejoin`, await sealRejoinOffer(callKey, id, {
        attempt: 1, sdp: PHONE_SDP, claim, replyKey: toBase64Url(newKey()),
      }));
      await vi.waitFor(async () => {
        expect(await disposition(id, callKey)).toMatchObject({ attempt: 1, outcome: { accepted: expect.any(String) as unknown } });
      });
      if (ending === "expired") await vi.advanceTimersByTimeAsync(60 * 60_000);
      else {
        const res = await postSocketJson(requireSocket(server.socketPath), "/api/surface/commands", {
          surface: LAUNCHER, command: { type: "command", id: "revoke-during-setup", name: "call.hangUp", args: {} },
        });
        expect(res.body).toMatchObject({ type: "ack" });
      }
      await acknowledge(id, callKey, 1);
      await vi.waitFor(async () => {
        expect(await disposition(id, callKey)).toEqual({ attempt: 0, outcome: { refused: ending } });
        expect(server.stateStore.state.call.phase).toBe("idle");
        expect(voiceSends()).toContainEqual(expect.objectContaining({ type: "session.close" }));
      });
      expect(events.filter((event) => event.kind === "voice.started")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves the dropped call across a refused session bind or a failed invitation mint", async () => {
    await server.close();
    let failSigning = false;
    const storage = fakeStore();
    await startPhoneBridge(60, { ...storage, store: {
      ...storage.store,
      presign: (...args) => failSigning ? Promise.reject(new Error("test signing failure")) : storage.store.presign(...args),
    } }, 60_000, {
      socketValidationSupported: () => Promise.resolve(false),
      resolveListedSession: (sessionId) => Promise.resolve({
        sessionId, socketPath: "/synthetic/123.sock", token: null, label: sessionId,
        cwd: "/synthetic", interrupt: { kind: "none" },
      }),
    });
    const send = async (sessionId: string, commandId: string): Promise<unknown> => {
      const response = await postSocketJson(requireSocket(server.socketPath), "/api/surface/commands", {
        surface: { host: "claude-code", role: "control", id: "session-link" },
        command: { type: "command", id: commandId, name: "remoteLink.mintForSession", args: { sessionId } },
      });
      return response.body;
    };
    const first = await send("held-session", "first");
    expect(first).toMatchObject({ type: "ack" });
    const { result: { link } } = first as { result: { link: string } };
    const { id } = await joinForRejoin(link);
    dropCall("connection_lost");
    failSigning = true;
    expect(await send("other-session", "other")).toMatchObject({
      type: "rejected", reason: "not-allowed-now",
      message: "The phone is reconnecting in held-session; hang it up before binding another session.",
    });
    expect(await send("held-session", "same")).toMatchObject({ type: "rejected", reason: "failed" });
    expect(server.stateStore.state.call.phase).toBe("awaiting-rejoin");
    expect(server.boundSession?.sessionId).toBe("held-session");
    expect(fake.objects.has(`calls/${id}/rejoin-answer`)).toBe(false);
  });

  it("keeps a dropped call, erases the request, commits new media and rejects the old proof", async () => {
    await server.close();
    const createSession = vi.fn<NonNullable<NonNullable<Parameters<typeof startBridge>[1]>["createSession"]>>()
      .mockResolvedValueOnce({ session: { id: "live_1" }, transport: { type: "webrtc", sdp: FAKE_SDP_ANSWER } })
      .mockResolvedValueOnce({ session: { id: "live_2" }, transport: { type: "webrtc", sdp: FAKE_SDP_ANSWER } });
    await startPhoneBridge(60, fakeStore(), 60_000, { standbyEnabled: true, createSession });
    const { id, key, callKey, claim } = await joinForRejoin(undefined, true);
    const readPhoneState = async () => {
      const body = fake.objects.get(`calls/${id}/status`);
      if (body === undefined) throw new Error("phone status missing");
      return (await openMailboxState(callKey, id, body)).state.call;
    };
    voiceEvent({ type: "session.paused", event_id: "pause-first" });
    expect(server.stateStore.state.call.standby).toMatchObject({ enabled: true, paused: true });
    await vi.waitFor(async () => { expect((await readPhoneState()).standby).toMatchObject({ paused: true }); });
    dropCall("connection_lost");
    await vi.waitFor(() => {
      expect(server.stateStore.state.call).toMatchObject({ phase: "awaiting-rejoin", media: "phone", rejoinUntil: expect.any(Number) as unknown });
    });
    expect(server.stateStore.state.call.standby).toBeUndefined();
    await vi.waitFor(async () => {
      expect(await readPhoneState()).toMatchObject({ phase: "awaiting-rejoin", rejoinUntil: expect.any(Number) as unknown });
      expect((await readPhoneState()).standby).toBeUndefined();
    });
    expect(createSession).toHaveBeenCalledTimes(1);
    const replyKey = newKey();
    const offer = { attempt: 1, sdp: PHONE_SDP, claim, replyKey: toBase64Url(replyKey), reason: "peer-failed" as const };
    const requestSlot = `calls/${id}/rejoin`;
    const answerSlot = `calls/${id}/rejoin-answer`;
    async function readAnswer(attempt: number) {
      const bytes = fake.objects.get(answerSlot);
      if (bytes === undefined) throw new Error("replacement answer missing");
      const response = await openRejoinResponse(callKey, id, bytes);
      expect(response.attempt).toBe(attempt);
      return response.outcome;
    }
    fake.objects.set(requestSlot, await sealRejoinOffer(key, id, offer));
    await vi.waitFor(() => { expect(fake.objects.get(requestSlot)).toHaveLength(0); }, { timeout: 1800 });
    expect(fake.objects.has(answerSlot)).toBe(false);
    fake.objects.set(requestSlot, await sealRejoinOffer(callKey, id, offer));
    const outcome = await vi.waitFor(() => readAnswer(1), { timeout: 1800 });
    if ("refused" in outcome) throw new Error("replacement refused");
    const next = await openRejoinAnswer(replyKey, id, 1, outcome.accepted);
    expect(next.claim).not.toBe(claim);
    expect(fake.objects.get(requestSlot)).toHaveLength(0);
    await acknowledge(id, callKey, 1);
    await vi.waitFor(() => { expect(server.stateStore.state.call.phase).toBe("live"); });
    expect(createSession).toHaveBeenCalledTimes(2);
    for (const [request] of createSession.mock.calls) {
      expect(request).toMatchObject({ session: { idle_timeout_s: 60, wake_policy: { type: "speech" } } });
    }
    expect(server.stateStore.state.call.standby).toMatchObject({ enabled: true, paused: false, waitingNotes: 0 });
    await vi.waitFor(async () => { expect(await readPhoneState()).toMatchObject({
      phase: "live", standby: { enabled: true, paused: false, waitingNotes: 0 },
    }); });
    voiceEvent({ type: "session.paused", event_id: "pause-second" });
    expect(server.stateStore.state.call.standby).toMatchObject({ paused: true });
    voiceEvent({ type: "session.resumed", event_id: "wake-second" });
    expect(server.stateStore.state.call.standby).toMatchObject({ paused: false });
    fake.objects.set(requestSlot, await sealRejoinOffer(callKey, id, { ...offer, attempt: 2 }));
    await expect(vi.waitFor(() => readAnswer(2), { timeout: 1800 })).resolves.toEqual({ refused: "bad-claim" });
    expect(server.stateStore.state.call.phase).toBe("live");
  });

  it("lets a laptop page end a dropped phone call through the real command route", async () => {
    const { id, callKey } = await joinForRejoin();
    dropCall("connection_lost");
    await vi.waitFor(() => { expect(server.stateStore.state.call.phase).toBe("awaiting-rejoin"); });
    const response = await fetch(`${baseUrl}/api/surface/commands`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        surface: { host: "page", role: "media", id: "laptop" },
        command: { type: "command", id: "end-dropped-call", name: "call.hangUp", args: {} },
      }),
    });
    expect(await response.json()).toMatchObject({ type: "ack" });
    expect(server.stateStore.state.call.phase).toBe("idle");
    expect(events).toContainEqual(expect.objectContaining({ kind: "call.rejoin-revoked" }));
    await vi.waitFor(async () => {
      const body = fake.objects.get(`calls/${id}/rejoin-answer`);
      if (body === undefined) throw new Error("terminal disposition missing");
      expect(await openRejoinResponse(callKey, id, body)).toEqual({ attempt: 0, outcome: { refused: "revoked" } });
    });
  });

  it("records a laptop hang-up after replacement media commits and before it is installed", async () => {
    const { id, callKey, claim } = await joinForRejoin();
    dropCall("connection_lost");
    fake.objects.set(`calls/${id}/rejoin`, await sealRejoinOffer(callKey, id, {
      attempt: 1, sdp: PHONE_SDP, claim, replyKey: toBase64Url(newKey()),
    }));
    await vi.waitFor(async () => {
      expect(await disposition(id, callKey)).toMatchObject({ attempt: 1, outcome: { accepted: expect.any(String) as unknown } });
    });
    // Lose the replacing sideband after the last pre-commit check. Hold its close so
    // the laptop command can arrive before the bridge processes the setup failure.
    const finishClose = holdClose();
    const sideband = vi.spyOn(LiveVoiceSession.prototype, "sidebandOpen", "get")
      .mockReturnValueOnce(true).mockReturnValue(false);
    try {
      await acknowledge(id, callKey, 1);
      await vi.waitFor(() => {
        expect(voiceSends()).toContainEqual(expect.objectContaining({ type: "session.close" }));
      });
      const result = await postSocketJson(requireSocket(server.socketPath), "/api/surface/commands", {
        surface: LAUNCHER, command: { type: "command", id: "end-committed-rejoin", name: "call.hangUp", args: {} },
      });
      expect(result.body).toMatchObject({ type: "ack" });
      finishClose();
      await vi.waitFor(async () => {
        expect(await disposition(id, callKey)).toEqual({ attempt: 0, outcome: { refused: "revoked" } });
        expect(events).toContainEqual(expect.objectContaining({ kind: "call.ended",
          data: { by: "ended-from-laptop", endsRetainedCall: true } }));
        expect(server.stateStore.state.call.phase).toBe("idle");
      });
    } finally {
      sideband.mockRestore();
      finishClose();
    }
  });

  it("tells a live phone its call continued elsewhere when the laptop confirms Call", async () => {
    await server.close();
    await startPhoneBridge(60, fakeStore(), 60_000, {
      socketValidationSupported: () => Promise.resolve(false),
      resolveListedSession: (sessionId) => Promise.resolve({
        sessionId, socketPath: "/synthetic/123.sock", token: null, label: sessionId,
        cwd: "/synthetic", interrupt: { kind: "none" },
      }),
    });
    const { id, callKey } = await joinForRejoin();
    const place = async (commandId: string, replacing?: string) => (await postSocketJson(
      requireSocket(server.socketPath), "/api/surface/commands", {
        surface: { host: "claude-code", role: "control", id: "laptop" },
        command: { type: "command", id: commandId, name: "call.place", args: { sessionId: "laptop-session", replacing } },
      },
    )).body;
    const busy = await place("ask-to-replace");
    expect(busy).toMatchObject({ type: "ack", result: { outcome: "busy", media: "phone", starting: false } });
    const { result: { call } } = busy as { result: { call: string } };
    expect(await place("confirm-replacement", call)).toMatchObject({ type: "ack", result: { outcome: "placing" } });
    await vi.waitFor(async () => {
      expect(await disposition(id, callKey)).toEqual({ attempt: 0, outcome: { refused: "revoked", continued: true } });
    });
  });

  it("closes the provider's remaining media after a lost sideband and retains the phone call", async () => {
    await joinForRejoin();
    loseSideband();
    await vi.waitFor(() => {
      expect(server.stateStore.state.call.phase).toBe("awaiting-rejoin");
      expect(voiceSends()).toContainEqual(expect.objectContaining({ type: "session.close" }));
    });
  });

  it("closes an apparently live session before accepting replacement media", async () => {
    const { callKey, id, claim } = await joinForRejoin();
    const replyKey = newKey();
    fake.objects.set(`calls/${id}/rejoin`, await sealRejoinOffer(callKey, id, {
      attempt: 1, sdp: PHONE_SDP, claim, replyKey: toBase64Url(replyKey), reason: "reload",
    }));
    await vi.waitFor(() => { expect(fake.objects.has(`calls/${id}/rejoin-answer`)).toBe(true); });
    expect(voiceSends(0)).toContainEqual(expect.objectContaining({ type: "session.close" }));
    await acknowledge(id, callKey, 1);
    await vi.waitFor(() => { expect(server.stateStore.state.call.phase).toBe("live"); });
    const starts = events.filter((event) => event.kind === "voice.started");
    expect(starts).toHaveLength(2);
    expect(starts[1]?.ids?.call).toBe(starts[0]?.ids?.call);
  });

  it("publishes refreshed signed routes and uses the last confirmed set to bound rejoin", async () => {
    await server.close();
    let expiry = new Date(Date.now() + 10 * 60_000);
    await startPhoneBridge(60, fakeStore({ credentialExpiry: () => expiry, versioned: true }), 50);
    const { id, callKey, routes } = await joinForRejoin();
    expect(routes.expiresAt).toBeLessThanOrEqual(expiry.getTime());
    const warning = events.find((event) => event.kind === "mailbox.rejoin-window-limited");
    expect(warning?.data).toMatchObject({ effectiveMs: expect.any(Number) as unknown });
    const effectiveMs = (warning?.data as { effectiveMs: number }).effectiveMs;
    expect(effectiveMs).toBeLessThanOrEqual(8 * 60_000);
    expect(new URL(routes.page).searchParams.get("versionId")).toBe("v1");
    // A credential can rotate to an earlier expiry, which still needs a new set of signatures.
    expiry = new Date(expiry.getTime() - 2 * 60_000);
    const refreshed = await vi.waitFor(async () => {
      const status = fake.objects.get(`calls/${id}/status`);
      if (status === undefined) throw new Error("call status missing");
      const { routes: next } = await openMailboxState(callKey, id, status);
      if (next === undefined || next.revision <= routes.revision) throw new Error("fresh route set missing");
      return next;
    });
    expect(refreshed.expiresAt).toBeLessThanOrEqual(expiry.getTime());
    fake.objects.set(`calls/${id}/control`, await sealDesiredState(callKey, id, {
      seq: 1, call: "up", muted: false, microphoneLost: false, routesRevision: refreshed.revision,
    }));
    await vi.waitFor(async () => {
      const status = fake.objects.get(`calls/${id}/status`);
      if (status === undefined) throw new Error("call status missing");
      expect((await openMailboxState(callKey, id, status)).acks[0]?.seq).toBe(1);
    });
    dropCall("connection_lost");
    expect(server.stateStore.state.call).toMatchObject({
      phase: "awaiting-rejoin", rejoinLimited: true, rejoinUntil: refreshed.expiresAt - 2 * 60_000,
    });
  });

  it.each(["confirmed", "unconfirmed"] as const)("reports a late drop with a %s route renewal", async (delivery) => {
    await server.close();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.UTC(2026, 11, 9));
      await startPhoneBridge(60, fakeStore(), 50);
      const { id, callKey, routes } = await joinForRejoin();
      const dropAt = routes.expiresAt - 30 * 60_000;
      vi.setSystemTime(dropAt);
      const refreshed = await vi.waitFor(async () => {
        const body = fake.objects.get(`calls/${id}/status`);
        if (body === undefined) throw new Error("call status missing");
        const status = await openMailboxState(callKey, id, body);
        if (status.routes === undefined || status.routes.revision <= routes.revision) throw new Error("fresh route set missing");
        return status.routes;
      }, { timeout: 1500 });
      if (delivery === "confirmed") {
        fake.objects.set(`calls/${id}/control`, await sealDesiredState(callKey, id, {
          seq: 1, call: "up", muted: false, microphoneLost: false, routesRevision: refreshed.revision,
        }));
        await vi.waitFor(async () => {
          const body = fake.objects.get(`calls/${id}/status`);
          if (body === undefined) throw new Error("call status missing");
          expect((await openMailboxState(callKey, id, body)).acks[0]?.seq).toBe(1);
        });
      }
      vi.setSystemTime(dropAt);
      dropCall("connection_lost");
      expect(server.stateStore.state.call).toMatchObject({ phase: "awaiting-rejoin",
        rejoinUntil: delivery === "confirmed" ? dropAt + 60 * 60_000 : routes.expiresAt - 2 * 60_000 });
      expect(server.stateStore.state.call.rejoinLimited).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("expires a dropped standby call on the rejoin deadline alone and refuses late proof", async () => {
    await server.close();
    await startPhoneBridge(60, fakeStore(), 60_000, { standbyEnabled: true });
    const { id, callKey, claim } = await joinForRejoin(undefined, true);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    try {
      voiceEvent({ type: "session.paused", event_id: "pause-before-drop" });
      dropCall("connection_lost");
      voiceEvent({ type: "session.resumed", event_id: "late-wake" });
      await vi.advanceTimersByTimeAsync(60 * 60_000 - 1);
      expect(server.stateStore.state.call.phase).toBe("awaiting-rejoin");
      expect(server.stateStore.state.call.standby).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(server.stateStore.state.call.phase).toBe("idle");
      expect(events).toContainEqual(expect.objectContaining({ kind: "call.ended", data: { by: "phone-rejoin-expired", endsRetainedCall: true } }));
      fake.objects.set(`calls/${id}/rejoin`, await sealRejoinOffer(callKey, id, {
        attempt: 1, sdp: PHONE_SDP, claim, replyKey: toBase64Url(newKey()),
      }));
      await vi.waitFor(async () => {
        expect(await disposition(id, callKey)).toEqual({ attempt: 0, outcome: { refused: "expired" } });
      });
      expect(events.filter((event) => event.kind === "voice.started")).toHaveLength(1);
      expect(events.filter((event) => event.kind === "call.standby-savings").map((event) => event.data))
        .toEqual([{ mode: "measured", milliseconds: 0, usd: 0 }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends immediately on drop when the configured window is zero", async () => {
    await server.close();
    await startPhoneBridge(0);
    await joinForRejoin();
    dropCall("connection_lost");
    await vi.waitFor(() => {
      expect(server.stateStore.state.call).toMatchObject({ phase: "idle", dropped: "connection-lost" });
    });
  });
  it("sends the phone a persistent drop reason in its final mailbox state", async () => {
    const { followed } = await phoneOnCall();
    dropCall("connection_lost");
    await vi.waitFor(() => { expect(followed.states.at(-1)?.state.call).toMatchObject({ phase: "idle", dropped: "connection-lost" }); });
    expect(server.stateStore.state.call.dropped).toBe("connection-lost");
  });

  it("shares standby savings with a phone that can display them", async () => {
    const { followed } = await phoneOnCall();
    expect(followed.states.at(-1)?.state.call.standby).toEqual({
      enabled: false, paused: false, waitingNotes: 0, savings: { mode: "estimated", milliseconds: 0, usd: 0 },
    });
  });

  it("bug: a phone pressing mute after its call ended on the laptop ends the sync, with no retry and the cue off", async () => {
    const { conn, followed } = await phoneOnCall();
    dropCall("connection_lost");
    await vi.waitFor(() => { expect(followed.states.at(-1)?.state.call.phase).toBe("idle"); });
    const timers: number[] = [];
    const sent: boolean[] = [];
    const control = new MuteControl({
      applyToMic: () => undefined,
      setTimer: (_fn, ms) => {
        timers.push(ms);
        return () => undefined;
      },
      sendCommand: async (muted) => {
        sent.push(muted);
        const outcome = await conn.send("call.setMuted", { muted });
        return outcome.ok ? { ok: true, rev: outcome.rev } : { ok: false, kind: muteSyncFailureKind(outcome.reason) };
      },
    });
    const last = followed.states.at(-1);
    if (last === undefined) throw new Error("no state followed");
    control.onConfirmedState(last.state.muted, last.rev);
    control.press();
    await vi.waitFor(() => { expect(control.view().syncing).toBe(false); });
    expect(sent).toEqual([true]);
    expect(timers).toEqual([]);
    expect(control.view().muted).toBe(false);
    // The bridge never saw it: the mute stays as the ended call left it.
    expect(server.stateStore.state.muted).toBe(false);
  });

  it("keeps the strict older phone state shape after a drop", async () => {
    const { followed } = await phoneOnCall(true);
    dropCall("expired");
    await vi.waitFor(() => { expect(followed.states.at(-1)?.state.call.phase).toBe("idle"); });
    expect(followed.states.at(-1)?.state.call).toEqual({ phase: "idle", media: null, placement: null });
    expect(server.stateStore.state.call.dropped).toBe("expired");
  });

  it("a move from the laptop to the phone produces no drop warning", async () => {
    const res = await fetch(`${baseUrl}/api/surface/commands`, {
      method: "POST", headers: { "content-type": "application/json", origin: baseUrl },
      body: JSON.stringify({ surface: { host: "page", role: "media", id: "laptop" }, command: { type: "command", id: "start-laptop", name: "call.start", args: { bindingGeneration: null, sdpOffer: "v=0 offer" } } }),
    });
    expect((await res.json())).toMatchObject({ type: "ack" });
    const seenDrops: unknown[] = [];
    const unsubscribe = server.stateStore.subscribe(({ state }) => { if (state.call.dropped !== undefined) seenDrops.push(state.call.dropped); });
    try {
      await phoneOnCall();
      expect(events.some((event) => event.kind === "call.moved-to-phone")).toBe(true);
      expect(seenDrops).toEqual([]);
    } finally { unsubscribe(); }
  });

  // The question that would hang up another session's call says so when it is on the phone.
  it("answers Call from a session with busy, naming the call as the phone's", async () => {
    await phoneOnCall();
    const band: SurfaceIdentity = { host: "claude-code", role: "control", id: "band-1" };
    const res = await postSocketJson(requireSocket(server.socketPath), "/api/surface/commands", {
      surface: band, command: { type: "command", id: "place-1", name: "call.place", args: { sessionId: "s-other" } },
    });
    expect(res.body).toMatchObject({ type: "ack", result: { outcome: "busy", starting: false, media: "phone" } });
    expect(server.stateStore.state.call.phase).toBe("live");
  });

  it("follows the bridge's state as remote-media sees it: live on the phone, and no remoteLink key", async () => {
    const { followed } = await phoneOnCall();
    const last = followed.states.at(-1);
    expect(last?.state.muted).toBe(false);
    expect(last?.rev).toBe(server.stateStore.rev);
    expect(Object.hasOwn(last?.state ?? {}, "remoteLink")).toBe(false);
    expect(followed.links).toContain("open");
  });

  it("records a mute pressed on the phone in the bridge's state, and applies it at the acked revision", async () => {
    const { conn, phone } = await phoneOnCall();
    const outcome = await conn.send("call.setMuted", { muted: true });
    expect(outcome).toEqual({ ok: true, rev: expect.any(Number) as unknown, result: undefined });
    expect(server.stateStore.state.muted).toBe(true);
    if (!outcome.ok) throw new Error("unreachable");
    expect(outcome.rev).toBeLessThanOrEqual(server.stateStore.rev);
    // Sent as the phone's own surface, never read from the bucket as a command.
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "surface.command",
        msg: "remote-media phone sent call.setMuted",
        ids: expect.objectContaining({ surface: phone.link.id, command: "phone-1-mute" }) as unknown,
      }),
    );
  });

  it("brings a mute set from the band to the phone in the bridge's state", async () => {
    const { followed } = await phoneOnCall();
    server.setMuted(true);
    await vi.waitFor(() => {
      expect(followed.states.at(-1)?.state.muted).toBe(true);
    });
  });

  it("ends the call when the phone hangs up, and records the phone as the one who did", async () => {
    const { conn, followed } = await phoneOnCall();
    const outcome = await conn.send("call.hangUp", {});
    expect(outcome.ok).toBe(true);
    expect(server.stateStore.state.call.phase).toBe("idle");
    expect(events).toContainEqual(expect.objectContaining({ kind: "call.ended", data: { by: "phone" } }));
    // The bridge's last object shows the ended call.
    await vi.waitFor(() => {
      expect(followed.states.at(-1)?.state.call.phase).toBe("idle");
    });
  });

  it("applies a mute and a hang-up stated before the bridge's next poll, mute first", async () => {
    const { conn } = await phoneOnCall();
    const muted = conn.send("call.setMuted", { muted: true });
    const hungUp = conn.send("call.hangUp", {});
    expect((await muted).ok).toBe(true);
    expect((await hungUp).ok).toBe(true);
    const applied = events.filter((e) => e.kind === "surface.command").map((e) => (e.data as { name: string }).name);
    expect(applied.slice(-2)).toEqual(["call.setMuted", "call.hangUp"]);
    expect(server.stateStore.state.call.phase).toBe("idle");
  });

  it("records a microphone the phone lost, once, through its desired state", async () => {
    const { conn, phone } = await phoneOnCall();
    expect((await conn.send("call.reportMicrophone", { lost: true })).ok).toBe(true);
    expect(lossReports()).toBe(1);
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "surface.command",
        msg: "remote-media phone sent call.reportMicrophone",
        ids: expect.objectContaining({ surface: phone.link.id }) as unknown,
      }),
    );
  });

  // Only the live mailbox's own surface is the phone: a local process can claim the role.
  it("ignores a loopback client that claims remote-media under another surface id", async () => {
    await phoneOnCall();
    const impostor: SurfaceIdentity = { host: "phone", role: "remote-media", id: "not-the-mailbox" };
    const res = await fetch(`${baseUrl}/api/surface/commands`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ surface: impostor, command: { type: "command", id: "mic-1", name: "call.reportMicrophone", args: { lost: true } } }),
    });
    expect(await res.json()).toMatchObject({ type: "rejected", reason: "not-allowed-now" });
    expect(lossReports()).toBe(0);
  });

  // A phone left over from an earlier link is still a `remote-media` surface, but it is not the
  // one the live mailbox dispatches as, so it holds nothing of the call the current phone holds.
  describe("a remote-media surface that is not the phone holding the call", () => {
    const leftOver: SurfaceIdentity = { host: "phone", role: "remote-media", id: "earlier-link-phone" };

    /** Posts one command as the left-over phone over the bridge's command route. */
    async function sendAsLeftOver(name: "call.hangUp" | "call.setMuted", args: object): Promise<unknown> {
      const res = await fetch(`${baseUrl}/api/surface/commands`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ surface: leftOver, command: { type: "command", id: `left-over-${name}`, name, args } }),
      });
      return res.json();
    }

    it("cannot hang the call up: it is refused and the call stays live", async () => {
      await phoneOnCall();
      expect(await sendAsLeftOver("call.hangUp", {})).toMatchObject({ type: "rejected", reason: "not-allowed-now" });
      expect(server.stateStore.state.call.phase).toBe("live");
      expect(events.some((e) => e.kind === "call.ended")).toBe(false);
    });

    it("cannot mute the call: it is refused and the call stays unmuted", async () => {
      await phoneOnCall();
      expect(await sendAsLeftOver("call.setMuted", { muted: true })).toMatchObject({ type: "rejected", reason: "not-allowed-now" });
      expect(server.stateStore.state.muted).toBe(false);
    });

    it("refuses with a message that is true for every command it guards", async () => {
      await phoneOnCall();
      for (const [name, args] of [["call.hangUp", {}], ["call.setMuted", { muted: true }]] as const) {
        expect(await sendAsLeftOver(name, args)).toMatchObject({ type: "rejected", message: "Only the device holding the call can do this." });
      }
    });

    // A call taken from the laptop is the phone's from then on: it can mute and end it.
    it("leaves the phone that took the call from the laptop able to mute and hang up", async () => {
      const res = await fetch(`${baseUrl}/api/surface/commands`, {
        method: "POST", headers: { "content-type": "application/json", origin: baseUrl },
        body: JSON.stringify({ surface: { host: "page", role: "media", id: "laptop" }, command: { type: "command", id: "start-laptop", name: "call.start", args: { bindingGeneration: null, sdpOffer: "v=0 offer" } } }),
      });
      expect(await res.json()).toMatchObject({ type: "ack" });
      const { conn } = await phoneOnCall();
      expect((await conn.send("call.setMuted", { muted: true })).ok).toBe(true);
      expect(server.stateStore.state.muted).toBe(true);
      expect((await conn.send("call.hangUp", {})).ok).toBe(true);
      expect(server.stateStore.state.call.phase).toBe("idle");
    });

    it("leaves the holding phone able to mute and then hang up", async () => {
      const { conn } = await phoneOnCall();
      expect((await conn.send("call.setMuted", { muted: true })).ok).toBe(true);
      expect(server.stateStore.state.muted).toBe(true);
      expect((await conn.send("call.hangUp", {})).ok).toBe(true);
      expect(server.stateStore.state.call.phase).toBe("idle");
    });
  });

  it("never puts the SDP, the link key, the reply key or the link in an event", async () => {
    const { phone, link, conn } = await phoneOnCall();
    await conn.send("call.setMuted", { muted: true });
    await conn.send("call.hangUp", {});
    // The offer as the phone uploaded it: the bridge erases the slot once it has read it.
    const offerKey = `calls/${phone.link.id}/offer`;
    const offerBody = fake.writes.find((w) => w.key === offerKey)?.body;
    if (offerBody === undefined) throw new Error("no offer");
    expect(fake.objects.get(offerKey)?.byteLength).toBe(0);
    const offer = OFFER_SCHEMA.parse(JSON.parse(await open(phone.link.key, offerAad(phone.link.id), offerBody)));
    const logged = JSON.stringify(events);
    for (const secret of [PHONE_SDP, FAKE_SDP_ANSWER, toBase64Url(phone.link.key), offer.replyKey, link]) {
      expect(logged).not.toContain(secret);
    }
    expect(fromBase64Url(offer.replyKey)).toHaveLength(32);
  });
});

/** The real command route, service, ciphertext store and phone exchange share one revocation. */
describe("mint / cancel / open", () => {
  it("gives a newly opening phone an explicit cancelled outcome and deduplicates the command", async () => {
    const link = await mint();
    const id = server.stateStore.state.remoteLink?.id;
    expect(id).toBeTypeOf("string");
    const command = { surface: { host: "claude-code", role: "control", id: "band" },
      command: { type: "command", id: "cancel-a", name: "remoteLink.cancel", args: { id } } };
    const cancel = async (): Promise<unknown> => {
      const response = await fetch(`${baseUrl}/api/surface/commands`, { method: "POST", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify(command) });
      return response.json();
    };
    const answer = await cancel();
    expect(answer).toMatchObject({ type: "ack", commandId: "cancel-a", rev: server.stateStore.rev });
    expect(server.stateStore.state.remoteLink).toBeNull();
    expect(await cancel()).toEqual(answer);
    const phone = await openOnPhone(fake, link);
    await expect(phone.exchange(PHONE_SDP, "phone")).rejects.toThrow(/cancelled.*fresh link/i);
    expect(server.stateStore.state.call.phase).toBe("idle");
    expect(JSON.stringify(events)).not.toContain(new URL(link).hash.slice(1));
  });
});

it("fails the real cancellation command honestly when storage rejects its notice, with authority still retired", async () => {
  const link = await mint();
  const id = server.stateStore.state.remoteLink?.id;
  const put = vi.spyOn(fake.store, "putObject").mockRejectedValueOnce(new Error("bucket unavailable"));
  const res = await fetch(`${baseUrl}/api/surface/commands`, { method: "POST", headers: { "content-type": "application/json", origin: baseUrl },
    body: JSON.stringify({ surface: { host: "claude-code", role: "control", id: "band" }, command: { type: "command", id: "cancel-outage", name: "remoteLink.cancel", args: { id } } }) });
  const answer: unknown = await res.json();
  expect(answer).toMatchObject({ type: "rejected", reason: "failed" });
  expect(answer).toHaveProperty("message", expect.stringMatching(/disabled locally.*phone could not be told/i));
  expect(server.stateStore.state.remoteLink).toBeNull();
  const phone = await openOnPhone(fake, link);
  // A late upload still works at the storage layer but cannot create a call on the laptop.
  const exchange = phone.exchange(PHONE_SDP, "late-phone");
  const expired = expect(exchange).rejects.toThrow(/did not answer/i);
  await phone.elapseAnswerWait();
  await expired;
  expect(server.stateStore.state.call.phase).toBe("idle");
  expect(put.mock.calls.filter(([key]) => key.endsWith("/answer"))).toHaveLength(1);
  put.mockRestore();
});


/** A laptop page watching the bridge's surface socket; resolves with the first `call.ended` it is sent. */
async function watchForCallEnded(id = "laptop-watcher"): Promise<() => Promise<unknown>> {
  const ws = new WebSocket(`${baseUrl.replace("http", "ws")}/api/surface`);
  const ended = new Promise<unknown>((resolve) => {
    ws.addEventListener("message", (message) => {
      const frame = JSON.parse(String(message.data)) as { type: string; event?: { kind: string } };
      if (frame.type === "event" && frame.event?.kind === "call.ended") resolve(frame.event);
    });
  });
  const greeted = new Promise<void>((resolve) => {
    ws.addEventListener("message", () => {
      resolve();
    }, { once: true });
  });
  await new Promise<void>((resolve) => {
    ws.addEventListener("open", () => {
      resolve();
    });
  });
  ws.send(JSON.stringify({ type: "hello", protocol: 1, surface: { host: "page", role: "media", id } }));
  await greeted;
  afterWatch.push(() => {
    ws.close();
  });
  return () => ended;
}
const afterWatch: (() => void)[] = [];
afterEach(() => {
  for (const close of afterWatch.splice(0)) close();
});

it("regression: a hang-up from the phone tells laptop pages it was the phone, not the terminal", async () => {
  const ended = await watchForCallEnded();
  const { conn } = await phoneOnCall();
  expect((await conn.send("call.hangUp", {})).ok).toBe(true);
  expect(await ended()).toEqual({ kind: "call.ended", by: "phone" });
  expect(events.filter((e) => e.kind === "call.ended").map((e) => e.data)).toEqual([{ by: "phone" }]);
});

it("a laptop call taken over by a phone is told to the laptop page as moved to the phone, with no hang-up logged", async () => {
  const ended = await watchForCallEnded("laptop");
  const res = await fetch(`${baseUrl}/api/surface/commands`, {
    method: "POST", headers: { "content-type": "application/json", origin: baseUrl },
    body: JSON.stringify({ surface: { host: "page", role: "media", id: "laptop" }, command: { type: "command", id: "start-laptop", name: "call.start", args: { bindingGeneration: null, sdpOffer: "v=0 offer" } } }),
  });
  expect(await res.json()).toMatchObject({ type: "ack" });
  await phoneOnCall();
  expect(await ended()).toEqual({ kind: "call.ended", by: "moved-to-phone" });
  expect(events.some((e) => e.kind === "call.moved-to-phone")).toBe(true);
  expect(events.filter((e) => e.kind === "call.ended")).toEqual([]);
});

it("reports an undeliverable phone answer as a setup failure without announcing a call ending", async () => {
  const link = await mint();
  const phone = await openOnPhone(fake, link);
  const realPut = fake.store.putObject.bind(fake.store);
  const put = vi.spyOn(fake.store, "putObject").mockImplementation((key, body, contentType) =>
    key.endsWith("/answer") ? Promise.reject(new Error("bucket unavailable")) : realPut(key, body, contentType),
  );
  const broadcast = vi.spyOn(SurfaceSocket.prototype, "broadcastEvent");
  const exchange = phone.exchange(PHONE_SDP, "phone-client-1").catch(() => undefined);
  await vi.waitFor(() => {
    expect(events).toContainEqual(expect.objectContaining({ kind: "mailbox.answer-failed" }));
  });
  await phone.elapseAnswerWait();
  await exchange;
  expect(server.stateStore.state.call.phase).toBe("idle");
  expect(events.filter((e) => e.kind === "call.ended")).toEqual([]);
  expect(broadcast).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "call.ended" }));
  broadcast.mockRestore();
  put.mockRestore();
});

it("refuses a consumed-link cancellation through real dispatch without touching the accepted phone call", async () => {
  const { phone, followed } = await phoneOnCall();
  const key = `calls/${phone.link.id}/answer`;
  const accepted = fake.objects.get(key);
  const res = await fetch(`${baseUrl}/api/surface/commands`, { method: "POST", headers: { "content-type": "application/json", origin: baseUrl },
    body: JSON.stringify({ surface: { host: "claude-code", role: "control", id: "band" }, command: { type: "command", id: "cancel-consumed", name: "remoteLink.cancel", args: { id: phone.link.id } } }) });
  expect(await res.json()).toMatchObject({ type: "rejected", reason: "not-allowed-now" });
  expect(server.stateStore.state.call).toMatchObject({ phase: "live", media: "phone" });
  expect(followed.states.at(-1)?.state.call.phase).toBe("live");
  expect(fake.objects.get(key)).toEqual(accepted);
});

it("a replayed cancellation for A cannot retire a later real minted B", async () => {
  await mint();
  const id = server.stateStore.state.remoteLink?.id;
  const command = { surface: { host: "claude-code", role: "control", id: "band" }, command: { type: "command", id: "cancel-a", name: "remoteLink.cancel", args: { id } } };
  const cancel = async (): Promise<unknown> => {
    const response = await fetch(`${baseUrl}/api/surface/commands`, { method: "POST", headers: { "content-type": "application/json", origin: baseUrl }, body: JSON.stringify(command) });
    return response.json();
  };
  const ack = await cancel();
  expect(ack).toMatchObject({ type: "ack" });
  const b = await mint("mint-b");
  const pendingB = server.stateStore.state.remoteLink;
  expect(pendingB?.id).not.toBe(id);
  expect(await cancel()).toEqual(ack);
  expect(server.stateStore.state.remoteLink).toEqual(pendingB);
  const phone = await openOnPhone(fake, b);
  expect(await phone.exchange(PHONE_SDP, "phone-b")).toBe(FAKE_SDP_ANSWER);
});
