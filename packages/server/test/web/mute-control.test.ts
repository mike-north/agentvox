/**
 * Unit tests for the page's mute control: the device holding the mic is authoritative for its own
 * mic. A press acts on the mic at once in both directions and syncs to the bridge in the
 * background, retried until it lands; nothing that happens to the sync undoes the press, and a
 * mute set from another surface reaches the mic through the bridge's confirmed state.
 *
 * Expected values follow the mute decision (the design's "Decided" mute item) and the plan's
 * Task 15 rules and test list, including review focus 3, written by hand.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Decided": mute)
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Task 15; review focus 3)
 */
import { describe, expect, it } from "vitest";
import { REJECT_REASONS } from "@agtvox/contracts";
import {
  DEFAULT_MUTE_RETRY_DELAYS_MS,
  MuteControl,
  muteSyncFailureKind,
  type MuteFailureReason,
  type MuteSyncResult,
} from "../../src/web/mute-control.js";

/** A sync the test settles by hand. */
interface PendingSync {
  readonly muted: boolean;
  resolve: (result: MuteSyncResult) => void;
  reject: (error: Error) => void;
}

interface Harness {
  readonly control: MuteControl;
  /** Every `applyToMic` call, in order. */
  readonly mic: boolean[];
  /** Every sync sent, in order, still settleable. */
  readonly syncs: PendingSync[];
  /** Timers armed, with whether they were cancelled. */
  readonly timers: { fn: () => void; ms: number; cancelled: boolean }[];
  /** Interleaved record of mic applications and syncs, to check ordering. */
  readonly order: string[];
  /** Runs the newest timer that is still armed. */
  fireTimer(): number;
}

