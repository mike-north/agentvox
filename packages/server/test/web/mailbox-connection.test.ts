/**
 * Tests for the phone's connection to the bridge through the mailbox: it follows the bridge's
 * sealed `{ run, rev, state, acks }` the way the laptop page's socket follows `state` envelopes,
 * and states what the phone wants in its sealed `{ seq, muted, call }` object, settling each
 * command from the ack that answers its `seq`.
 *
 * The mailbox is a map of objects behind a fake `fetch`, and time is a manual clock, so polls and
 * the staleness window are exact. Expected values come from the plan's step 5 and the surface
 * contract's cycle, not from the implementation.
 *
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md ("Step 5: the phone on the mailbox transport")
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("The cycle every surface follows")
 * @see ../../../../docs/superpowers/specs/2026-12-09-phone-rejoin-design.md
 */
import type { BridgeState } from "@agtvox/contracts";
import { describe, expect, it, vi } from "vitest";
import { openDesiredState, sealMailboxState, type DesiredState, type MailboxState } from "../../src/mailbox/call-objects.js";
import { seal } from "../../src/mailbox/crypto.js";
import { statusAad, type CallRoutes } from "../../src/mailbox/link.js";
import type { LinkState } from "../../src/web/bridge-connection.js";
import { MuteControl, muteSyncFailureKind } from "../../src/web/mute-control.js";
import { MailboxConnection, STATUS_POLL_MS, STATUS_STALE_MS } from "../../src/web/mailbox-connection.js";

/** The accepted call's channel, as the claimant answer delivers it. */
const CALL: CallRoutes = {
  id: "mailbox-1",
  callKey: new Uint8Array(32).fill(4),
  statusGetUrl: "https://bucket.example/calls/m1/status?sig=status",
  controlPutUrl: "https://bucket.example/calls/m1/control?sig=control",
  mediaPutUrl: "https://bucket.example/calls/m1/media?sig=media",
};

/** The link key of the same mailbox, which every holder of the link has. */
const LINK_KEY = new Uint8Array(32).fill(5);

const LIVE: BridgeState = {
  call: { phase: "live", media: "phone", placement: null },
  muted: false,
  session: null,
  agent: { requests: [], lastEnded: null },
  permission: null,
  features: { remoteLinks: true, voice: { missing: [] } },
};

/** A manual clock: timers run only when the test advances it. */
function manualClock(): {
  setTimer: (fn: () => void, ms: number) => () => void;
  advance: (ms: number) => void;
} {
  let now = 0;
  let timers: { fn: () => void; at: number }[] = [];
  return {
    setTimer: (fn, ms) => {
      const timer = { fn, at: now + ms };
      timers.push(timer);
      return () => {
        timers = timers.filter((t) => t !== timer);
      };
    },
    advance: (ms) => {
      now += ms;
      const due = timers.filter((t) => t.at <= now);
      timers = timers.filter((t) => t.at > now);
      for (const t of due) t.fn();
    },
  };
}

/** The mailbox's two call-time objects behind a fake `fetch`, recording every request. */
function fakeMailbox(): {
  fetchFn: typeof fetch;
  requests: { method: string; url: string }[];
  /** Writes the bridge's object as the bridge would (fresh nonce each time). */
  writeState: (object: MailboxState) => Promise<void>;
  /** Puts raw bytes in the status slot. */
  writeRaw: (body: Uint8Array) => void;
  /** The phone's last desired state, opened as the bridge would; null before any write. */
  desired: () => Promise<DesiredState | null>;
  /** Makes the next control PUTs answer `status` (e.g. 403); null restores 200. */
  failPuts: (status: number | null) => void;
} {
  let status: Uint8Array | null = null;
  let control: Uint8Array | null = null;
  let putStatus: number | null = null;
  const requests: { method: string; url: string }[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    requests.push({ method, url });
    if (method === "PUT" && (url === CALL.controlPutUrl || url === `${CALL.controlPutUrl}2`)) {
      if (putStatus !== null) return new Response(null, { status: putStatus });
      control = new Uint8Array(await new Response(init?.body).arrayBuffer());
      return new Response(null, { status: 200 });
    }
    if (method === "GET" && (url === CALL.statusGetUrl || url === `${CALL.statusGetUrl}2`)) {
      return status === null ? new Response(null, { status: 404 }) : new Response(status.slice(), { status: 200 });
    }
    return new Response(null, { status: 400 });
  }) as typeof fetch;
  return {
    fetchFn,
    requests,
    writeState: async (object) => {
      status = await sealMailboxState(CALL.callKey, CALL.id, object);
    },
    writeRaw: (body) => {
      status = body;
    },
    desired: async () => (control === null ? null : openDesiredState(CALL.callKey, CALL.id, control)),
    failPuts: (s) => {
      putStatus = s;
    },
  };
}

