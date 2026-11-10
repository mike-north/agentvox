/**
 * Tests for the per-request delivery ledger: every spoken request has its own state, window and
 * turn, and ends `answered`, `undelivered`, `unfinished` or `stopped-following` (Task 26 of the architecture
 * plan). Expected times are written by hand from a fixed clock; no test reads the real one.
 *
 * Legal progress is `queued → delivered → taken-up → answered`, with `undelivered` terminal from
 * any nonterminal state. Only a turn's end answers its requests, so a request never becomes
 * `answered` from `queued` or `delivered`. `stopped-following` ends only a taken-up request: the
 * agent has it, and the bridge stopped following it at a re-bind, so it is never `undelivered`.
 *
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md ("Task 26", "cannot follow" item 15)
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("The agent contract")
 */
import { describe, expect, it } from "vitest";
import { RequestLedger, type RequestRecord, type RequestTransition } from "../../src/bridge/request-ledger.js";

/** A clock the test sets by hand, in epoch milliseconds. */
function fixedClock(start = 1_000): { now: () => number; set: (t: number) => void } {
  let t = start;
  return {
    now: () => t,
    set: (next) => {
      t = next;
    },
  };
}

/** A cancel handle that counts how often it was cancelled. */
function handle(): { cancel: () => void; cancelled: () => number } {
  let count = 0;
  return {
    cancel: () => {
      count += 1;
    },
    cancelled: () => count,
  };
}

function setup(historyLimit?: number) {
  const clock = fixedClock();
  const seen: { id: string; state: string; at: number }[] = [];
  const ledger = new RequestLedger({
    now: clock.now,
    ...(historyLimit === undefined ? {} : { historyLimit }),
    onTransition: (record: RequestRecord, transition: RequestTransition) => {
      seen.push({ id: record.id, state: transition.state, at: transition.at });
    },
  });
  return { ledger, clock, seen };
}

describe("RequestLedger: queueing", () => {
  it("keeps queued requests in insertion order, each with its own state and no turn yet", () => {
    const { ledger, clock } = setup();
    ledger.queue("a");
    clock.set(2_000);
    ledger.queue("b");
    expect(ledger.inFlight().map((r) => [r.id, r.state, r.handedOverAt, r.turn])).toEqual([
      ["a", "queued", 1_000, null],
      ["b", "queued", 2_000, null],
    ]);
  });

  it("records the queued transition at the hand-over time and reports it once", () => {
    const { ledger, seen } = setup();
    const record = ledger.queue("a");
    expect(record.transitions).toEqual([{ state: "queued", at: 1_000 }]);
    expect(seen).toEqual([{ id: "a", state: "queued", at: 1_000 }]);
  });

  it("throws for an id already in flight", () => {
    const { ledger } = setup();
    ledger.queue("a");
    expect(() => ledger.queue("a")).toThrow(/already/);
  });

  it("throws for an id that is already in history", () => {
    const { ledger } = setup();
    ledger.queue("a");
    ledger.undeliver("a");
    expect(() => ledger.queue("a")).toThrow(/already/);
  });
});

