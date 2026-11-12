/**
 * The shared conformance suite every surface transport must pass (the WebSocket, polling and the
 * phone's mailbox). Each transport supplies a {@link TransportHarness}; the suite drives it through
 * the cycle every surface follows and checks what the surface sees. The call's owner speaks the
 * transport under test; the other surfaces of a case may reach the bridge over another one (the
 * mailbox carries only the phone).
 *
 * The cases are the design's list: the mute round trip (instant local effect, a background sync
 * that never reverts the mic, then ack and recorded state), a mute from another surface reaching
 * the mic holder, a rejected command, a disallowed command, a repeated command id, a reconnect
 * that resyncs, and a bridge restart (a new `run`). A failing case is a bug in the transport, not
 * in the case.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Transports", "The cycle every surface follows")
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Task 13)
 */
import type { BridgeEnvelope, SurfaceEnvelope, SurfaceIdentity } from "@agtvox/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MuteControl, muteSyncFailureKind, type MuteSyncResult } from "../../src/web/mute-control.js";

/** One surface's end of a transport, as the suite sees it. */
export interface SurfaceClient {
  /** Sends an envelope from this surface. */
  send(envelope: SurfaceEnvelope): void;
  /**
   * Takes the oldest received envelope of `type` that `match` accepts, waiting up to `timeoutMs`
   * (rejecting after it). Each envelope is taken once, so successive calls see successive ones.
   */
  next<T extends BridgeEnvelope["type"]>(
    type: T,
    match?: (envelope: Extract<BridgeEnvelope, { type: T }>) => boolean,
    timeoutMs?: number,
  ): Promise<Extract<BridgeEnvelope, { type: T }>>;
  close(): Promise<void>;
}

/** A bridge reachable over one transport. */
export interface TransportHarness {
  /** Connects as `surface` and completes the transport's handshake; the first `state` follows. */
  connect(surface: SurfaceIdentity): Promise<SurfaceClient>;
  /** Starts a call owned by the suite's call owner, through the bridge, and waits until it is live. */
  startCall(): Promise<void>;
  /** Stops the bridge and starts a new one (a new `run`) where surfaces can reach it again. */
  restartBridge(): Promise<void>;
  close(): Promise<void>;
}

/** The media surface that owns the call {@link TransportHarness.startCall} starts, by default. */
export const CALL_OWNER: SurfaceIdentity = { host: "page", role: "media", id: "owner" };

/** How a transport differs from the default the cases assume. */
export interface TransportTraits {
  /** The surface that holds the call's mic over this transport; {@link CALL_OWNER} by default. */
  readonly callOwner?: SurfaceIdentity;
  /**
   * Whether the call owner's commands travel with their ids (true by default). The mailbox
   * carries the phone's desired state, not commands, so a command id sent again cannot be said at
   * all; its counterpart, a stale object read late, is one of the mailbox's own cases.
   */
  readonly ownerCommandIds?: boolean;
  /**
   * Whether a phone that does not hold the call can send over this transport and be answered
   * (true by default). The mailbox reads desired state only from the live phone, so a leftover
   * phone's write there is answered only once the object shows the call over; that refusal is
   * covered by the mailbox connection's own tests.
   */
  readonly leftoverPhoneAnswered?: boolean;
}

const OTHER_PAGE: SurfaceIdentity = { host: "page", role: "media", id: "other-page" };
const LEFTOVER_PHONE: SurfaceIdentity = { host: "page", role: "remote-media", id: "leftover-phone" };
const BAND: SurfaceIdentity = { host: "claude-code", role: "control", id: "band-1" };

/** How long "a second state never arrives" waits. */
const QUIET_MS = 200;

/** A `MuteControl` on `client`, recording what it did to the mic and when frames left. */
function muteControlOn(client: SurfaceClient): {
  control: MuteControl;
  mic: boolean[];
  order: string[];
  acks: number[];
  /** Retry timers the control armed. */
  timers: number[];
} {
  const mic: boolean[] = [];
  const order: string[] = [];
  const acks: number[] = [];
  const timers: number[] = [];
  let nextId = 0;
  const control = new MuteControl({
    applyToMic: (muted) => {
      mic.push(muted);
      order.push(`mic:${String(muted)}`);
    },
    setTimer: (_fn, ms) => {
      timers.push(ms);
      return () => undefined;
    },
    sendCommand: async (muted): Promise<MuteSyncResult> => {
      nextId += 1;
      const id = `mute-${String(nextId)}`;
      order.push("frame");
      client.send({ type: "command", id, name: "call.setMuted", args: { muted } });
      const ack = client.next("ack", (a) => a.commandId === id).then((a) => ({ ok: true as const, rev: a.rev }));
      const rejected = client.next("rejected", (r) => r.commandId === id).then((r) => ({ ok: false as const, kind: muteSyncFailureKind(r.reason) }));
      // Whichever answer arrives settles the sync; the other one's wait is abandoned.
      ack.catch(() => undefined);
      rejected.catch(() => undefined);
      const result = await Promise.race([ack, rejected]);
      if (result.ok) acks.push(result.rev);
      return result;
    },
  });
  return { control, mic, order, acks, timers };
}

