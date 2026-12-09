/**
 * Tests for the companion page's session decisions: whether a fresh page starts its call, defers
 * to another tab that holds it, takes it over on a reload's handover, closes when the other tab's
 * call ends, applies a detailed ending only to the page carrying that call, ends its own call when
 * the bridge restarted under it, and what leaving the page sends. One case per rule; expected
 * values follow the plan's rules for `PageSession`, which carry today's page behavior
 * (`HANDOVER_MS` of 3 000 ms, the duplicate tab's closing message) plus the new-run rule.
 *
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Task 16, `page-session.ts`)
 */
import { describe, expect, it } from "vitest";
import type { BridgeState } from "@agtvox/contracts";
import { HANDOVER_MS, PageSession } from "../../src/web/page-session.js";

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

/** A session on a hand-driven clock. */
function harness(): { session: PageSession; advance: (ms: number) => void } {
  let now = 1_000_000;
  const session = new PageSession({ now: () => now });
  return {
    session,
    advance: (ms) => {
      now += ms;
    },
  };
}

function localPage(): { session: PageSession; advance: (ms: number) => void } {
  const h = harness();
  expect(h.session.handle({ type: "loaded", remote: false, linkSpent: false })).toEqual([]);
  return h;
}

/** Input revisions advance deterministically; expected lifecycle effects remain explicit. */
const revisions = new WeakMap<PageSession, number>();
function nextRev(session: PageSession): number {
  const rev = (revisions.get(session) ?? 0) + 1;
  revisions.set(session, rev);
  return rev;
}

const CLOSE_MESSAGE = "The call ended in the other tab. You can close this tab.";

describe("PageSession on load", () => {
  it("waits for pickup when an unused phone link opens", () => {
    const { session } = harness();
    expect(session.handle({ type: "loaded", remote: true, linkSpent: false })).toEqual([]);
  });

  it("starts on opening an unused person-minted phone link", () => {
    const { session } = harness();
    expect(session.handle({ type: "loaded", remote: true, linkSpent: false, startOnOpen: true })).toEqual([{ kind: "start-phone-call" }]);
  });

  it("starts nothing on a remote-link page whose link is spent", () => {
    const { session } = harness();
    expect(session.handle({ type: "loaded", remote: true, linkSpent: true, startOnOpen: true })).toEqual([]);
  });
});

describe("PageSession first state on a local page", () => {
  it("defers to another tab when the first state shows a call", () => {
    const { session } = localPage();
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: LIVE })).toEqual([{ kind: "show-duplicate" }]);
  });

  it("treats a connecting or ending call as held elsewhere too", () => {
    for (const phase of ["connecting", "ending"] as const) {
      const { session } = localPage();
      expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: { ...IDLE, call: { phase, media: "laptop", placement: null } } })).toEqual([
        { kind: "show-duplicate" },
      ]);
    }
  });

  it("starts nothing on a first idle state with no placement", () => {
    const { session } = localPage();
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: IDLE })).toEqual([]);
  });

  it("decides only once: a later idle state starts nothing more", () => {
    const { session } = localPage();
    session.handle({ type: "state", rev: nextRev(session), run: "r1", state: IDLE });
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: IDLE })).toEqual([]);
  });

  it("does not call this page's own call a duplicate when the user started it before any state", () => {
    const { session } = localPage();
    expect(session.handle({ type: "local-call", phase: "connecting" })).toEqual([]);
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: LIVE })).toEqual([]);
  });
});

describe("PageSession with no state yet", () => {
  it("starts nothing when no state arrived in time", () => {
    const { session } = localPage();
    expect(session.handle({ type: "no-state-yet" })).toEqual([]);
  });

  it("is ignored once a state has decided", () => {
    const { session } = localPage();
    session.handle({ type: "state", rev: nextRev(session), run: "r1", state: LIVE });
    expect(session.handle({ type: "no-state-yet" })).toEqual([]);
  });

  it("starts once: a first state after it does not start again", () => {
    const { session } = localPage();
    session.handle({ type: "no-state-yet" });
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: IDLE })).toEqual([]);
  });
});