describe("RequestLedger: legal progress", () => {
  it("records every transition at the clock's time and calls onTransition once each", () => {
    const { ledger, clock, seen } = setup();
    ledger.queue("a");
    clock.set(1_500);
    expect(ledger.delivered("a")).toBe(true);
    clock.set(2_500);
    expect(ledger.takenUp("a", 7)).toBe(true);
    clock.set(3_500);
    expect(ledger.answer("a")).toBe(true);
    expect(seen).toEqual([
      { id: "a", state: "queued", at: 1_000 },
      { id: "a", state: "delivered", at: 1_500 },
      { id: "a", state: "taken-up", at: 2_500 },
      { id: "a", state: "answered", at: 3_500 },
    ]);
    expect(ledger.recent()[0]?.transitions).toEqual([
      { state: "queued", at: 1_000 },
      { state: "delivered", at: 1_500 },
      { state: "taken-up", at: 2_500 },
      { state: "answered", at: 3_500 },
    ]);
    expect(ledger.recent()[0]?.turn).toBe(7);
  });

  it("calls onTransition after the state is updated", () => {
    const clock = fixedClock();
    const observed: string[] = [];
    const ledger: RequestLedger = new RequestLedger({
      now: clock.now,
      onTransition: (record) => {
        observed.push(`${record.state}:${String(ledger.inFlight().length)}:${String(ledger.recent().length)}`);
      },
    });
    ledger.queue("a");
    ledger.undeliver("a");
    expect(observed).toEqual(["queued:1:0", "undelivered:0:1"]);
  });

  it("lets undelivered end a request from any nonterminal state", () => {
    const { ledger } = setup();
    ledger.queue("q");
    ledger.queue("d");
    ledger.delivered("d");
    ledger.queue("t");
    ledger.takenUp("t", 1);
    expect([ledger.undeliver("q"), ledger.undeliver("d"), ledger.undeliver("t")]).toEqual([true, true, true]);
    expect(ledger.recent().map((r) => [r.id, r.state])).toEqual([
      ["q", "undelivered"],
      ["d", "undelivered"],
      ["t", "undelivered"],
    ]);
  });

  it("synthesizes delivered then taken-up, both at the event's time, when taken-up arrives while queued", () => {
    const { ledger, clock, seen } = setup();
    ledger.queue("a");
    clock.set(1_800);
    expect(ledger.takenUp("a", 3)).toBe(true);
    expect(seen.slice(1)).toEqual([
      { id: "a", state: "delivered", at: 1_800 },
      { id: "a", state: "taken-up", at: 1_800 },
    ]);
    expect(ledger.inFlight()[0]?.state).toBe("taken-up");
  });

  it("cannot be moved backward by a late delivered report or post failure after taken-up", () => {
    const { ledger, seen } = setup();
    ledger.queue("a");
    ledger.takenUp("a", 3);
    const before = seen.length;
    expect(ledger.delivered("a")).toBe(false);
    expect(seen).toHaveLength(before);
    expect(ledger.inFlight()[0]?.state).toBe("taken-up");
  });
});

describe("RequestLedger: transitions that are refused", () => {
  it("return false, with no callback and no change, for an unknown id", () => {
    const { ledger, seen } = setup();
    expect([
      ledger.delivered("x"),
      ledger.takenUp("x", 1),
      ledger.answer("x"),
      ledger.undeliver("x"),
      ledger.setWindow("x", handle()),
      ledger.clearWindow("x"),
    ]).toEqual([false, false, false, false, false, false]);
    expect(seen).toEqual([]);
    expect(ledger.inFlight()).toEqual([]);
    expect(ledger.recent()).toEqual([]);
  });

  it("return false for a terminal request and leave its history untouched", () => {
    const { ledger, seen } = setup();
    ledger.queue("a");
    ledger.takenUp("a", 1);
    ledger.answer("a");
    const before = seen.length;
    expect([ledger.delivered("a"), ledger.takenUp("a", 2), ledger.answer("a"), ledger.undeliver("a")]).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect(seen).toHaveLength(before);
    expect(ledger.recent()).toHaveLength(1);
    expect(ledger.recent()[0]?.state).toBe("answered");
  });

  it("refuses to answer a request that was not taken up, since only a started turn can end", () => {
    const { ledger } = setup();
    ledger.queue("q");
    ledger.queue("d");
    ledger.delivered("d");
    expect([ledger.answer("q"), ledger.answer("d")]).toEqual([false, false]);
    expect(ledger.inFlight().map((r) => r.state)).toEqual(["queued", "delivered"]);
  });

  it("refuses a second takenUp, which would rewrite the turn", () => {
    const { ledger } = setup();
    ledger.queue("a");
    ledger.takenUp("a", 1);
    expect(ledger.takenUp("a", 2)).toBe(false);
    expect(ledger.inFlight()[0]?.turn).toBe(1);
  });
});