/** A started connection over a fake mailbox and a manual clock, recording what it reported. */
function connected(): {
  connection: MailboxConnection;
  mailbox: ReturnType<typeof fakeMailbox>;
  clock: ReturnType<typeof manualClock>;
  states: { state: BridgeState; rev: number; run: string }[];
  links: LinkState[];
  /** Advances one poll interval and waits until that poll has been handled. */
  poll: () => Promise<void>;
} {
  const mailbox = fakeMailbox();
  const clock = manualClock();
  const states: { state: BridgeState; rev: number; run: string }[] = [];
  const links: LinkState[] = [];
  const connection = new MailboxConnection({
    call: CALL,
    onState: (state, rev, run) => {
      states.push({ state, rev, run });
    },
    onLink: (link) => {
      links.push(link);
    },
    fetchFn: mailbox.fetchFn,
    setTimer: clock.setTimer,
  });
  const gets = (): number => mailbox.requests.filter((r) => r.method === "GET").length;
  const poll = async (): Promise<void> => {
    const before = gets();
    clock.advance(STATUS_POLL_MS);
    await vi.waitFor(() => {
      expect(gets()).toBe(before + 1);
    });
    await connection.settled();
  };
  return { connection, mailbox, clock, states, links, poll };
}

/** The bridge's object at `rev` of run `run`, with `acks`. */
function object(rev: number, acks: MailboxState["acks"] = [], run = "r_1", state: BridgeState = LIVE): MailboxState {
  return { run, rev, state, acks };
}

