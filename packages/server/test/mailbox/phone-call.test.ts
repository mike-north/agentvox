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
 */
import type { BridgeState, SurfaceIdentity } from "@agtvox/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MICROPHONE_NOTE_PHRASES } from "../../src/core/microphone-notes.js";
import { fromBase64Url, open, toBase64Url } from "../../src/mailbox/crypto.js";
import { OFFER_SCHEMA, offerAad } from "../../src/mailbox/link.js";
import type { EmitInput, EventKind } from "../../src/observability/events.js";
import type { AgentVoxServer } from "../../src/server.js";
import type { LinkState } from "../../src/web/bridge-connection.js";
import type { MailboxConnection } from "../../src/web/mailbox-connection.js";
import { MuteControl, muteSyncFailureKind } from "../../src/web/mute-control.js";
import { FAKE_SDP_ANSWER, startBridge } from "../conformance/bridge-fixture.js";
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

beforeEach(async () => {
  fake = fakeStore();
  events = [];
  connection = null;
  const started = await startBridge(0, {
    // A heartbeat no test waits for: every change must reach the phone on its own write.
    mailbox: { store: fake.store, timings: { ...FAST_MAILBOX_TIMINGS, statusHeartbeatMs: 60_000 } },
    emit: (event) => {
      events.push(event);
    },
  });
  server = started.server;
  dropCall = started.dropCall;
  voiceEvent = started.voiceEvent;
  baseUrl = `http://127.0.0.1:${String(started.port)}`;
});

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

/** How many lost-microphone notes the bridge handed the voice model, per its event log. */
function lossNotesSent(): number {
  return events.filter((e) => e.kind === "voice.command.sent" && e.msg.includes(MICROPHONE_NOTE_PHRASES.lost)).length;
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
  expect(await phone.exchange(PHONE_SDP, "phone-client-1")).toBe(FAKE_SDP_ANSWER);
  const followed: Followed = { states: [], links: [] };
  const conn = phone.connect({
    onState: (state, rev) => followed.states.push({ state, rev }),
    onLink: (l) => followed.links.push(l),
  });
  connection = conn;
  conn.start();
  await vi.waitFor(() => {
    // A current phone asks for the call's inference state; an older one's strict shape lacks it.
    expect(followed.states.at(-1)?.state.call).toEqual({ phase: "live", media: "phone", placement: null, ...(legacyOffer ? {} : { inference: "active" }) });
  });
  return { phone, link, followed, conn };
}

describe("a phone's call through the mailbox", () => {
  it("tells the phone carrying the call when GPT-Live puts it in standby and wakes it", async () => {
    const { followed } = await phoneOnCall();
    voiceEvent({ type: "session.paused", event_id: "p1" });
    await vi.waitFor(() => { expect(followed.states.at(-1)?.state.call.inference).toBe("standby"); });
    voiceEvent({ type: "session.resumed", event_id: "r1" });
    await vi.waitFor(() => { expect(followed.states.at(-1)?.state.call.inference).toBe("active"); });
    // A move to a phone is the laptop's to show; the phone is never sent it.
    expect(followed.states.some(({ state }) => Object.hasOwn(state.call, "phoneHandover"))).toBe(false);
  });

  it("keeps standby from a strict older phone, which would reject the field", async () => {
    const { followed } = await phoneOnCall(true);
    voiceEvent({ type: "session.paused", event_id: "p1" });
    await vi.waitFor(() => { expect(server.stateStore.state.call.inference).toBe("standby"); });
    const rev = server.stateStore.rev;
    await vi.waitFor(() => { expect(followed.states.at(-1)?.rev).toBe(rev); });
    expect(followed.states.at(-1)?.state.call).toEqual({ phase: "live", media: "phone", placement: null });
  });

  it("sends the phone a persistent drop reason in its final mailbox state", async () => {
    const { followed } = await phoneOnCall();
    dropCall("connection_lost");
    await vi.waitFor(() => { expect(followed.states.at(-1)?.state.call).toMatchObject({ phase: "idle", dropped: "connection-lost" }); });
    expect(server.stateStore.state.call.dropped).toBe("connection-lost");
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
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ surface: { host: "page", role: "media", id: "laptop" }, command: { type: "command", id: "start-laptop", name: "call.start", args: { sdpOffer: "v=0 offer" } } }),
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
    const res = await fetch(`${baseUrl}/api/surface/commands`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ surface: band, command: { type: "command", id: "place-1", name: "call.place", args: { sessionId: "s-other" } } }),
    });
    const body = (await res.json()) as { type: string; result: unknown };
    expect(body).toMatchObject({ type: "ack", result: { outcome: "busy", starting: false, media: "phone" } });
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

  it("speaks a microphone the phone lost, once, through its desired state", async () => {
    const { conn, phone } = await phoneOnCall();
    expect((await conn.send("call.reportMicrophone", { lost: true })).ok).toBe(true);
    expect(lossNotesSent()).toBe(1);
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
    expect(lossNotesSent()).toBe(0);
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
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ surface: { host: "page", role: "media", id: "laptop" }, command: { type: "command", id: "start-laptop", name: "call.start", args: { sdpOffer: "v=0 offer" } } }),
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
      const response = await fetch(`${baseUrl}/api/surface/commands`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(command) });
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
  const res = await fetch(`${baseUrl}/api/surface/commands`, { method: "POST", headers: { "content-type": "application/json" },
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
async function watchForCallEnded(): Promise<() => Promise<unknown>> {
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
  ws.send(JSON.stringify({ type: "hello", protocol: 1, surface: { host: "page", role: "media", id: "laptop-watcher" } }));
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
  const ended = await watchForCallEnded();
  const res = await fetch(`${baseUrl}/api/surface/commands`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ surface: { host: "page", role: "media", id: "laptop" }, command: { type: "command", id: "start-laptop", name: "call.start", args: { sdpOffer: "v=0 offer" } } }),
  });
  expect(await res.json()).toMatchObject({ type: "ack" });
  await phoneOnCall();
  expect(await ended()).toEqual({ kind: "call.ended", by: "moved-to-phone" });
  expect(events.some((e) => e.kind === "call.moved-to-phone")).toBe(true);
  expect(events.filter((e) => e.kind === "call.ended")).toEqual([]);
});

it("regression: ending a phone call whose answer could not be stored is the bridge's doing, not the terminal's", async () => {
  const ended = await watchForCallEnded();
  const link = await mint();
  const phone = await openOnPhone(fake, link);
  const realPut = fake.store.putObject.bind(fake.store);
  const put = vi.spyOn(fake.store, "putObject").mockImplementation((key, body, contentType) =>
    key.endsWith("/answer") ? Promise.reject(new Error("bucket unavailable")) : realPut(key, body, contentType),
  );
  const exchange = phone.exchange(PHONE_SDP, "phone-client-1").catch(() => undefined);
  const ending = await ended();
  await phone.elapseAnswerWait();
  await exchange;
  expect(ending).toEqual({ kind: "call.ended", by: "phone-link-failed" });
  expect(events.filter((e) => e.kind === "call.ended").map((e) => e.data)).toEqual([{ by: "phone-link-failed" }]);
  put.mockRestore();
});

it("refuses a consumed-link cancellation through real dispatch without touching the accepted phone call", async () => {
  const { phone, followed } = await phoneOnCall();
  const key = `calls/${phone.link.id}/answer`;
  const accepted = fake.objects.get(key);
  const res = await fetch(`${baseUrl}/api/surface/commands`, { method: "POST", headers: { "content-type": "application/json" },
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
    const response = await fetch(`${baseUrl}/api/surface/commands`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(command) });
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