/** When true, `sendCommand` throws synchronously instead of returning a promise. */
function harness(opts: { throwSync?: () => boolean } = {}): Harness {
  const mic: boolean[] = [];
  const syncs: PendingSync[] = [];
  const timers: Harness["timers"] = [];
  const order: string[] = [];
  const control = new MuteControl({
    applyToMic: (muted) => {
      mic.push(muted);
      order.push(`mic:${String(muted)}`);
    },
    sendCommand: (muted) => {
      order.push(`send:${String(muted)}`);
      if (opts.throwSync?.() === true) throw new Error("socket not open");
      return new Promise<MuteSyncResult>((resolve, reject) => {
        syncs.push({ muted, resolve, reject });
      });
    },
    setTimer: (fn, ms) => {
      const timer = { fn, ms, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
  });
  return {
    control,
    mic,
    syncs,
    timers,
    order,
    fireTimer: () => {
      const timer = timers.filter((t) => !t.cancelled).at(-1);
      if (timer === undefined) throw new Error("no armed timer");
      timer.cancelled = true;
      timer.fn();
      return timer.ms;
    },
  };
}

/** Lets settled sync promises run their continuations. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

function lastSync(h: Harness): PendingSync {
  const sync = h.syncs.at(-1);
  if (sync === undefined) throw new Error("no sync was sent");
  return sync;
}

describe("muteSyncFailureKind", () => {
  // Hand-written from the reason docs in contracts `surface-commands.ts`: a fault upstream of the
  // bridge, or a restart, says nothing about the next attempt; the rest are the bridge's answer.
  const expected: Record<MuteFailureReason, "refused" | "undelivered"> = {
    "unknown-command": "refused",
    "invalid-args": "refused",
    "not-allowed": "refused",
    "not-allowed-now": "refused",
    superseded: "refused",
    unavailable: "refused",
    failed: "undelivered",
    "bridge-restarted": "undelivered",
  };
  for (const [reason, kind] of Object.entries(expected)) {
    it(`${reason} is ${kind}`, () => {
      expect(muteSyncFailureKind(reason as MuteFailureReason)).toBe(kind);
    });
  }
  it("covers every reason the contract defines", () => {
    expect(Object.keys(expected).sort()).toEqual([...REJECT_REASONS, "bridge-restarted"].sort());
  });
});

describe("MuteControl", () => {
  it("retries after 500, 1000, 2000 and 5000 ms by default, the last repeating", () => {
    expect(DEFAULT_MUTE_RETRY_DELAYS_MS).toEqual([500, 1000, 2000, 5000]);
  });

  it("acts on the mic at once, before the sync is sent, and shows it syncing", () => {
    const h = harness();
    h.control.press();
    expect(h.order).toEqual(["mic:true", "send:true"]);
    expect(h.control.view()).toEqual({ muted: true, syncing: true });
  });

  it("lands the sync on its ack and then the state at that rev", async () => {
    const h = harness();
    h.control.press();
    lastSync(h).resolve({ ok: true, rev: 5 });
    await settle();
    expect(h.control.view()).toEqual({ muted: true, syncing: true });
    h.control.onConfirmedState(true, 5);
    expect(h.control.view()).toEqual({ muted: true, syncing: false });
    expect(h.mic).toEqual([true]);
  });

  it("lands the sync on the state at its rev and then the ack", async () => {
    const h = harness();
    h.control.press();
    h.control.onConfirmedState(true, 5);
    expect(h.control.view()).toEqual({ muted: true, syncing: true });
    lastSync(h).resolve({ ok: true, rev: 5 });
    await settle();
    expect(h.control.view()).toEqual({ muted: true, syncing: false });
    expect(h.mic).toEqual([true]);
  });

  it("applies a later state from another surface once the press has landed", async () => {
    const h = harness();
    h.control.press();
    lastSync(h).resolve({ ok: true, rev: 5 });
    await settle();
    h.control.onConfirmedState(false, 6);
    expect(h.mic).toEqual([true, false]);
    expect(h.control.view()).toEqual({ muted: false, syncing: false });
  });

  it("applies a state from another surface at once when no sync is outstanding", () => {
    const h = harness();
    h.control.onConfirmedState(true, 9);
    expect(h.mic).toEqual([true]);
    expect(h.control.view()).toEqual({ muted: true, syncing: false });
    h.control.onConfirmedState(true, 10);
    expect(h.mic).toEqual([true]);
  });

  describe("a device press wins while its sync is outstanding", () => {
    it("review focus 3: a state that left the bridge before the press arrived does not undo it", () => {
      const h = harness();
      h.control.press();
      h.control.onConfirmedState(false, 4);
      expect(h.mic).toEqual([true]);
      expect(h.control.view()).toEqual({ muted: true, syncing: true });
    });

    it("a mute from another surface racing an unsynced press is recorded, not applied", async () => {
      const h = harness();
      h.control.press();
      // The band unmuted at the bridge before this page's mute reached it.
      h.control.onConfirmedState(false, 6);
      expect(h.mic).toEqual([true]);
      lastSync(h).resolve({ ok: true, rev: 7 });
      await settle();
      expect(h.control.view()).toEqual({ muted: true, syncing: true });
      h.control.onConfirmedState(true, 7);
      expect(h.mic).toEqual([true]);
      expect(h.control.view()).toEqual({ muted: true, syncing: false });
    });

    it("review focus 3: three presses in a row end muted, one mic change each, only the third ack counted", async () => {
      const h = harness();
      h.control.press();
      h.control.press();
      h.control.press();
      expect(h.mic).toEqual([true, false, true]);
      expect(h.syncs.map((s) => s.muted)).toEqual([true, false, true]);
      // The first two acks arrive late and must not land anything.
      h.syncs[0]?.resolve({ ok: true, rev: 2 });
      h.syncs[1]?.resolve({ ok: true, rev: 3 });
      await settle();
      h.control.onConfirmedState(false, 3);
      expect(h.control.view()).toEqual({ muted: true, syncing: true });
      h.syncs[2]?.resolve({ ok: true, rev: 4 });
      await settle();
      h.control.onConfirmedState(true, 4);
      expect(h.control.view()).toEqual({ muted: true, syncing: false });
      expect(h.mic).toEqual([true, false, true]);
    });
  });

  describe("a sync that fails is retried until it lands, and never reverts the mic", () => {
    it("review focus 3, unmute direction: a rejected unmute leaves the mic unmuted and retries after 500 ms", async () => {
      const h = harness();
      h.control.press();
      lastSync(h).resolve({ ok: true, rev: 3 });
      await settle();
      h.control.onConfirmedState(true, 3);
      expect(h.control.view()).toEqual({ muted: true, syncing: false });

      h.control.press();
      lastSync(h).resolve({ ok: false, kind: "undelivered" });
      await settle();
      expect(h.mic).toEqual([true, false]);
      expect(h.control.view()).toEqual({ muted: false, syncing: true });
      expect(h.syncs).toHaveLength(2);
      expect(h.fireTimer()).toBe(500);
      expect(h.syncs.map((s) => s.muted)).toEqual([true, false, false]);
      lastSync(h).resolve({ ok: true, rev: 4 });
      await settle();
      h.control.onConfirmedState(false, 4);
      expect(h.control.view()).toEqual({ muted: false, syncing: false });
      expect(h.mic).toEqual([true, false]);
    });

    it("bug: a refused sync is not retried forever; it stops after one attempt and shows the bridge's state", async () => {
      const h = harness();
      h.control.onConfirmedState(false, 2);
      h.control.press();
      expect(h.control.view()).toEqual({ muted: true, syncing: true });
      lastSync(h).resolve({ ok: false, kind: "refused" });
      await settle();
      expect(h.timers.filter((t) => !t.cancelled)).toHaveLength(0);
      expect(h.syncs).toHaveLength(1);
      expect(h.control.view()).toEqual({ muted: false, syncing: false });
      expect(h.mic).toEqual([true, false]);
    });

    it("a refusal before any confirmed state ends the sync and leaves the mic as pressed", async () => {
      const h = harness();
      h.control.press();
      lastSync(h).resolve({ ok: false, kind: "refused" });
      await settle();
      expect(h.timers).toHaveLength(0);
      expect(h.control.view()).toEqual({ muted: true, syncing: false });
    });

    it("a newer press after a refusal sends again", async () => {
      const h = harness();
      h.control.onConfirmedState(false, 2);
      h.control.press();
      lastSync(h).resolve({ ok: false, kind: "refused" });
      await settle();
      h.control.press();
      expect(h.syncs.map((s) => s.muted)).toEqual([true, true]);
      expect(h.control.view()).toEqual({ muted: true, syncing: true });
    });

    it("retries a sync whose promise rejects, at 500 then 1000 ms", async () => {
      const h = harness();
      h.control.press();
      lastSync(h).reject(new Error("socket closed"));
      await settle();
      expect(h.fireTimer()).toBe(500);
      lastSync(h).reject(new Error("socket closed"));
      await settle();
      expect(h.fireTimer()).toBe(1000);
      expect(h.syncs.map((s) => s.muted)).toEqual([true, true, true]);
      expect(h.mic).toEqual([true]);
      expect(h.control.view()).toEqual({ muted: true, syncing: true });
    });

    it("retries a sync whose send throws, the same way", async () => {
      let throwing = true;
      const h = harness({ throwSync: () => throwing });
      h.control.press();
      await settle();
      expect(h.mic).toEqual([true]);
      throwing = false;
      expect(h.fireTimer()).toBe(500);
      expect(h.syncs.map((s) => s.muted)).toEqual([true]);
    });

    it("keeps repeating the last delay", async () => {
      const h = harness();
      h.control.press();
      const delays: number[] = [];
      for (let i = 0; i < 6; i += 1) {
        lastSync(h).resolve({ ok: false, kind: "undelivered" });
        await settle();
        delays.push(h.fireTimer());
      }
      expect(delays).toEqual([500, 1000, 2000, 5000, 5000, 5000]);
    });

    it("a press while a retry waits cancels that retry and sends only the newer value", async () => {
      const h = harness();
      h.control.press();
      lastSync(h).resolve({ ok: false, kind: "undelivered" });
      await settle();
      const waiting = h.timers.filter((t) => !t.cancelled);
      expect(waiting).toHaveLength(1);
      h.control.press();
      expect(waiting[0]?.cancelled).toBe(true);
      expect(h.syncs.map((s) => s.muted)).toEqual([true, false]);
      expect(h.mic).toEqual([true, false]);
    });
  });

  describe("reset", () => {
    it("cancels a waiting retry, and then applies a confirmed state as a remote change", async () => {
      const h = harness();
      h.control.press();
      lastSync(h).resolve({ ok: false, kind: "undelivered" });
      await settle();
      h.control.reset();
      expect(h.timers.every((t) => t.cancelled)).toBe(true);
      expect(h.control.view().syncing).toBe(false);
      h.control.onConfirmedState(false, 2);
      expect(h.mic).toEqual([true, false]);
      expect(h.control.view()).toEqual({ muted: false, syncing: false });
    });

    it("ignores the ack of a sync sent before the reset", async () => {
      const h = harness();
      h.control.press();
      const before = lastSync(h);
      h.control.reset();
      before.resolve({ ok: false, kind: "undelivered" });
      await settle();
      expect(h.timers.filter((t) => !t.cancelled)).toHaveLength(0);
      expect(h.control.view().syncing).toBe(false);
    });
  });
});