describe("PageSession while duplicate", () => {
  it("keeps a reloaded duplicate open when the old tab's ending broadcast precedes its idle handover", () => {
    const { session, advance } = localPage();
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: LIVE })).toEqual([{ kind: "show-duplicate" }]);
    advance(1_000);
    expect(session.handle({ type: "call-ended", by: "page" })).toEqual([]);
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: IDLE })).toEqual([{ kind: "leave-duplicate" }]);
  });

  it("leaves duplicate without starting on a handover within the window (a reload)", () => {
    const { session, advance } = localPage();
    session.handle({ type: "state", rev: nextRev(session), run: "r1", state: LIVE });
    advance(1_000);
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: IDLE })).toEqual([{ kind: "leave-duplicate" }]);
  });

  it("closes the tab when the other tab's call ends after the handover window", () => {
    const { session, advance } = localPage();
    session.handle({ type: "state", rev: nextRev(session), run: "r1", state: LIVE });
    advance(3_000);
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: IDLE })).toEqual([
      { kind: "leave-duplicate" },
      { kind: "close-tab", message: CLOSE_MESSAGE },
    ]);
  });

  it("keeps Start call available when the other tab's setup is cancelled after the handover window", () => {
    const { session, advance } = localPage();
    const connecting: BridgeState = { ...IDLE, call: { phase: "connecting", media: "laptop", placement: null } };
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: connecting })).toEqual([{ kind: "show-duplicate" }]);
    advance(HANDOVER_MS + 1);
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: IDLE })).toEqual([{ kind: "leave-duplicate" }]);
  });

  it("closes after the window if the other tab's connecting call became live", () => {
    const { session, advance } = localPage();
    const connecting: BridgeState = { ...LIVE, call: { ...LIVE.call, phase: "connecting" } };
    session.handle({ type: "state", rev: nextRev(session), run: "r1", state: connecting });
    session.handle({ type: "state", rev: nextRev(session), run: "r1", state: LIVE });
    advance(HANDOVER_MS + 1);
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: IDLE })).toEqual([
      { kind: "leave-duplicate" },
      { kind: "close-tab", message: CLOSE_MESSAGE },
    ]);
  });

  it("stays duplicate while the other tab's call is still up", () => {
    const { session, advance } = localPage();
    session.handle({ type: "state", rev: nextRev(session), run: "r1", state: LIVE });
    advance(10_000);
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: { ...LIVE, muted: true } })).toEqual([]);
  });

  it("honors a custom handover window", () => {
    let now = 0;
    const session = new PageSession({ now: () => now, handoverMs: 500 });
    session.handle({ type: "loaded", remote: false, linkSpent: false });
    session.handle({ type: "state", rev: nextRev(session), run: "r1", state: LIVE });
    now = 500;
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: IDLE })).toContainEqual({ kind: "close-tab", message: CLOSE_MESSAGE });
  });
});

describe("PageSession across a bridge restart (a new run)", () => {
  it("ends the local call when a state from a new run arrives while it is live", () => {
    const { session } = localPage();
    session.handle({ type: "state", rev: nextRev(session), run: "r1", state: IDLE });
    session.handle({ type: "local-call", phase: "live" });
    session.handle({ type: "state", rev: nextRev(session), run: "r1", state: LIVE });
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r2", state: IDLE })).toEqual([
      { kind: "end-local-call", why: "bridge-restarted" },
    ]);
  });

  it("ends a call that is still connecting too", () => {
    const { session } = localPage();
    session.handle({ type: "state", rev: nextRev(session), run: "r1", state: IDLE });
    session.handle({ type: "local-call", phase: "connecting" });
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r2", state: IDLE })).toEqual([
      { kind: "end-local-call", why: "bridge-restarted" },
    ]);
  });

  it("does nothing on a new run while the local call is idle", () => {
    const { session } = localPage();
    session.handle({ type: "state", rev: nextRev(session), run: "r1", state: IDLE });
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r2", state: IDLE })).toEqual([]);
  });

  it("does nothing while the run stays the same", () => {
    const { session } = localPage();
    session.handle({ type: "state", rev: nextRev(session), run: "r1", state: IDLE });
    session.handle({ type: "local-call", phase: "live" });
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: LIVE })).toEqual([]);
  });
});

