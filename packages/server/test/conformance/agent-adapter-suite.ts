/**
 * The shared conformance suite every agent adapter must pass (Claude Code today; Codex later, with
 * its own recordings). Each platform supplies an {@link AgentHarness}: a real adapter wired to a
 * real delegation router, with a fake voice session and a fake clock, that replays inputs recorded
 * from a real session of that platform. The suite states what the call must see happen in each
 * scenario; the recordings carry only what the session did and when, never what the bridge should
 * make of it.
 *
 * The scenarios are the plan's list: a request taken up and answered; one never taken up while the
 * session is idle; an offer withdrawn before the session's late pickup; an interrupt; a permission
 * answered by voice; one answered in the terminal first; and two requests, A then B, both spoken
 * before A was confirmed and answered in order, or with B never starting. Every expectation below
 * is written by hand from the design's invariants (see the delegation router's module comment); a
 * failing case is a bug in the adapter or the router, not in the case or the recording.
 *
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Task 28)
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("The agent contract")
 * @see ../fixtures/agent/README.md (how the recordings were made and sanitized)
 */
import { DEFAULT_DELIVERY_CONFIRM_MS } from "../../src/claude/delivery-policy.js";
import type {
  DeliveryState,
  EndedDelivery,
  PermissionDecision,
  VoiceCommand,
} from "@agtvox/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type HeldPermission } from "../../src/core/delegation-router.js";
import { approvalPhrase } from "../../src/openai/trigger-phrases.js";
import type { EmitInput, EventKind } from "../../src/observability/events.js";

/** The recorded scenarios every agent platform replays. */
export const AGENT_SCENARIOS = [
  "request-taken-up",
  "never-taken-up-while-idle",
  "offer-withdrawn-before-late-pickup",
  "interrupt",
  "permission-answered-by-voice",
  "permission-answered-in-terminal",
  "two-requests-in-order",
  "two-requests-b-never-starts",
] as const;
export type AgentScenario = (typeof AGENT_SCENARIOS)[number];

/**
 * The codeword every harness's router hands out for a permission, so a replayed voice approval
 * ("Approving <codeword>") and the instructions the suite expects agree.
 */
export const FIXTURE_CODEWORD = "maple";

/** The two spoken requests a scenario may involve, in the order they were spoken. */
export type RequestName = "A" | "B";

/** One entry of the bridge's event log, with the fake clock's time when it was recorded. */
export interface LoggedEvent {
  readonly at: number;
  readonly event: EmitInput<EventKind>;
}

/** What a replayed scenario left behind, in platform-neutral terms. */
export interface AgentRun {
  /** The request id the router gave each spoken request. */
  readonly ids: Readonly<Record<RequestName, string>>;
  /** Every event the router and the adapter recorded, in order. */
  readonly log: readonly LoggedEvent[];
  /** Every append the router sent to the (fake) voice session, in order. */
  readonly voice: readonly VoiceCommand[];
  /**
   * The verdict the session received for each permission it held, in the order it asked; null
   * for a hold never answered by the time the replay ended.
   */
  readonly verdicts: readonly (PermissionDecision["behavior"] | null)[];
  /** How many interrupts reached the session. */
  readonly interrupts: number;
  /** The request ids that actually reached the session (posted, or handed to its pickup), in order. */
  readonly handedOut: readonly string[];
  /** Each time the session asked the bridge for a waiting request, and the id it got (null: none). */
  readonly pickups: readonly { readonly at: number; readonly got: string | null }[];
  /** The router's view once the replay (and every timer it left running) has finished. */
  readonly requestsInFlight: readonly { readonly id: string; readonly delivery: DeliveryState }[];
  readonly lastEnded: { readonly id: string; readonly delivery: EndedDelivery } | null;
  readonly pendingPermission: HeldPermission | null;
}

/** A platform's adapter, composed with the router, ready to replay its recordings. */
export interface AgentHarness {
  /**
   * Replays `scenario`'s recorded inputs at their recorded times, then lets every timer the bridge
   * started run out, and reports what happened.
   */
  replay(scenario: AgentScenario): Promise<AgentRun>;
  close(): Promise<void>;
}

