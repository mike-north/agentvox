/**
 * The bridge state store: the one record of published bridge state, with the run it belongs to
 * and a revision that rises by exactly one per change.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Envelopes": `run` and `rev`)
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Task 8)
 */
import type { BridgeState } from "@agtvox/contracts";
import { describe, expect, it, vi } from "vitest";
import { BridgeStateStore, type StateChange } from "../../src/bridge/state-store.js";

const RUN = "r_0a1b2c";

const IDLE: BridgeState = {
  call: { phase: "idle", media: null, placement: null },
  muted: false,
  session: null,
  agent: { requests: [], lastEnded: null },
  permission: null,
  remoteLink: null,
  features: { remoteLinks: false, voice: { missing: [] } },
};

const LIVE: BridgeState = { ...IDLE, call: { phase: "live", media: "laptop", placement: null } };

describe("BridgeStateStore", () => {
  it("starts at rev 0 with the initial state and the given run", () => {
    const store = new BridgeStateStore(IDLE, RUN);
    expect(store.rev).toBe(0);
    expect(store.run).toBe(RUN);
    expect(store.state).toEqual(IDLE);
  });

  it("ignores a state deep-equal to the current one: false, same rev, no listener", () => {
    const store = new BridgeStateStore(IDLE, RUN);
    const listener = vi.fn();
    store.subscribe(listener);
    const copy: BridgeState = structuredClone(IDLE);
    expect(store.set(copy)).toBe(false);
    expect(store.rev).toBe(0);
    expect(listener).not.toHaveBeenCalled();
  });

  it("records a changed state: true, rev one more, the new state", () => {
    const store = new BridgeStateStore(IDLE, RUN);
    expect(store.set(LIVE)).toBe(true);
    expect(store.rev).toBe(1);
    expect(store.state).toEqual(LIVE);
    expect(store.set(IDLE)).toBe(true);
    expect(store.rev).toBe(2);
  });

  it("calls each listener once, synchronously, in subscription order, with { run, rev, state }", () => {
    const store = new BridgeStateStore(IDLE, RUN);
    const calls: string[] = [];
    const seen: StateChange[] = [];
    store.subscribe((change) => {
      calls.push("first");
      seen.push(change);
    });
    store.subscribe(() => calls.push("second"));
    store.set(LIVE);
    expect(calls).toEqual(["first", "second"]);
    expect(seen).toEqual([{ run: RUN, rev: 1, state: LIVE }]);
  });

  it("does not call a listener after it unsubscribes", () => {
    const store = new BridgeStateStore(IDLE, RUN);
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    unsubscribe();
    store.set(LIVE);
    expect(listener).not.toHaveBeenCalled();
  });

  it("never changes its run", () => {
    const store = new BridgeStateStore(IDLE, RUN);
    store.set(LIVE);
    store.set(IDLE);
    expect(store.run).toBe(RUN);
  });

  it("treats a change to a nested field, such as one request's delivery, as a change", () => {
    const delivered: BridgeState = { ...IDLE, agent: { requests: [{ id: "item_1", delivery: "delivered" }], lastEnded: null } };
    const takenUp: BridgeState = { ...IDLE, agent: { requests: [{ id: "item_1", delivery: "taken-up" }], lastEnded: null } };
    const store = new BridgeStateStore(delivered, RUN);
    expect(store.set(takenUp)).toBe(true);
    expect(store.rev).toBe(1);
  });
});