describe("PageSession on pagehide", () => {
  it("sends a hang-up while the local call is connecting or live", () => {
    for (const phase of ["connecting", "live"] as const) {
      const { session } = localPage();
      session.handle({ type: "local-call", phase });
      expect(session.handle({ type: "pagehide" })).toEqual([{ kind: "send-hang-up" }]);
    }
  });

  it("sends nothing from a remote-link page, which has no bridge to tell", () => {
    const { session } = harness();
    session.handle({ type: "loaded", remote: true, linkSpent: false });
    session.handle({ type: "local-call", phase: "live" });
    expect(session.handle({ type: "pagehide" })).toEqual([]);
  });

  it("sends nothing while the local call is idle", () => {
    const { session } = localPage();
    expect(session.handle({ type: "pagehide" })).toEqual([]);
    session.handle({ type: "local-call", phase: "live" });
    session.handle({ type: "local-call", phase: "idle" });
    expect(session.handle({ type: "pagehide" })).toEqual([]);
  });
});

/**
 * A call placed from a session (`call.placement` waiting in the bridge's state) is started by a
 * page that sees it, so pressing Call needs no press on the page.
 */
describe("PageSession and a call placed from a session", () => {
  const placed = (id: string, status: "waiting" | "lapsed" = "waiting"): BridgeState => ({
    ...IDLE,
    call: { phase: "idle", media: null, placement: { id, status } },
  });

  it("keeps media idle when the page's first state shows a ring", () => {
    const { session } = localPage();
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: placed("call-1") })).toEqual([]);
  });

  it("waits for Call when a ring arrives on an open page", () => {
    const { session } = localPage();
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: IDLE })).toEqual([]);
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: placed("call-1") })).toEqual([]);
  });

  it.each([false, true])("starts a direct Call once, with an existing page: %s", (open) => {
    const { session } = localPage();
    if (open) session.handle({ type: "state", rev: nextRev(session), run: "r1", state: IDLE });
    const state: BridgeState = {
      ...IDLE,
      call: { ...IDLE.call, placement: { id: "direct-call", status: "waiting", startOnArrival: true } },
    };
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state }))
      .toEqual([{ kind: "start-placed-call", id: "direct-call" }]);
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state })).toEqual([]);
  });

  it("does not dial on repeated or replacement rings", () => {
    const { session } = localPage();
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: placed("call-1") })).toEqual([]);
    session.handle({ type: "local-call", phase: "connecting" });
    session.handle({ type: "local-call", phase: "idle" });
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: placed("call-1") })).toEqual([]);
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: placed("call-2") })).toEqual([]);
  });

  it("does not start a placement while its own call is up", () => {
    const { session } = localPage();
    session.handle({ type: "local-call", phase: "live" });
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: placed("call-1") })).toEqual([]);
  });

  it("starts nothing for a lapsed placement", () => {
    const { session } = localPage();
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: placed("call-1", "lapsed") })).toEqual([]);
  });

  it("lets a deferring tab offer pickup once the other call ends", () => {
    const { session, advance } = localPage();
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: LIVE })).toEqual([{ kind: "show-duplicate" }]);
    advance(10_000);
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: placed("call-1") })).toEqual([
      { kind: "leave-duplicate" },
    ]);
  });

  it("never starts a placement on a remote-link page, which has no bridge state", () => {
    const { session } = harness();
    session.handle({ type: "loaded", remote: true, linkSpent: true });
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: placed("call-1") })).toEqual([]);
  });
});

describe("PageSession with a placement in the first state", () => {
  it("waits for Call across repeated ring snapshots", () => {
    const { session } = localPage();
    const placed: BridgeState = { ...IDLE, call: { phase: "idle", media: null, placement: { id: "call-1", status: "waiting" } } };
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: placed })).toEqual([]);
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: placed })).toEqual([]);
  });
});