describe("RequestLedger: windows", () => {
  it("keeps one independent handle per request", () => {
    const { ledger } = setup();
    const a = handle();
    const b = handle();
    ledger.queue("a");
    ledger.queue("b");
    expect(ledger.setWindow("a", a)).toBe(true);
    expect(ledger.setWindow("b", b)).toBe(true);
    ledger.undeliver("a");
    expect([a.cancelled(), b.cancelled()]).toEqual([1, 0]);
  });

  it("cancels exactly the previous handle when a window is replaced", () => {
    const { ledger } = setup();
    const first = handle();
    const second = handle();
    ledger.queue("a");
    ledger.setWindow("a", first);
    ledger.setWindow("a", second);
    expect([first.cancelled(), second.cancelled()]).toEqual([1, 0]);
  });

  it("cancels and clears a window on clearWindow, and cancels nothing a second time", () => {
    const { ledger } = setup();
    const w = handle();
    ledger.queue("a");
    ledger.setWindow("a", w);
    expect(ledger.clearWindow("a")).toBe(true);
    ledger.undeliver("a");
    expect(w.cancelled()).toBe(1);
  });

  it("returns false after the request is terminal, without cancelling the new handle", () => {
    const { ledger } = setup();
    const late = handle();
    ledger.queue("a");
    ledger.undeliver("a");
    expect(ledger.setWindow("a", late)).toBe(false);
    expect(ledger.clearWindow("a")).toBe(false);
    expect(late.cancelled()).toBe(0);
  });

  it("cancels a window when the request is answered", () => {
    const { ledger } = setup();
    const w = handle();
    ledger.queue("a");
    ledger.takenUp("a", 1);
    ledger.setWindow("a", w);
    ledger.answer("a");
    expect(w.cancelled()).toBe(1);
  });

  it("exposes no handle on returned records or on transition callbacks (review item 15)", () => {
    const clock = fixedClock();
    const callbackRecords: RequestRecord[] = [];
    const ledger = new RequestLedger({
      now: clock.now,
      onTransition: (record) => {
        callbackRecords.push(record);
      },
    });
    const w = handle();
    const queued = ledger.queue("a");
    ledger.setWindow("a", w);
    const all = [queued, ...ledger.inFlight(), ...callbackRecords];
    for (const record of all) {
      expect(Object.keys(record).sort()).toEqual(["handedOverAt", "id", "state", "transitions", "turn"]);
    }
    ledger.undeliver("a");
    expect(Object.keys(ledger.recent()[0] ?? {}).sort()).toEqual(["handedOverAt", "id", "state", "transitions", "turn"]);
  });

  it("hands out copies: changing a returned record changes nothing in the ledger", () => {
    const { ledger } = setup();
    ledger.queue("a");
    const copy = ledger.inFlight()[0];
    expect(copy).toBeDefined();
    expect(() => {
      (copy as { state: string }).state = "answered";
    }).toThrow();
    expect(() => {
      (copy?.transitions as RequestTransition[]).push({ state: "answered", at: 0 });
    }).toThrow();
    expect(ledger.inFlight()[0]?.state).toBe("queued");
    expect(ledger.inFlight()[0]?.transitions).toHaveLength(1);
  });
});

describe("RequestLedger: ending a request", () => {
  it("moves only that request to history and updates lastEnded", () => {
    const { ledger } = setup();
    expect(ledger.lastEnded()).toBeNull();
    ledger.queue("a");
    ledger.queue("b");
    ledger.undeliver("a");
    expect(ledger.inFlight().map((r) => r.id)).toEqual(["b"]);
    expect(ledger.lastEnded()).toMatchObject({ id: "a", state: "undelivered" });
    ledger.takenUp("b", 1);
    ledger.answer("b");
    expect(ledger.lastEnded()).toMatchObject({ id: "b", state: "answered" });
    expect(ledger.recent().map((r) => r.id)).toEqual(["a", "b"]);
  });

  it("answering every openForTurn(7) leaves a request assigned to turn 8 alone", () => {
    const { ledger } = setup();
    for (const id of ["a", "b", "c"]) ledger.queue(id);
    ledger.takenUp("a", 7);
    ledger.takenUp("b", 7);
    ledger.takenUp("c", 8);
    for (const r of ledger.openForTurn(7)) ledger.answer(r.id);
    expect(ledger.recent().map((r) => [r.id, r.state])).toEqual([
      ["a", "answered"],
      ["b", "answered"],
    ]);
    expect(ledger.inFlight().map((r) => [r.id, r.state, r.turn])).toEqual([["c", "taken-up", 8]]);
  });

  it("openForTurn lists only taken-up requests of that turn, oldest first", () => {
    const { ledger } = setup();
    for (const id of ["a", "b", "c"]) ledger.queue(id);
    ledger.takenUp("b", 7);
    ledger.takenUp("a", 7);
    ledger.delivered("c");
    expect(ledger.openForTurn(7).map((r) => r.id)).toEqual(["a", "b"]);
    expect(ledger.openForTurn(9)).toEqual([]);
  });
});