describe("following the bridge's state", () => {
  it("switches both routes and acknowledges delivery on a heartbeat at the same state revision", async () => {
    const h = connected();
    try {
      await h.mailbox.writeState(object(1));
      h.connection.start();
      await h.connection.settled();
      const status = `${CALL.statusGetUrl}2`;
      const control = `${CALL.controlPutUrl}2`;
      const page = "https://bucket.example/calls/m1/index.html";
      const routes = { status, control, media: CALL.mediaPutUrl, rejoin: page, rejoinAnswer: page,
        page, expiresAt: Date.UTC(2099, 0, 1), revision: 2 };
      await h.mailbox.writeState({ ...object(1), routes });
      await h.poll();
      await h.poll();
      expect(h.mailbox.requests).toContainEqual({ method: "PUT", url: control });
      expect(h.mailbox.requests.at(-1)).toEqual({ method: "GET", url: status });
      expect(await h.mailbox.desired()).toMatchObject({ routesRevision: 2 });
      expect(h.states).toHaveLength(1);
    } finally {
      h.connection.stop();
    }
  });
  it("reads connecting, then reports the first state and reads open", async () => {
    const h = connected();
    await h.mailbox.writeState(object(3));
    h.connection.start();
    await vi.waitFor(() => {
      expect(h.states).toEqual([{ state: LIVE, rev: 3, run: "r_1" }]);
    });
    expect(h.links).toEqual(["connecting", "open"]);
    expect(h.mailbox.requests[0]).toEqual({ method: "GET", url: CALL.statusGetUrl });
  });

  it("polls every few seconds, reporting a newer revision and ignoring an older straggler", async () => {
    const h = connected();
    await h.mailbox.writeState(object(3));
    h.connection.start();
    await vi.waitFor(() => {
      expect(h.states).toHaveLength(1);
    });
    await h.mailbox.writeState(object(5, [], "r_1", { ...LIVE, muted: true }));
    await h.poll();
    await h.mailbox.writeState(object(4));
    await h.poll();
    expect(h.states.map((s) => s.rev)).toEqual([3, 5]);
    expect(h.states[1]?.state.muted).toBe(true);
  });

  it("stays connecting while nothing is written yet, and ignores an object that does not open", async () => {
    const h = connected();
    h.connection.start();
    await h.connection.settled();
    h.mailbox.writeRaw(await seal(CALL.callKey, `${CALL.id}/answer`, JSON.stringify(object(1))));
    await h.poll();
    h.mailbox.writeRaw(await seal(CALL.callKey, statusAad(CALL.id), JSON.stringify({ seq: 1, status: {} })));
    await h.poll();
    expect(h.states).toEqual([]);
    expect(h.links).toEqual(["connecting"]);
  });

  it("ignores a status sealed under the link key: only the call key, which only the accepted phone holds, opens it", async () => {
    const h = connected();
    h.connection.start();
    await h.connection.settled();
    h.mailbox.writeRaw(await sealMailboxState(LINK_KEY, CALL.id, object(1)));
    await h.poll();
    expect(h.states).toEqual([]);
    expect(h.links).toEqual(["connecting"]);
  });

  it("reads open while the bridge keeps rewriting, and lost once the object stops changing", async () => {
    const h = connected();
    await h.mailbox.writeState(object(3));
    h.connection.start();
    await vi.waitFor(() => {
      expect(h.links).toEqual(["connecting", "open"]);
    });
    // Heartbeat rewrites of the same revision: fresh bytes, no new state.
    for (let elapsed = 0; elapsed < 2 * STATUS_STALE_MS; elapsed += STATUS_POLL_MS) {
      await h.mailbox.writeState(object(3));
      await h.poll();
    }
    expect(h.links).toEqual(["connecting", "open"]);
    expect(h.states).toHaveLength(1);
    // No more writes: the same bytes on every poll.
    for (let elapsed = 0; elapsed <= STATUS_STALE_MS; elapsed += STATUS_POLL_MS) await h.poll();
    expect(h.links).toEqual(["connecting", "open", "lost"]);
    await h.mailbox.writeState(object(3));
    await h.poll();
    expect(h.links).toEqual(["connecting", "open", "lost", "open"]);
  });

  it("reads lost when the bridge writes nothing at all for the staleness window", async () => {
    const h = connected();
    h.connection.start();
    await h.connection.settled();
    for (let elapsed = 0; elapsed <= STATUS_STALE_MS; elapsed += STATUS_POLL_MS) await h.poll();
    expect(h.links).toEqual(["connecting", "lost"]);
    expect(h.states).toEqual([]);
  });

  it("marks the link lost at the freshness deadline even between polls", async () => {
    const h = connected();
    await h.mailbox.writeState(object(3));
    h.connection.start();
    await h.connection.settled();

    // A late poll shifts the poll schedule past the freshness deadline.
    h.clock.advance(1);
    for (let elapsed = STATUS_POLL_MS; elapsed < STATUS_STALE_MS; elapsed += STATUS_POLL_MS) await h.poll();
    h.clock.advance(STATUS_POLL_MS - 2);
    expect(h.links).toEqual(["connecting", "open"]);
    h.clock.advance(1);
    expect(h.links).toEqual(["connecting", "open", "lost"]);
    h.connection.stop();
  });

  it("does not extend freshness when an authenticated older revision arrives", async () => {
    const h = connected();
    await h.mailbox.writeState(object(5));
    h.connection.start();
    await h.connection.settled();

    await h.mailbox.writeState(object(4));
    for (let elapsed = 0; elapsed < STATUS_STALE_MS; elapsed += STATUS_POLL_MS) await h.poll();
    expect(h.states.map((state) => state.rev)).toEqual([5]);
    expect(h.links).toEqual(["connecting", "open", "lost"]);
    h.connection.stop();
  });

  it("bug: a stalled live status body marks the link lost by the freshness deadline and polling recovers", async () => {
    const clock = manualClock();
    const initial = await sealMailboxState(CALL.callKey, CALL.id, object(1));
    const recovered = await sealMailboxState(CALL.callKey, CALL.id, object(2));
    const links: LinkState[] = [];
    const revisions: number[] = [];
    let gets = 0;
    let stalledReadAborted = false;
    const fetchFn: typeof fetch = (_input, init) => {
      gets += 1;
      if (gets === 1) return Promise.resolve(new Response(initial.slice(), { status: 200 }));
      if (gets === 2) {
        const stalledBody = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener("abort", () => {
              stalledReadAborted = true;
              controller.error(new DOMException("The status read was aborted.", "AbortError"));
            });
          },
        });
        return Promise.resolve(new Response(stalledBody, { status: 200 }));
      }
      return Promise.resolve(new Response(recovered.slice(), { status: 200 }));
    };
    const connection = new MailboxConnection({
      call: CALL,
      onState: (_state, rev) => revisions.push(rev),
      onLink: (link) => links.push(link),
      fetchFn,
      setTimer: clock.setTimer,
    });

    connection.start();
    await connection.settled();
    expect(links).toEqual(["connecting", "open"]);

    clock.advance(STATUS_POLL_MS);
    await vi.waitFor(() => {
      expect(gets).toBe(2);
    });
    clock.advance(STATUS_STALE_MS - STATUS_POLL_MS);
    await vi.waitFor(() => {
      expect(links).toEqual(["connecting", "open", "lost"]);
    });
    expect(stalledReadAborted).toBe(true);
    await connection.settled();

    clock.advance(STATUS_POLL_MS);
    await connection.settled();
    expect(revisions).toEqual([1, 2]);
    expect(links).toEqual(["connecting", "open", "lost", "open"]);
  });

  it("stops polling once stopped", async () => {
    const h = connected();
    h.connection.start();
    await h.connection.settled();
    h.connection.stop();
    const requests = h.mailbox.requests.length;
    h.clock.advance(10 * STATUS_POLL_MS);
    await h.connection.settled();
    expect(h.mailbox.requests).toHaveLength(requests);
    expect(h.links).toEqual(["connecting"]);
  });
});