/**
 * A clock whose time moves only when told, with a timer queue for the router, the adapter and
 * any fake that waits (an inbox post's reply window). Timers fire in time order, each followed by
 * a macrotask turn so the work they start settles before the next one fires.
 */
export class FakeClock {
  #now: number;
  #seq = 0;
  readonly #timers: { at: number; seq: number; fn: () => void; cancelled: boolean }[] = [];

  constructor(start: number) {
    this.#now = start;
  }

  readonly now = (): number => this.#now;

  readonly setTimer = (fn: () => void, ms: number): (() => void) => {
    const timer = { at: this.#now + ms, seq: this.#seq++, fn, cancelled: false };
    this.#timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  };

  /** A promise that resolves once the clock has moved `ms` forward. */
  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.setTimer(resolve, ms);
    });
  }

  /** Moves the clock to `time`, firing every timer due by then in order. */
  async advanceTo(time: number): Promise<void> {
    for (;;) {
      const due = this.#timers
        .filter((t) => !t.cancelled && t.at <= time)
        .sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
      if (due === undefined) break;
      due.cancelled = true;
      this.#now = Math.max(this.#now, due.at);
      due.fn();
      await settle();
    }
    this.#now = Math.max(this.#now, time);
    await settle();
  }
}

/** Lets pending promise continuations and I/O callbacks run. */
export async function settle(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

// ---------------------------------------------------------------- reading a run

/** The delivery states request `id` went through, from the router's ledger events. */
export function transitions(run: AgentRun, id: string): string[] {
  const states: Partial<Record<EventKind, string>> = {
    "request.queued": "queued",
    "request.delivered": "delivered",
    "request.taken-up": "taken-up",
    "request.answered": "answered",
    "request.undelivered": "undelivered",
  };
  return run.log.flatMap(({ event }) => {
    const state = states[event.kind];
    return state !== undefined && event.ids?.request === id ? [state] : [];
  });
}

/** Position in the log of the first event of `kind` (about request `id`, when given); -1 if none. */
export function indexOf(run: AgentRun, kind: EventKind, id?: string): number {
  return run.log.findIndex(
    ({ event }) => event.kind === kind && (id === undefined || event.ids?.request === id),
  );
}

/** Every logged event of `kind`. */
export function eventsOf<K extends EventKind>(run: AgentRun, kind: K): EmitInput<K>[] {
  return run.log.flatMap(({ event }) => (event.kind === kind ? [event as EmitInput<K>] : []));
}

/** The turn number a `request.taken-up` / `request.answered` event recorded for request `id`. */
export function turnOf(
  run: AgentRun,
  kind: "request.taken-up" | "request.answered",
  id: string,
): number | undefined {
  return eventsOf(run, kind).find((e) => e.ids?.request === id)?.data.turn;
}

/** Voice appends of `kind` keyed to request `id`. */
export function voiceAbout(run: AgentRun, id: string, kind: VoiceCommand["kind"]): VoiceCommand[] {
  return run.voice.filter((c) => c.kind === kind && c.delegationId === id);
}

/** The voice model's notice that a request never reached the agent. */
const LOSS_NOTICE = "did not reach";

/** Asserts request `id` was taken up and then answered, and never declared lost. */
function expectAnswered(run: AgentRun, id: string): void {
  const states = transitions(run, id);
  expect(states[0]).toBe("queued");
  expect(states.slice(-2)).toEqual(["taken-up", "answered"]);
  expect(states).not.toContain("undelivered");
  expect(voiceAbout(run, id, "commentary").filter((c) => c.content.includes(LOSS_NOTICE))).toEqual(
    [],
  );
}

/** Asserts request `id` was never taken up and ended undelivered for `reason`. */
function expectUndelivered(run: AgentRun, id: string, reason: string): void {
  const states = transitions(run, id);
  expect(states[0]).toBe("queued");
  expect(states.at(-1)).toBe("undelivered");
  expect(states).not.toContain("taken-up");
  expect(
    eventsOf(run, "request.undelivered")
      .filter((e) => e.ids?.request === id)
      .map((e) => e.data.reason),
  ).toEqual([reason]);
}

/** Asserts the first `say` of the run was spoken against request `id`, as that turn's words. */
function expectFirstSayAttributedTo(run: AgentRun, id: string): number {
  const said = indexOf(run, "request.said");
  expect(said).toBeGreaterThanOrEqual(0);
  const event = run.log[said]?.event as EmitInput<"request.said"> | undefined;
  expect(event?.ids?.request).toBe(id);
  expect(event?.data.earlierTurn).toBe(false);
  return said;
}

// ---------------------------------------------------------------- the suite

export function describeAgentAdapter(name: string, makeHarness: () => Promise<AgentHarness>): void {
  describe(`${name} agent adapter conformance`, () => {
    let harness: AgentHarness;

    beforeEach(async () => {
      harness = await makeHarness();
    });

    afterEach(async () => {
      await harness.close();
    });

    it("request taken up: it is answered when its turn ends, not when Claude speaks", async () => {
      const run = await harness.replay("request-taken-up");
      const { A } = run.ids;
      expectAnswered(run, A);
      const said = expectFirstSayAttributedTo(run, A);
      // Only the end of the turn answers: the say came first.
      expect(said).toBeLessThan(indexOf(run, "request.answered", A));
      // What Claude said reached the voice keyed to the request it answers.
      expect(voiceAbout(run, A, "commentary").length).toBeGreaterThan(0);
      expect(run.handedOut).toEqual([A]);
      expect(run.requestsInFlight).toEqual([]);
      expect(run.lastEnded).toEqual({ id: A, delivery: "answered" });
    });

    it("never taken up while idle: it ends undelivered after its window, and the voice is told", async () => {
      const run = await harness.replay("never-taken-up-while-idle");
      const { A } = run.ids;
      expectUndelivered(run, A, "idle");
      const undelivered = eventsOf(run, "request.undelivered")[0];
      expect(undelivered?.data.sinceHandoverMs).toBeGreaterThanOrEqual(DEFAULT_DELIVERY_CONFIRM_MS);
      expect(
        voiceAbout(run, A, "commentary").filter((c) => c.content.includes(LOSS_NOTICE)),
      ).toHaveLength(1);
      expect(run.requestsInFlight).toEqual([]);
      expect(run.lastEnded).toEqual({ id: A, delivery: "undelivered" });
    });

    it("offer withdrawn before a late pickup: the session's late pickup gets nothing", async () => {
      const run = await harness.replay("offer-withdrawn-before-late-pickup");
      const { A } = run.ids;
      const withdrawnAt = run.log.find(
        ({ event }) => event.kind === "request.withdrawn" && event.ids?.request === A,
      )?.at;
      expect(withdrawnAt).toBeDefined();
      const late = run.pickups.filter((p) => p.at > (withdrawnAt ?? Number.POSITIVE_INFINITY));
      expect(late.length).toBeGreaterThan(0);
      expect(late.map((p) => p.got)).toEqual(late.map(() => null));
      expect(run.handedOut).not.toContain(A);
      expectUndelivered(run, A, "idle");
    });

    it("interrupt: the stop phrase interrupts the session and ends the turn that took the request up", async () => {
      const run = await harness.replay("interrupt");
      const { A } = run.ids;
      expect(run.interrupts).toBe(1);
      // No Stop follows an interrupt, so the interrupt itself ends the turn.
      expectAnswered(run, A);
      expect(indexOf(run, "interrupt.sent")).toBeLessThan(indexOf(run, "request.answered", A));
      expect(voiceAbout(run, A, "thinking").some((c) => c.content.includes("interrupted"))).toBe(
        true,
      );
      expect(run.requestsInFlight).toEqual([]);
    });

    it("permission answered by voice: the codeword approves it for the request it was asked for", async () => {
      const run = await harness.replay("permission-answered-by-voice");
      const { A } = run.ids;
      const held = eventsOf(run, "permission.held");
      expect(held[0]?.ids?.request).toBe(A);
      expect(
        voiceAbout(run, A, "instructions").some((c) =>
          c.content.includes(approvalPhrase(FIXTURE_CODEWORD)),
        ),
      ).toBe(true);
      expect(eventsOf(run, "permission.resolved").map((e) => e.data.behavior)).toEqual(["allow"]);
      expect(run.verdicts[0]).toBe("allow");
      // A hold the session stopped waiting on (any later one, answered in the terminal) is let go,
      // never left to expire while the voice still offers its phrase.
      expect(run.verdicts).not.toContain(null);
      expect(eventsOf(run, "permission.expired")).toEqual([]);
      expect(run.pendingPermission).toBeNull();
      expectAnswered(run, A);
    });

    it("permission answered in the terminal first: the voice stops offering the phrase at once", async () => {
      const run = await harness.replay("permission-answered-in-terminal");
      const { A } = run.ids;
      const held = eventsOf(run, "permission.held");
      expect(held).toHaveLength(1);
      expect(held[0]?.ids?.request).toBe(A);
      const permission = held[0]?.ids?.permission;
      // Withdrawn as soon as the session moved on, inside the turn, not when the hold expired.
      const withdrawn = indexOf(run, "permission.withdrawn");
      expect(withdrawn).toBeGreaterThanOrEqual(0);
      expect(run.log[withdrawn]?.event.ids?.permission).toBe(permission);
      expect(withdrawn).toBeLessThan(indexOf(run, "request.answered", A));
      expect(
        voiceAbout(run, A, "instructions").some((c) =>
          c.content.includes("stopped waiting for a spoken answer"),
        ),
      ).toBe(true);
      expect(eventsOf(run, "permission.resolved")).toEqual([]);
      expect(eventsOf(run, "permission.expired")).toEqual([]);
      expect(run.verdicts).toEqual(["passthrough"]);
      expect(run.pendingPermission).toBeNull();
      expectAnswered(run, A);
    });

    it("two requests: B spoken before A is confirmed; both are taken up and answered in order", async () => {
      const run = await harness.replay("two-requests-in-order");
      const { A, B } = run.ids;
      // The scenario as recorded: B was handed over before A was taken up.
      expect(indexOf(run, "request.queued", B)).toBeLessThan(indexOf(run, "request.taken-up", A));
      expectAnswered(run, A);
      expectAnswered(run, B);
      expect(indexOf(run, "request.answered", A)).toBeLessThan(indexOf(run, "request.taken-up", B));
      expect(turnOf(run, "request.taken-up", B)).toBe(
        (turnOf(run, "request.taken-up", A) ?? 0) + 1,
      );
      // A's words belong to A while B still waits behind A's turn.
      const said = expectFirstSayAttributedTo(run, A);
      expect(said).toBeLessThan(indexOf(run, "request.taken-up", B));
      expect(eventsOf(run, "tool.say.received")[0]?.ids?.request).toBe(A);
      expect(eventsOf(run, "request.undelivered")).toEqual([]);
      expect(run.requestsInFlight).toEqual([]);
      expect(run.lastEnded).toEqual({ id: B, delivery: "answered" });
    });

    it("two requests, B never starts: A is answered, B ends undelivered, and only B's loss is spoken", async () => {
      const run = await harness.replay("two-requests-b-never-starts");
      const { A, B } = run.ids;
      expectAnswered(run, A);
      expectUndelivered(run, B, "idle");
      // B waited behind A's turn rather than being lost while it ran.
      expect(indexOf(run, "request.undelivered", B)).toBeGreaterThan(
        indexOf(run, "request.answered", A),
      );
      const said = expectFirstSayAttributedTo(run, A);
      expect(said).toBeLessThan(indexOf(run, "request.undelivered", B));
      expect(eventsOf(run, "tool.say.received")[0]?.ids?.request).toBe(A);
      const lossNotices = run.voice.filter(
        (c) => c.kind === "commentary" && c.content.includes(LOSS_NOTICE),
      );
      expect(lossNotices.map((c) => c.delegationId)).toEqual([B]);
      // Withdrawn, so nothing can start it later.
      expect(indexOf(run, "request.withdrawn", B)).toBeGreaterThanOrEqual(0);
      expect(run.handedOut).not.toContain(B);
      expect(run.requestsInFlight).toEqual([]);
    });
  });
}
