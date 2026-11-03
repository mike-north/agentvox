/**
 * The shared conformance suite every surface transport must pass (the WebSocket today; polling
 * and the phone's mailbox later). Each transport supplies a {@link TransportHarness}; the suite
 * drives it through the cycle every surface follows and checks what the surface sees.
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
import { MuteControl, type MuteSyncResult } from "../../src/web/mute-control.js";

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
  /** Starts a laptop call owned by {@link CALL_OWNER}, through the bridge, and waits until it is live. */
  startCall(): Promise<void>;
  /** Stops the bridge and starts a new one (a new `run`) where surfaces can reach it again. */
  restartBridge(): Promise<void>;
  close(): Promise<void>;
}

/** The media surface that owns the call {@link TransportHarness.startCall} starts. */
export const CALL_OWNER: SurfaceIdentity = { host: "page", role: "media", id: "owner" };

const OTHER_PAGE: SurfaceIdentity = { host: "page", role: "media", id: "other-page" };
const BAND: SurfaceIdentity = { host: "claude-code", role: "control", id: "band-1" };

/** How long "a second state never arrives" waits. */
const QUIET_MS = 200;

/** A `MuteControl` on `client`, recording what it did to the mic and when frames left. */
function muteControlOn(client: SurfaceClient): {
  control: MuteControl;
  mic: boolean[];
  order: string[];
  acks: number[];
} {
  const mic: boolean[] = [];
  const order: string[] = [];
  const acks: number[] = [];
  let nextId = 0;
  const control = new MuteControl({
    applyToMic: (muted) => {
      mic.push(muted);
      order.push(`mic:${String(muted)}`);
    },
    sendCommand: async (muted): Promise<MuteSyncResult> => {
      nextId += 1;
      const id = `mute-${String(nextId)}`;
      order.push("frame");
      client.send({ type: "command", id, name: "call.setMuted", args: { muted } });
      const ack = client.next("ack", (a) => a.commandId === id).then((a) => ({ ok: true as const, rev: a.rev }));
      const rejected = client.next("rejected", (r) => r.commandId === id).then(() => ({ ok: false as const }));
      // Whichever answer arrives settles the sync; the other one's wait is abandoned.
      ack.catch(() => undefined);
      rejected.catch(() => undefined);
      const result = await Promise.race([ack, rejected]);
      if (result.ok) acks.push(result.rev);
      return result;
    },
  });
  return { control, mic, order, acks };
}

/** Defines the conformance cases for the transport `name`. */
export function describeSurfaceTransport(name: string, makeHarness: () => Promise<TransportHarness>): void {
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
      const owner = await harness.connect(CALL_OWNER);
      await owner.next("state");
      const { control, mic, order, acks } = muteControlOn(owner);

      control.press();
      expect(order[0]).toBe("mic:true");
      expect(control.view()).toEqual({ muted: true, syncing: true });

      const recorded = await owner.next("state", (s) => s.state.muted);
      control.onConfirmedState(recorded.state.muted, recorded.rev);
      await vi.waitFor(() => {
        expect(acks).toEqual([recorded.rev]);
      });
      expect(control.view()).toEqual({ muted: true, syncing: false });
      expect(mic).toEqual([true]);
    });

    it("mute from another surface: the mic holder applies it from state", async () => {
      await harness.startCall();
      const owner = await harness.connect(CALL_OWNER);
      const first = await owner.next("state");
      const { control, mic } = muteControlOn(owner);
      control.onConfirmedState(first.state.muted, first.rev);
      expect(control.view()).toEqual({ muted: false, syncing: false });

      const band = await harness.connect(BAND);
      await band.next("state");
      band.send({ type: "command", id: "band-mute", name: "call.setMuted", args: { muted: true } });
      await band.next("ack", (a) => a.commandId === "band-mute");

      const muted = await owner.next("state", (s) => s.state.muted);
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

    it("disallowed command: a control surface may not mint a remote link", async () => {
      const band = await harness.connect(BAND);
      await band.next("state");
      band.send({ type: "command", id: "mint", name: "remoteLink.mint", args: {} });
      const rejected = await band.next("rejected", (r) => r.commandId === "mint");
      expect(rejected.reason).toBe("not-allowed");
    });

    it("repeated command id: two identical acks and one state change", async () => {
      await harness.startCall();
      const owner = await harness.connect(CALL_OWNER);
      await owner.next("state");
      const command: SurfaceEnvelope = { type: "command", id: "same", name: "call.setMuted", args: { muted: true } };
      owner.send(command);
      owner.send(command);
      const first = await owner.next("ack", (a) => a.commandId === "same");
      const second = await owner.next("ack", (a) => a.commandId === "same");
      expect(second).toEqual(first);
      await owner.next("state", (s) => s.state.muted);
      await expect(owner.next("state", undefined, QUIET_MS)).rejects.toThrow();
    });

    it("repeated command id: a repeat arriving after a later change is answered, not applied again", async () => {
      await harness.startCall();
      const owner = await harness.connect(CALL_OWNER);
      await owner.next("state");
      const mute: SurfaceEnvelope = { type: "command", id: "mute", name: "call.setMuted", args: { muted: true } };
      owner.send(mute);
      const first = await owner.next("ack", (a) => a.commandId === "mute");
      await owner.next("state", (s) => s.state.muted);
      owner.send({ type: "command", id: "unmute", name: "call.setMuted", args: { muted: false } });
      await owner.next("ack", (a) => a.commandId === "unmute");
      await owner.next("state", (s) => !s.state.muted);
      // A retried send of the first command, delivered late.
      owner.send(mute);
      expect(await owner.next("ack", (a) => a.commandId === "mute")).toEqual(first);
      await expect(owner.next("state", undefined, QUIET_MS)).rejects.toThrow();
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
      expect(after.state).toEqual(current.state);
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