/** Bridge-confirmed endings apply to the device carrying audio, on either transport. */
describe("PageSession and bridge-confirmed call endings", () => {
  const dropped: BridgeState = { ...IDLE, call: { ...IDLE.call, dropped: "connection-lost" } };

  it("returns an ending broadcast only for the page carrying the acknowledged call", () => {
    const { session } = localPage();
    session.handle({ type: "state", rev: nextRev(session), run: "r1", state: IDLE });
    session.handle({ type: "local-call", phase: "live" });
    session.handle({ type: "state", rev: nextRev(session), run: "r1", state: LIVE });
    expect(session.handle({ type: "call-ended", by: "terminal" })).toEqual([{ kind: "call-ended", by: "terminal" }]);
  });

  it("applies a phone handover broadcast after acknowledged laptop media was lost", () => {
    const { session } = localPage();
    session.handle({ type: "state", rev: nextRev(session), run: "r1", state: IDLE });
    session.handle({ type: "local-call", phase: "live" });
    session.handle({ type: "state", rev: nextRev(session), run: "r1", state: LIVE });
    session.handle({ type: "media-dropped", reason: "connection-lost" });
    session.handle({ type: "local-call", phase: "idle" });
    expect(session.handle({ type: "call-ended", by: "moved-to-phone" })).toEqual([
      { kind: "call-ended", by: "moved-to-phone" },
    ]);
  });

  for (const remote of [false, true]) {
    function running(): PageSession {
      const { session } = harness();
      session.handle({ type: "loaded", remote, linkSpent: false });
      session.handle({ type: "local-call", phase: "live" });
      session.handle({ type: "state", rev: nextRev(session), run: "r1", state: LIVE });
      return session;
    }

    it(`releases media on a bridge-reported drop before showing an ended page (remote=${String(remote)})`, () => {
      const session = running();
      expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: dropped })).toEqual([
        { kind: "release-call", dropped: "connection-lost" },
      ]);
    });

    it(`releases laptop media or begins a phone close while the bridge is ending (remote=${String(remote)})`, () => {
      const session = running();
      expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: { ...LIVE, call: { ...LIVE.call, phase: "ending" } } })).toEqual([
        remote ? { kind: "end-call" } : { kind: "release-call", dropped: null },
      ]);
    });

    it(`releases an ended call without a drop if its intermediate ending state was not delivered (remote=${String(remote)})`, () => {
      const session = running();
      expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: IDLE })).toEqual([
        { kind: "release-call", dropped: null },
      ]);
    });

    it(`forgets a copied drop when the bridge clears its notice (remote=${String(remote)})`, () => {
      const session = running();
      session.handle({ type: "state", rev: nextRev(session), run: "r1", state: dropped });
      session.handle({ type: "local-call", phase: "idle" });
      expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: IDLE })).toEqual([{ kind: "clear-call-drop" }]);
      expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: IDLE })).toEqual([]);
    });
  }

  it("does not treat a fresh local page as the owner of an earlier dropped call", () => {
    const { session } = localPage();
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: dropped })).toEqual([]);
  });

  it("does not end a new connecting attempt because an earlier drop is still in state", () => {
    const { session } = localPage();
    session.handle({ type: "state", rev: nextRev(session), run: "r1", state: dropped });
    session.handle({ type: "local-call", phase: "connecting" });
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: dropped })).toEqual([]);
  });

  it("keeps preparing a local offer when another tab's connecting call returns to idle", () => {
    const { session } = localPage();
    session.handle({ type: "state", rev: nextRev(session), run: "r1", state: IDLE });
    session.handle({ type: "local-call", phase: "connecting" });
    const otherSetup: BridgeState = { ...LIVE, call: { ...LIVE.call, phase: "connecting" } };
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: otherSetup })).toEqual([]);
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: IDLE })).toEqual([]);
  });

  it.each([false, true])("releases a call that drops before session.started (drop before ack: %s)", (dropBeforeAck) => {
    const { session } = localPage();
    session.handle({ type: "state", rev: nextRev(session), run: "r1", state: IDLE });
    session.handle({ type: "local-call", phase: "connecting" });
    session.handle({ type: "state", rev: nextRev(session), run: "r1", state: LIVE });
    const receiveDrop = () => session.handle({ type: "state", rev: nextRev(session), run: "r1", state: dropped });
    const acknowledge = (state: BridgeState) => session.handle({ type: "local-start-acknowledged", state });
    expect(dropBeforeAck ? receiveDrop() : acknowledge(LIVE)).toEqual([]);
    expect(dropBeforeAck ? acknowledge(dropped) : receiveDrop()).toEqual([
      { kind: "release-call", dropped: "connection-lost" },
    ]);
  });

  it("clears the prior drop when an incoming ring can be shown", () => {
    const { session } = localPage();
    session.handle({ type: "local-call", phase: "live" });
    session.handle({ type: "state", rev: nextRev(session), run: "r1", state: LIVE });
    session.handle({ type: "state", rev: nextRev(session), run: "r1", state: dropped });
    session.handle({ type: "local-call", phase: "idle" });
    const placed: BridgeState = { ...IDLE, call: { ...IDLE.call, placement: { id: "next-call", status: "waiting" } } };
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: placed })).toEqual([
      { kind: "clear-call-drop" },
    ]);
  });
});