describe("stating what the phone wants", () => {
  it("writes call.setMuted as the sealed desired state, and settles from the ack for its seq", async () => {
    const h = connected();
    await h.mailbox.writeState(object(3));
    h.connection.start();
    const outcome = h.connection.send("call.setMuted", { muted: true });
    await vi.waitFor(async () => {
      expect(await h.mailbox.desired()).toEqual({ seq: 1, muted: true, call: "up", microphoneLost: false });
    });
    expect(h.mailbox.requests.find((r) => r.method === "PUT")?.url).toBe(CALL.controlPutUrl);
    let settled = false;
    void outcome.then(() => (settled = true));
    await h.poll();
    expect(settled).toBe(false);

    await h.mailbox.writeState(object(4, [{ seq: 1, rev: 4, outcomes: [{ name: "call.setMuted", answer: { type: "ack", commandId: "phone-1-mute", rev: 4 } }] }]));
    await h.poll();
    await expect(outcome).resolves.toEqual({ ok: true, rev: 4, result: undefined });
  });

  it("writes call.reportMicrophone as microphoneLost in the desired state, keeping the mute", async () => {
    const h = connected();
    h.connection.start();
    void h.connection.send("call.setMuted", { muted: true });
    const lost = h.connection.send("call.reportMicrophone", { lost: true });
    await vi.waitFor(async () => {
      expect(await h.mailbox.desired()).toEqual({ seq: 2, muted: true, call: "up", microphoneLost: true });
    });
    await h.mailbox.writeState(
      object(6, [
        { seq: 2, rev: 6, outcomes: [{ name: "call.reportMicrophone", answer: { type: "ack", commandId: "phone-2-microphone", rev: 6 } }] },
      ]),
    );
    await h.poll();
    await expect(lost).resolves.toEqual({ ok: true, rev: 6, result: undefined });
    void h.connection.send("call.reportMicrophone", { lost: false });
    await vi.waitFor(async () => {
      expect(await h.mailbox.desired()).toEqual({ seq: 3, muted: true, call: "up", microphoneLost: false });
    });
  });

  it("settles an earlier statement from the ack of a later one that superseded it", async () => {
    const h = connected();
    h.connection.start();
    const mute = h.connection.send("call.setMuted", { muted: true });
    const unmute = h.connection.send("call.setMuted", { muted: false });
    await vi.waitFor(async () => {
      expect(await h.mailbox.desired()).toEqual({ seq: 2, muted: false, call: "up", microphoneLost: false });
    });
    // The bridge read only the second object: it changed nothing, so it derived no command.
    await h.mailbox.writeState(object(6, [{ seq: 2, rev: 6, outcomes: [] }]));
    await h.poll();
    await expect(mute).resolves.toEqual({ ok: true, rev: 6, result: undefined });
    await expect(unmute).resolves.toEqual({ ok: true, rev: 6, result: undefined });
  });

  it("carries both a mute and a hang-up pressed before any ack in the final object", async () => {
    const h = connected();
    h.connection.start();
    void h.connection.send("call.setMuted", { muted: true });
    void h.connection.send("call.hangUp", {});
    await vi.waitFor(async () => {
      expect(await h.mailbox.desired()).toEqual({ seq: 2, muted: true, call: "ended", microphoneLost: false });
    });
  });

  it("settles a command the bridge rejected with the bridge's reason", async () => {
    const h = connected();
    h.connection.start();
    const hangUp = h.connection.send("call.hangUp", {});
    await vi.waitFor(async () => {
      expect(await h.mailbox.desired()).toMatchObject({ seq: 1, call: "ended" });
    });
    await h.mailbox.writeState(
      object(2, [
        {
          seq: 1,
          rev: 2,
          outcomes: [
            {
              name: "call.hangUp",
              answer: { type: "rejected", commandId: "phone-1-hang-up", reason: "failed", message: "The session would not close." },
            },
          ],
        },
      ]),
    );
    await h.poll();
    await expect(hangUp).resolves.toEqual({ ok: false, reason: "failed", message: "The session would not close." });
  });

  describe("bug: a phone whose call is over has a mute press that no ack will ever answer", () => {
    const OVER: BridgeState = { ...LIVE, call: { phase: "idle", media: null, placement: null } };

    it("settles an unanswered mute not-allowed-now once this run shows the call idle", async () => {
      const h = connected();
      await h.mailbox.writeState(object(1));
      h.connection.start();
      await h.connection.settled();
      const muted = h.connection.send("call.setMuted", { muted: true });
      await vi.waitFor(async () => {
        expect(await h.mailbox.desired()).toMatchObject({ seq: 1, muted: true });
      });
      await h.mailbox.writeState(object(2, [], "r_1", OVER));
      await h.poll();
      await expect(muted).resolves.toMatchObject({ ok: false, reason: "not-allowed-now" });
    });

    it("applies an unanswered hang-up at the final revision, and refuses a microphone report", async () => {
      const h = connected();
      await h.mailbox.writeState(object(1));
      h.connection.start();
      await h.connection.settled();
      const hangUp = h.connection.send("call.hangUp", {});
      const report = h.connection.send("call.reportMicrophone", { lost: true });
      await vi.waitFor(async () => {
        expect(await h.mailbox.desired()).toMatchObject({ seq: 2 });
      });
      await h.mailbox.writeState(object(5, [], "r_1", OVER));
      await h.poll();
      await expect(hangUp).resolves.toMatchObject({ ok: true, rev: 5 });
      await expect(report).resolves.toMatchObject({ ok: false, reason: "not-allowed-now" });
    });

    it("a statement pending while the call is ending is not settled locally: the bridge still answers it", async () => {
      const h = connected();
      await h.mailbox.writeState(object(1));
      h.connection.start();
      await h.connection.settled();
      let outcome: unknown = null;
      void h.connection.send("call.setMuted", { muted: true }).then((o) => {
        outcome = o;
      });
      await vi.waitFor(async () => {
        expect(await h.mailbox.desired()).toMatchObject({ seq: 1 });
      });
      await h.mailbox.writeState(object(2, [], "r_1", { ...OVER, call: { ...OVER.call, phase: "ending" } }));
      await h.poll();
      expect(outcome).toBeNull();
      // The ack the bridge writes while ending settles it; so does the final idle object after.
      await h.mailbox.writeState(object(3, [{ seq: 1, rev: 3, outcomes: [] }], "r_1", { ...OVER, call: { ...OVER.call, phase: "ending" } }));
      await h.poll();
      expect(outcome).toMatchObject({ ok: true, rev: 3 });
    });

    it("a statement pending while ending settles once the final idle object arrives", async () => {
      const h = connected();
      await h.mailbox.writeState(object(1));
      h.connection.start();
      await h.connection.settled();
      const muted = h.connection.send("call.setMuted", { muted: true });
      await h.mailbox.writeState(object(2, [], "r_1", { ...OVER, call: { ...OVER.call, phase: "ending" } }));
      await h.poll();
      await h.mailbox.writeState(object(3, [], "r_1", OVER));
      await h.poll();
      await expect(muted).resolves.toMatchObject({ ok: false, reason: "not-allowed-now" });
    });

    it("a press made after the final idle object ends at once, without a write", async () => {
      const h = connected();
      await h.mailbox.writeState(object(1));
      h.connection.start();
      await h.connection.settled();
      await h.mailbox.writeState(object(2, [], "r_1", OVER));
      await h.poll();
      const puts = (): number => h.mailbox.requests.filter((r) => r.method === "PUT").length;
      await expect(h.connection.send("call.setMuted", { muted: true })).resolves.toMatchObject({ ok: false, reason: "not-allowed-now" });
      await expect(h.connection.send("call.hangUp", {})).resolves.toMatchObject({ ok: true, rev: 2 });
      expect(puts()).toBe(0);
    });

    it("leaves a statement an ack covers to that ack, even in the final object", async () => {
      const h = connected();
      await h.mailbox.writeState(object(1));
      h.connection.start();
      await h.connection.settled();
      const muted = h.connection.send("call.setMuted", { muted: true });
      await vi.waitFor(async () => {
        expect(await h.mailbox.desired()).toMatchObject({ seq: 1 });
      });
      await h.mailbox.writeState(object(2, [{ seq: 1, rev: 2, outcomes: [] }], "r_1", OVER));
      await h.poll();
      await expect(muted).resolves.toMatchObject({ ok: true, rev: 2 });
    });

    it("does not settle a statement while the call is live and unanswered", async () => {
      const h = connected();
      await h.mailbox.writeState(object(1));
      h.connection.start();
      await h.connection.settled();
      let settled = false;
      void h.connection.send("call.setMuted", { muted: true }).then(() => {
        settled = true;
      });
      await h.mailbox.writeState(object(2));
      await h.poll();
      expect(settled).toBe(false);
    });

    it("an idle object before the call was ever up is a setup window: a press stays pending, is written, and settles once live arrives", async () => {
      const h = connected();
      await h.mailbox.writeState(object(1, [], "r_1", OVER));
      h.connection.start();
      await h.connection.settled();
      let outcome: unknown = null;
      void h.connection.send("call.setMuted", { muted: true }).then((o) => {
        outcome = o;
      });
      await vi.waitFor(async () => {
        expect(await h.mailbox.desired()).toMatchObject({ seq: 1, muted: true });
      });
      expect(outcome).toBeNull();
      await h.mailbox.writeState(object(2, [{ seq: 1, rev: 2, outcomes: [] }]));
      await h.poll();
      expect(outcome).toMatchObject({ ok: true, rev: 2 });
    });

    it("ends a mute control's sync after one write, with no retry timer and the cue off", async () => {
      const h = connected();
      await h.mailbox.writeState(object(1));
      h.connection.start();
      await h.connection.settled();
      const timers: number[] = [];
      const mic: boolean[] = [];
      const control = new MuteControl({
        applyToMic: (muted) => mic.push(muted),
        setTimer: (_fn, ms) => {
          timers.push(ms);
          return () => undefined;
        },
        sendCommand: async (muted) => {
          const outcome = await h.connection.send("call.setMuted", { muted });
          return outcome.ok ? { ok: true, rev: outcome.rev } : { ok: false, kind: muteSyncFailureKind(outcome.reason) };
        },
      });
      control.onConfirmedState(false, 1);
      control.press();
      expect(control.view()).toEqual({ muted: true, syncing: true });
      await vi.waitFor(async () => {
        expect(await h.mailbox.desired()).toMatchObject({ seq: 1, muted: true });
      });
      await h.mailbox.writeState(object(2, [], "r_1", OVER));
      await h.poll();
      await vi.waitFor(() => {
        expect(control.view().syncing).toBe(false);
      });
      expect(timers).toEqual([]);
      expect(h.mailbox.requests.filter((r) => r.method === "PUT")).toHaveLength(1);
      expect(control.view()).toEqual({ muted: false, syncing: false });
      expect(mic).toEqual([true, false]);
    });
  });

  it("does not settle from an ack for an earlier seq", async () => {
    const h = connected();
    h.connection.start();
    const first = h.connection.send("call.setMuted", { muted: true });
    const second = h.connection.send("call.setMuted", { muted: false });
    await vi.waitFor(async () => {
      expect(await h.mailbox.desired()).toMatchObject({ seq: 2 });
    });
    let secondSettled = false;
    void second.then(() => (secondSettled = true));
    await h.mailbox.writeState(object(4, [{ seq: 1, rev: 4, outcomes: [] }]));
    await h.poll();
    await expect(first).resolves.toEqual({ ok: true, rev: 4, result: undefined });
    expect(secondSettled).toBe(false);
  });

  it("settles what it sent to an old bridge as bridge-restarted once the run changes", async () => {
    const h = connected();
    await h.mailbox.writeState(object(3));
    h.connection.start();
    await vi.waitFor(() => {
      expect(h.states).toHaveLength(1);
    });
    const outcome = h.connection.send("call.setMuted", { muted: true });
    await vi.waitFor(async () => {
      expect(await h.mailbox.desired()).not.toBeNull();
    });
    await h.mailbox.writeState(object(0, [], "r_2"));
    await h.poll();
    await expect(outcome).resolves.toMatchObject({ ok: false, reason: "bridge-restarted" });
    expect(h.states.map((s) => s.run)).toEqual(["r_1", "r_2"]);
  });

  it("refuses at once what the desired-state object cannot say, without touching the network", async () => {
    const h = connected();
    const mint = await h.connection.send("remoteLink.mint", {});
    const end = await h.connection.send("conversation.end", {});
    expect(mint).toMatchObject({ ok: false, reason: "not-allowed" });
    expect(end).toMatchObject({ ok: false, reason: "not-allowed" });
    expect(h.mailbox.requests).toEqual([]);
  });

  it("settles a statement whose write failed as failed, and still writes the next one", async () => {
    const h = connected();
    h.connection.start();
    h.mailbox.failPuts(403);
    await expect(h.connection.send("call.setMuted", { muted: true })).resolves.toMatchObject({ ok: false, reason: "failed" });
    h.mailbox.failPuts(null);
    void h.connection.send("call.setMuted", { muted: true });
    await vi.waitFor(async () => {
      expect(await h.mailbox.desired()).toEqual({ seq: 2, muted: true, call: "up", microphoneLost: false });
    });
  });
});