describe("RequestLedger: stopping following a request the agent has", () => {
  it("ends a taken-up request stopped-following, cancelling its window and keeping its turn", () => {
    const { ledger, seen, clock } = setup();
    ledger.queue("a");
    ledger.takenUp("a", 3);
    const window = handle();
    ledger.setWindow("a", window);
    clock.set(1_500);
    expect(ledger.stopFollowing("a")).toBe(true);
    expect(ledger.inFlight()).toEqual([]);
    expect(window.cancelled()).toBe(1);
    expect(ledger.lastEnded()).toMatchObject({ id: "a", state: "stopped-following", turn: 3 });
    expect(seen.at(-1)).toEqual({ id: "a", state: "stopped-following", at: 1_500 });
  });

  it("stops following a delivered request its adapter could not take back, with no turn", () => {
    const { ledger, seen } = setup();
    ledger.queue("d");
    ledger.delivered("d");
    expect(ledger.stopFollowing("d")).toBe(true);
    expect(ledger.inFlight()).toEqual([]);
    expect(ledger.lastEnded()).toMatchObject({ id: "d", state: "stopped-following", turn: null });
    expect(seen.at(-1)).toMatchObject({ id: "d", state: "stopped-following" });
  });

  it("refuses a queued request, which was never handed over, and an unknown id", () => {
    const { ledger } = setup();
    ledger.queue("q");
    expect(ledger.stopFollowing("q")).toBe(false);
    expect(ledger.stopFollowing("unknown")).toBe(false);
    expect(ledger.inFlight().map((r) => [r.id, r.state])).toEqual([["q", "queued"]]);
  });

  it("is terminal: a late answer or undeliver cannot rewrite it", () => {
    const { ledger } = setup();
    ledger.queue("a");
    ledger.takenUp("a", 1);
    ledger.stopFollowing("a");
    expect(ledger.answer("a")).toBe(false);
    expect(ledger.undeliver("a")).toBe(false);
    expect(ledger.stopFollowing("a")).toBe(false);
    expect(ledger.lastEnded()?.state).toBe("stopped-following");
  });
});

describe("RequestLedger: a request whose session went away mid-turn", () => {
  it("ends a taken-up request unfinished, keeping its turn, and refuses any later ending", () => {
    const { ledger } = setup();
    ledger.queue("a");
    ledger.takenUp("a", 2);
    expect(ledger.unfinish("a")).toBe(true);
    expect(ledger.inFlight()).toEqual([]);
    expect(ledger.lastEnded()).toMatchObject({ id: "a", state: "unfinished", turn: 2 });
    expect(ledger.answer("a")).toBe(false);
    expect(ledger.undeliver("a")).toBe(false);
  });

  it("refuses a request not taken up, which never reached the agent", () => {
    const { ledger } = setup();
    ledger.queue("q");
    ledger.queue("d");
    ledger.delivered("d");
    expect(ledger.unfinish("q")).toBe(false);
    expect(ledger.unfinish("d")).toBe(false);
    expect(ledger.inFlight().map((r) => r.state)).toEqual(["queued", "delivered"]);
  });
});

describe("RequestLedger: mostRecentlyTakenUp", () => {
  it("chooses the request taken up later in that turn, and none for an unrelated turn", () => {
    const { ledger } = setup();
    for (const id of ["a", "b", "c"]) ledger.queue(id);
    ledger.takenUp("b", 7);
    ledger.takenUp("a", 7);
    ledger.takenUp("c", 8);
    expect(ledger.mostRecentlyTakenUp(7)?.id).toBe("a");
    expect(ledger.mostRecentlyTakenUp(8)?.id).toBe("c");
    expect(ledger.mostRecentlyTakenUp(9)).toBeNull();
  });
});

describe("RequestLedger: bounded history", () => {
  it("keeps the newest 50 of 51 terminal records, oldest first", () => {
    const { ledger } = setup();
    for (let i = 0; i < 51; i += 1) {
      ledger.queue(`r${String(i)}`);
      ledger.undeliver(`r${String(i)}`);
    }
    const ids = ledger.recent().map((r) => r.id);
    expect(ids).toHaveLength(50);
    expect(ids[0]).toBe("r1");
    expect(ids[49]).toBe("r50");
    expect(ledger.lastEnded()?.id).toBe("r50");
  });

  it("honors a configured history limit", () => {
    const { ledger } = setup(2);
    for (const id of ["a", "b", "c"]) {
      ledger.queue(id);
      ledger.undeliver(id);
    }
    expect(ledger.recent().map((r) => r.id)).toEqual(["b", "c"]);
  });

  it("still rejects a duplicate id while it is within the bounded history", () => {
    const { ledger } = setup();
    for (let i = 0; i < 51; i += 1) {
      ledger.queue(`r${String(i)}`);
      ledger.undeliver(`r${String(i)}`);
    }
    expect(() => ledger.queue("r50")).toThrow(/already/);
    expect(() => ledger.queue("r1")).toThrow(/already/);
  });
});