/** The media plane may close before the phone can observe the user's successful hang-up. */
describe("PageSession and a media ending before the next phone poll", () => {
  function remote(): PageSession {
    const { session } = harness();
    session.handle({ type: "loaded", remote: true, linkSpent: false });
    session.handle({ type: "local-call", phase: "live" });
    session.handle({ type: "state", rev: nextRev(session), run: "r1", state: LIVE });
    return session;
  }

  it("defers the phone's loss classification until after immediate media cleanup", () => {
    const session = remote();
    expect(session.handle({ type: "media-dropped", reason: "connection-lost" })).toEqual([]);
    expect(session.handle({ type: "local-call", phase: "idle" })).toEqual([
      { kind: "finish-call", fallback: "connection-lost" },
    ]);
  });

  it("classifies a final intentional bridge ending as ordinary, with no drop notice", () => {
    const session = remote();
    session.handle({ type: "media-dropped", reason: "connection-lost" });
    session.handle({ type: "local-call", phase: "idle" });
    expect(session.handle({ type: "final-call-state", state: IDLE, fallback: "connection-lost" })).toEqual([
      { kind: "clear-call-drop" }, { kind: "close-tab", message: "You can close this tab." },
    ]);
  });

  it("uses the final bridge reason for a genuine drop instead of the tentative media reason", () => {
    const session = remote();
    const ended: BridgeState = { ...IDLE, call: { ...IDLE.call, dropped: "expired" } };
    expect(session.handle({ type: "final-call-state", state: ended, fallback: "connection-lost" })).toEqual([
      { kind: "release-call", dropped: "expired" },
    ]);
  });

  it("keeps the genuine media-loss fallback when the bounded final read is unavailable", () => {
    const session = remote();
    expect(session.handle({ type: "final-call-state", state: null, fallback: "connection-lost" })).toEqual([
      { kind: "release-call", dropped: "connection-lost" },
    ]);
  });

  it("does not retain a tentative reason into a new explicit media attempt", () => {
    const session = remote();
    session.handle({ type: "media-dropped", reason: "connection-lost" });
    session.handle({ type: "local-call", phase: "connecting" });
    expect(session.handle({ type: "local-call", phase: "idle" })).toEqual([]);
  });
});


it("keeps a media-loss fallback when a nonterminal state cannot establish an ending", () => {
  const { session } = harness();
  session.handle({ type: "loaded", remote: true, linkSpent: false });
  expect(session.handle({ type: "final-call-state", state: LIVE, fallback: "connection-lost" })).toEqual([
    { kind: "release-call", dropped: "connection-lost" },
  ]);
});

/**
 * A stale `?autostart=1` URL (an old bookmark, or a page another site opened) must not start a
 * call: a local page starts one only for a placement the bridge is waiting on. The loaded input
 * is built loosely here so the test also drives code that still reads the retired field.
 */
describe("PageSession ignores a stale autostart request on a local page", () => {
  function staleAutostartPage(): PageSession {
    const { session } = harness();
    const staleLoaded = { type: "loaded", autostart: true, remote: false, linkSpent: false } as const;
    expect(session.handle(staleLoaded as Parameters<PageSession["handle"]>[0])).toEqual([]);
    return session;
  }

  it("starts nothing on a first idle state with no placement", () => {
    const session = staleAutostartPage();
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: IDLE })).toEqual([]);
  });

  it("starts nothing when no state arrived in time", () => {
    const session = staleAutostartPage();
    expect(session.handle({ type: "no-state-yet" })).toEqual([]);
  });

  it("starts nothing on a reload's handover", () => {
    const { session, advance } = harness();
    session.handle({ type: "loaded", autostart: true, remote: false, linkSpent: false } as Parameters<PageSession["handle"]>[0]);
    session.handle({ type: "state", rev: nextRev(session), run: "r1", state: LIVE });
    advance(1_000);
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: IDLE })).toEqual([{ kind: "leave-duplicate" }]);
  });

  it("waits for pickup even with a stale autostart option", () => {
    const session = staleAutostartPage();
    const placed: BridgeState = { ...IDLE, call: { phase: "idle", media: null, placement: { id: "call-1", status: "waiting" } } };
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: placed })).toEqual([]);
    expect(session.handle({ type: "state", rev: nextRev(session), run: "r1", state: placed })).toEqual([]);
  });
});