/** A media close cannot decide whether a concurrently requested bridge ending was intentional. */
describe("final state after media closes between phone polls", () => {
  it("reads the authoritative final idle state immediately, then stops without writing control", async () => {
    const h = connected();
    await h.mailbox.writeState(object(3));
    h.connection.start();
    await h.connection.settled();
    const ended: BridgeState = { ...LIVE, call: { phase: "idle", media: null, placement: null } };
    await h.mailbox.writeState(object(4, [], "r_1", ended));
    await expect(h.connection.finish()).resolves.toEqual(ended);
    expect(h.states.map((entry) => entry.rev)).toEqual([3, 4]);
    const requests = h.mailbox.requests.length;
    h.clock.advance(2 * STATUS_STALE_MS);
    await h.connection.settled();
    expect(h.mailbox.requests).toHaveLength(requests);
    expect(h.mailbox.requests.every((request) => request.method === "GET")).toBe(true);
  });

  it("keeps a genuine drop reason from the final authenticated state", async () => {
    const h = connected();
    await h.mailbox.writeState(object(3));
    h.connection.start();
    await h.connection.settled();
    const ended: BridgeState = { ...LIVE, call: { phase: "idle", media: null, placement: null, dropped: "expired" } };
    await h.mailbox.writeState(object(4, [], "r_1", ended));
    await expect(h.connection.finish()).resolves.toEqual(ended);
  });

  it("uses a confirmed intentional ending without requiring another service event", async () => {
    const h = connected();
    const ending: BridgeState = { ...LIVE, call: { ...LIVE.call, phase: "ending" } };
    await h.mailbox.writeState(object(4, [], "r_1", ending));
    h.connection.start();
    await h.connection.settled();
    const requests = h.mailbox.requests.length;
    await expect(h.connection.finish()).resolves.toEqual(ending);
    expect(h.mailbox.requests).toHaveLength(requests);
  });

  it("keeps waiting for a delayed final write, with no overlapping polls", async () => {
    const h = connected();
    await h.mailbox.writeState(object(3));
    h.connection.start();
    await h.connection.settled();
    const final = h.connection.finish();
    expect(h.connection.finish()).toBe(final);
    await h.connection.settled();
    const ended: BridgeState = { ...LIVE, call: { phase: "idle", media: null, placement: null } };
    await h.mailbox.writeState(object(4, [], "r_1", ended));
    await h.poll();
    await expect(final).resolves.toEqual(ended);
  });

  it("returns unknown within the existing staleness budget if only stale live state is available", async () => {
    const h = connected();
    await h.mailbox.writeState(object(3));
    h.connection.start();
    await h.connection.settled();
    const final = h.connection.finish();
    await h.connection.settled();
    h.clock.advance(STATUS_STALE_MS);
    await expect(final).resolves.toBe(null);
    const requests = h.mailbox.requests.length;
    h.clock.advance(2 * STATUS_STALE_MS);
    await h.connection.settled();
    expect(h.mailbox.requests).toHaveLength(requests);
  });

  it("bounds and aborts an unresponsive final GET without waiting for its network promise", async () => {
    const clock = manualClock();
    let aborted = false;
    let gets = 0;
    const connection = new MailboxConnection({
      call: CALL, onState: () => undefined, onLink: () => undefined,
      setTimer: clock.setTimer,
      fetchFn: (_url, init) => {
        gets += 1;
        init?.signal?.addEventListener("abort", () => { aborted = true; });
        return new Promise<Response>(() => undefined);
      },
    });
    connection.start();
    const final = connection.finish();
    await vi.waitFor(() => { expect(gets).toBe(1); });
    clock.advance(STATUS_STALE_MS);
    await expect(final).resolves.toBe(null);
    expect(aborted).toBe(true);
    clock.advance(2 * STATUS_STALE_MS);
    expect(gets).toBe(1);
  });

  it("does not use an older idle revision as proof of an intentional end", async () => {
    const h = connected();
    await h.mailbox.writeState(object(5));
    h.connection.start();
    await h.connection.settled();
    await h.mailbox.writeState(object(4, [], "r_1", { ...LIVE, call: { phase: "idle", media: null, placement: null } }));
    const final = h.connection.finish();
    await h.connection.settled();
    h.clock.advance(STATUS_STALE_MS);
    await expect(final).resolves.toBe(null);
  });

  it("does not call a different bridge run's idle state an intentional end of this call", async () => {
    const h = connected();
    await h.mailbox.writeState(object(3));
    h.connection.start();
    await h.connection.settled();
    await h.mailbox.writeState(object(0, [], "r_2", { ...LIVE, call: { phase: "idle", media: null, placement: null } }));
    await expect(h.connection.finish()).resolves.toBe(null);
  });

  it("settles reconciliation if its owner explicitly stops the follower", async () => {
    const h = connected();
    h.connection.start();
    await h.connection.settled();
    const final = h.connection.finish();
    h.connection.stop();
    await expect(final).resolves.toBe(null);
  });
});