/** Defines the conformance cases for the transport `name`. */
export function describeSurfaceTransport(
  name: string,
  makeHarness: () => Promise<TransportHarness>,
  traits: TransportTraits = {},
): void {
  const owner = traits.callOwner ?? CALL_OWNER;
  const ownerCommandIds = traits.ownerCommandIds ?? true;
  const leftoverPhoneAnswered = traits.leftoverPhoneAnswered ?? true;
  describe(`surface transport conformance: ${name}`, () => {
    let harness: TransportHarness;

    beforeEach(async () => {
      harness = await makeHarness();
    });

    afterEach(async () => {
      await harness.close();
    });

    it("mute round trip: the mic changes at once, then the ack and the recorded state settle the sync", async () => {
      await harness.startCall();
      const client = await harness.connect(owner);
      await client.next("state");
      const { control, mic, order, acks } = muteControlOn(client);

      control.press();
      expect(order[0]).toBe("mic:true");
      expect(control.view()).toEqual({ muted: true, syncing: true });

      const recorded = await client.next("state", (s) => s.state.muted);
      control.onConfirmedState(recorded.state.muted, recorded.rev);
      await vi.waitFor(() => {
        expect(acks).toEqual([recorded.rev]);
      });
      expect(control.view()).toEqual({ muted: true, syncing: false });
      expect(mic).toEqual([true]);
    });

    it("mute from another surface: the mic holder applies it from state", async () => {
      await harness.startCall();
      const client = await harness.connect(owner);
      const first = await client.next("state");
      const { control, mic } = muteControlOn(client);
      control.onConfirmedState(first.state.muted, first.rev);
      expect(control.view()).toEqual({ muted: false, syncing: false });

      const band = await harness.connect(BAND);
      await band.next("state");
      band.send({ type: "command", id: "band-mute", name: "call.setMuted", args: { muted: true } });
      await band.next("ack", (a) => a.commandId === "band-mute");

      const muted = await client.next("state", (s) => s.state.muted);
      control.onConfirmedState(muted.state.muted, muted.rev);
      expect(mic).toEqual([true]);
      expect(control.view()).toEqual({ muted: true, syncing: false });
    });

    it("rejected command: a page that does not own the call cannot hang it up", async () => {
      await harness.startCall();
      const other = await harness.connect(OTHER_PAGE);
      await other.next("state");
      other.send({ type: "command", id: "hang-up", name: "call.hangUp", args: {} });
      const rejected = await other.next("rejected", (r) => r.commandId === "hang-up");
      expect(rejected.reason).toBe("not-allowed-now");

      const observer = await harness.connect(BAND);
      const state = await observer.next("state");
      expect(state.state.call.phase).toBe("live");
    });

    it.runIf(leftoverPhoneAnswered)("refused mute: a phone that does not hold the call presses mute, is refused, and the control stops", async () => {
      await harness.startCall();
      const page = await harness.connect(LEFTOVER_PHONE);
      const first = await page.next("state");
      const { control, order, timers } = muteControlOn(page);
      control.onConfirmedState(first.state.muted, first.rev);

      control.press();
      await vi.waitFor(() => {
        expect(control.view()).toEqual({ muted: false, syncing: false });
      });
      expect(order.filter((o) => o === "frame")).toHaveLength(1);
      expect(timers).toEqual([]);
    });

    it("disallowed command: a control surface may not mint a remote link", async () => {
      const band = await harness.connect(BAND);
      await band.next("state");
      band.send({ type: "command", id: "mint", name: "remoteLink.mint", args: {} });
      const rejected = await band.next("rejected", (r) => r.commandId === "mint");
      expect(rejected.reason).toBe("not-allowed");
    });

    it("repeated command id: two identical acks and one state change", async () => {
      await harness.startCall();
      const client = await harness.connect(owner);
      await client.next("state");
      const command: SurfaceEnvelope = { type: "command", id: "same", name: "call.setMuted", args: { muted: true } };
      client.send(command);
      client.send(command);
      const first = await client.next("ack", (a) => a.commandId === "same");
      const second = await client.next("ack", (a) => a.commandId === "same");
      expect(second).toEqual(first);
      await client.next("state", (s) => s.state.muted);
      await expect(client.next("state", undefined, QUIET_MS)).rejects.toThrow();
    });

    it.runIf(ownerCommandIds)("repeated command id: a repeat arriving after a later change is answered, not applied again", async () => {
      await harness.startCall();
      const client = await harness.connect(owner);
      await client.next("state");
      const mute: SurfaceEnvelope = { type: "command", id: "mute", name: "call.setMuted", args: { muted: true } };
      client.send(mute);
      const first = await client.next("ack", (a) => a.commandId === "mute");
      await client.next("state", (s) => s.state.muted);
      client.send({ type: "command", id: "unmute", name: "call.setMuted", args: { muted: false } });
      await client.next("ack", (a) => a.commandId === "unmute");
      await client.next("state", (s) => !s.state.muted);
      // A retried send of the first command, delivered late.
      client.send(mute);
      expect(await client.next("ack", (a) => a.commandId === "mute")).toEqual(first);
      await expect(client.next("state", undefined, QUIET_MS)).rejects.toThrow();
    });

    it("reconnect resync: a new hello gets the same run and the current state", async () => {
      const page = await harness.connect(OTHER_PAGE);
      const before = await page.next("state");
      await page.close();
      await harness.startCall();
      const observer = await harness.connect(BAND);
      const current = await observer.next("state");

      const again = await harness.connect(OTHER_PAGE);
      const after = await again.next("state");
      expect(after.run).toBe(before.run);
      expect(after.rev).toBe(current.rev);
      expect(after.rev).toBeGreaterThan(before.rev);
      const { tcp: _tcp, ...mediaState } = current.state;
      expect(after.state).toEqual(mediaState);
    });

    it("bridge restart: the state after reconnecting carries a new run", async () => {
      const page = await harness.connect(OTHER_PAGE);
      const before = await page.next("state");
      await harness.restartBridge();
      const again = await harness.connect(OTHER_PAGE);
      const after = await again.next("state");
      expect(after.run).not.toBe(before.run);
    });
  });
}
