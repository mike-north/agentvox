/**
 * Holds the refactored adapters to main's observable behaviour. Expected values are written
 * by hand from the same inputs run on main at e20be2f2.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { listenResultSchema, type DelegatedRequest, type VoiceCommand } from "@agtvox/contracts";
import type { DelegationCreatedEvent } from "openai/resources/live/live";
import type { AgentAdapter } from "../../src/bridge/agent-adapter.js";
import { ClaudeCodeAdapter } from "../../src/claude/adapter.js";
import { claudeDeliveryPolicy } from "../../src/claude/delivery-policy.js";
import { claudePhrasebook } from "../../src/claude/phrasebook.js";
import { buildInstructions } from "../../src/openai/prompt.js";
import { STOP_PHRASE } from "../../src/openai/trigger-phrases.js";
import { DelegationRouter, type DelegationRouterDeps } from "../../src/core/delegation-router.js";
import type { EmitInput, EventKind } from "../../src/observability/events.js";
import { ShellAgentAdapter } from "../../src/shell/adapter.js";
import { startBridge } from "../conformance/bridge-fixture.js";
import { postSocketJson, requireSocket, startCall } from "../http/helpers.js";
import { unboundAgent } from "../support/adapter-delivery.js";

type FixtureOptions = Pick<DelegationRouterDeps, "deliveryConfirmMs" | "speechSettle" | "emit" | "onStatusChanged"> & {
  readonly agent?: AgentAdapter | null;
  readonly nativeTimers?: boolean;
};

function fixture({ agent: initialAgent, nativeTimers = false, ...options }: FixtureOptions = {}) {
  const shell = new ShellAgentAdapter("shell");
  const events: EmitInput<EventKind>[] = [];
  const voice: VoiceCommand[] = [];
  const timers: { run: () => void; ms: number; cancelled: boolean }[] = [];
  let agent = initialAgent === undefined ? shell : initialAgent;
  let now = 1_000_000;
  const router = new DelegationRouter({
    ...unboundAgent,
    speechSettle: { quietMs: 0, capMs: 0 },
    ...options,
    agent: () => agent,
    now: () => now,
    ...(!nativeTimers && { setTimer: (run: () => void, ms: number) => {
      const timer = { run, ms, cancelled: false };
      timers.push(timer);
      return () => { timer.cancelled = true; };
    } }),
    sendVoice: (command) => { voice.push(command); return true; },
    ui: () => undefined,
    hangUp: () => Promise.resolve(),
    emit: (event) => { events.push(event); options.emit?.(event); },
  });
  shell.events.subscribe((event) => { router.onAgentEvent(event); });
  router.onVoiceStarted(now, null);
  const call = Symbol("issuing call");
  const delegate = (eventId: string, id = "d_origin", offset = 1600, owner = call): Promise<void> => {
    const event: DelegationCreatedEvent = {
      type: "session.delegation.created", event_id: eventId, offset_ms: offset,
      delegation: { id, target: "client", type: "delegation" },
    };
    if (agent !== shell) return router.onDelegation(event);
    return router.onDelegation(event, () => shell.capture(id, owner));
  };
  const words = (text = "Check the release", start = 1000, end = 1500): void => {
    router.onInputTranscript({ type: "session.input_transcript.delta", event_id: `speech-${String(start)}`,
      delta: text, start_ms: start, end_ms: end });
  };
  return {
    router, shell, voice, events, timers, call, words, delegate,
    bind: (next: AgentAdapter | null) => { agent = next; },
    advance: (ms: number) => { now += ms; },
    settle: (owner = call, reason: "session-ended" | "bridge-stopping" = "session-ended") =>
      router.settleDelivery(shell.deliveryPolicy, owner, reason),
    close: () => { router.close(); shell.close(); },
  };
}

type Fixture = ReturnType<typeof fixture>;

function activeTimers(h: Fixture) {
  return h.timers.filter((timer) => !timer.cancelled);
}

function fire(h: Fixture, delay: number, elapsed = delay): void {
  const timer = activeTimers(h).find(({ ms }) => ms === delay);
  if (timer === undefined) throw new Error(`expected a ${String(delay)} ms timer`);
  h.advance(elapsed);
  timer.run();
}

it("posts once when a queued replay follows a cut rejected before speech was consumed", async () => {
  let fail = true;
  const h = fixture({ speechSettle: { quietMs: 400, capMs: 1500 }, emit: (event) => {
    if (event.kind === "request.settled" && fail) {
      fail = false;
      throw new Error("settled sink failed");
    }
  } });
  try {
    h.words();
    const first = h.delegate("first");
    const replayOwner = Symbol("replay caller");
    const replay = h.delegate("replay", "d_origin", 1600, replayOwner);
    const resultsPromise = Promise.allSettled([first, replay]);
    await Promise.resolve();
    fire(h, 1500, 1500);
    const results = await resultsPromise;
    expect(results.map((result) => result.status)).toEqual(["rejected", "fulfilled"]);
    expect(h.shell.queuedCount).toBe(1);
    const offer = await h.shell.listen("shell", 0);
    expect(offer).toMatchObject({ outcome: "request", request: {
      id: "d_origin", exchange: [{ speaker: "user", text: "Check the release" }],
    } });
    expect(h.events.filter((event) => event.kind === "request.handed-over")).toHaveLength(1);
    if (offer.outcome !== "request") throw new Error("expected a shell offer");
    expect(h.shell.validateDelivery(offer.deliveryId)).toBe(true);
    const deliver = vi.fn((_owner: symbol | undefined) => "sent" as const);
    expect(h.shell.reply("d_origin", deliver)).toBe("sent");
    expect(deliver.mock.calls).toEqual([[replayOwner, "d_origin"]]);
    expect(await h.shell.listen("shell", 0)).toEqual({ outcome: "timeout" });
  } finally { h.close(); }
});

it.each(["close", "take-up", "expiry"] as const)("keeps main's shell confirmation timer lifecycle on %s", async (action) => {
  const h = fixture();
  try {
    h.words();
    await h.delegate("first");
    expect(activeTimers(h).map((timer) => timer.ms)).toEqual([10_000]);
    expect(h.shell.queuedCount).toBe(1);
    const timer = activeTimers(h)[0];
    if (timer === undefined) throw new Error("expected a confirmation timer");
    switch (action) {
      case "close":
        h.router.close();
        break;
      case "take-up": {
        const offer = await h.shell.listen("shell", 0);
        if (offer.outcome !== "request") throw new Error("expected a shell offer");
        expect(h.shell.validateDelivery(offer.deliveryId)).toBe(true);
        expect(timer.cancelled).toBe(false);
        expect(h.shell.beginOutput(offer.deliveryId)).toBe(true);
        h.shell.confirmOutput(offer.deliveryId);
        break;
      }
      case "expiry": {
        const before = h.events.length;
        h.advance(10_000);
        timer.run();
        expect(h.events.slice(before)).toEqual([]);
        expect(h.shell.queuedCount).toBe(1);
        expect(h.router.requestsInFlight().map((request) => request.id)).toEqual(["d_origin"]);
        break;
      }
    }
    expect(timer.cancelled).toBe(true);
    expect(activeTimers(h)).toEqual([]);
  } finally { h.close(); }
});

const QUEUED_NOTE = "The request is queued until the shell agent listens. Tell the user it is still waiting.";

it.each([false, true])("preserves the in-flight duplicate's cuts, timing and queue notes (second offset: %s)", async (secondOffset) => {
  const h = fixture();
  try {
    h.words();
    const first = h.delegate("first");
    if (secondOffset) h.words("Inspect the build", 3000, 3500);
    const replay = h.delegate("replay", "d_origin", secondOffset ? 3600 : 1600);
    const next = secondOffset ? h.delegate("third", "d_new", 3600) : undefined;
    await Promise.all([first, replay, next]);
    expect(h.shell.queuedCount).toBe(1);
    expect(h.voice.map(({ delegationId, content }) => [delegationId, content])).toEqual(secondOffset
      ? [["d_origin", QUEUED_NOTE], ["d_new", QUEUED_NOTE]]
      : [["d_origin", QUEUED_NOTE]]);
    expect(h.events.filter(({ kind }) => kind === "request.delegation-timing")
      .map(({ ids, data }) => [ids?.request, data])).toEqual(secondOffset
      ? [["d_origin", { offsetMs: 1600, latestEndMinusOffsetMs: -100 }],
        ["d_origin", { offsetMs: 3600, latestEndMinusOffsetMs: -100 }],
        ["d_new", { offsetMs: 3600, latestEndMinusOffsetMs: -100 }]]
      : [["d_origin", { offsetMs: 1600, latestEndMinusOffsetMs: -100 }],
        ["d_origin", { offsetMs: 1600, latestEndMinusOffsetMs: -100 }]]);
  } finally { h.close(); }
});

it("cuts the final fragment once when both shell delegations arrive before speech", async () => {
  const h = fixture({ speechSettle: { quietMs: 400, capMs: 1500 } });
  try {
    const first = h.delegate("first");
    const replay = h.delegate("replay");
    await Promise.resolve();
    h.words();
    fire(h, 400, 1500);
    await Promise.all([first, replay]);
    expect(h.shell.queuedCount).toBe(1);
    expect(await h.shell.listen("shell", 0)).toMatchObject({ outcome: "request", request: {
      id: "d_origin", exchange: [{ speaker: "user", text: "Check the release" }],
    } });
  } finally { h.close(); }
});

it("posts once with the completing caller's token when captures share a delegation ID", async () => {
  const h = fixture({ speechSettle: { quietMs: 400, capMs: 1500 } });
  const post = vi.spyOn(h.shell, "post");
  try {
    h.words();
    const first = h.delegate("first");
    const replay = h.delegate("replay", "d_origin", 1600, Symbol("replay caller"));
    await Promise.resolve();
    fire(h, 1500);
    await Promise.all([first, replay]);

    const offer = await h.shell.listen("shell", 0);
    if (offer.outcome !== "request") throw new Error("expected a shell offer");
    h.shell.validateDelivery(offer.deliveryId);
    const deliver = vi.fn((_owner: symbol | undefined) => "sent" as const);
    const reply = h.shell.reply("d_origin", deliver);
    expect(post).toHaveBeenCalledTimes(1);
    expect(offer.request).toEqual({
      id: "d_origin", exchange: [{ speaker: "user", text: "Check the release" }],
    });
    expect(reply).toBe("sent");
    expect(deliver.mock.calls).toEqual([[h.call, "d_origin"]]);
  } finally { h.close(); }
});

it("keeps the original request and caller when the shell adapter receives a duplicate post", async () => {
  const shell = new ShellAgentAdapter("shell");
  const originalCall = Symbol("original caller");
  const id = "d_origin";
  try {
    await shell.post({ id, exchange: [{ speaker: "user", text: "Check the release" }] }, originalCall);
    await shell.post({ id, exchange: [{ speaker: "user", text: "Inspect the build" }] }, Symbol("duplicate caller"));

    const offer = await shell.listen("shell", 0);
    if (offer.outcome !== "request") throw new Error("expected a shell offer");
    shell.validateDelivery(offer.deliveryId);
    const deliver = vi.fn((_owner: symbol | undefined) => "sent" as const);
    const reply = shell.reply(id, deliver);
    const next = await shell.listen("shell", 0);
    expect(offer.request).toEqual({
      id, exchange: [{ speaker: "user", text: "Check the release" }],
    });
    expect(reply).toBe("sent");
    expect(deliver.mock.calls).toEqual([[originalCall, id]]);
    expect(next).toEqual({ outcome: "timeout" });
  } finally { shell.close(); }
});

it("preserves the latest caller for an unfinished capture when a cut rejects", async () => {
  const replacement = Symbol("replacement caller");

  const h = fixture({ speechSettle: { quietMs: 400, capMs: 1500 }, emit: ({ kind }) => {
    if (kind === "request.settled") {
      throw new Error("settled sink failed");
    }
  } });
  try {
    h.words();
    const first = h.delegate("first");
    const replay = h.delegate("replay", "d_origin", 1600, replacement);
    const results = Promise.allSettled([first, replay]);
    await Promise.resolve();
    fire(h, 1500);
    expect((await results).map(({ status }) => status)).toEqual(["rejected", "rejected"]);
    expect(h.settle(replacement)).toEqual([{ kind: "dropped", text: "A spoken request that was still being captured was dropped." }]);
  } finally { h.close(); }
});

it("reads the offer status after the capture-drop callback and leaves the notice to the caller", async () => {
  let verifyOffer = (): boolean => false;
  let validated = false;
  const h = fixture({ speechSettle: { quietMs: 400, capMs: 1500 }, emit: ({ kind, ids }) => {
    if (kind === "request.undelivered" && ids?.request === "d_capture") validated = verifyOffer();
  } });
  try {
    h.words();
    const first = h.delegate("first");
    await Promise.resolve();
    fire(h, 1500);
    await first;
    const offer = await h.shell.listen("shell", 0);
    if (offer.outcome !== "request") throw new Error("expected a shell offer");
    verifyOffer = () => h.shell.validateDelivery(offer.deliveryId);
    const pending = h.delegate("capture", "d_capture", 4000);
    expect(h.settle()).toEqual([
      { kind: "dropped", text: "A spoken request that was still being captured was dropped." },
      { kind: "uncertain", text: "The request about “Check the release” may have reached the shell agent, but receipt was unconfirmed and no further reply will be spoken." },
    ]);
    expect(validated).toBe(true);
    expect(h.events.find(({ kind }) => kind === "request.stopped-following")).toMatchObject({
      ids: { request: "d_origin" },
      data: { reason: "shell-session-ended" },
      msg: "shell delivery was unconfirmed; no further reply after session end",
    });
    expect(h.voice.map(({ content }) => content)).toEqual([
      QUEUED_NOTE, "Background only. The request was offered to the shell agent. Receipt is unconfirmed.",
    ]);
    h.router.close();
    await pending;
  } finally { h.close(); }
});

it("finishes a close with a second cut queued and no posts, appends or active timers", async () => {
  const h = fixture({ speechSettle: { quietMs: 400, capMs: 1500 } });
  try {
    h.words();
    const first = h.delegate("first");
    const next = h.delegate("next", "d_next", 3600);
    await Promise.resolve();
    h.router.close();
    expect((await Promise.allSettled([first, next])).map(({ status }) => status)).toEqual(["fulfilled", "fulfilled"]);
    expect(h.shell.queuedCount).toBe(0);
    expect(h.voice).toEqual([]);
    expect(activeTimers(h)).toEqual([]);
  } finally { h.close(); }
});

it("keeps the real shell confirmation timer referenced", async () => {
  const schedule = vi.spyOn(globalThis, "setTimeout");
  const h = fixture({ nativeTimers: true });
  try {
    h.words();
    await h.delegate("first");
    const timer = schedule.mock.calls.findIndex(([, delay]) => delay === 10_000);
    const result = schedule.mock.results[timer];
    if (result?.type !== "return") throw new Error("expected a Node timer handle");
    expect(result.value.hasRef()).toBe(true);
  } finally { h.close(); schedule.mockRestore(); }
});

function claudeFixture(overrides: Partial<AgentAdapter> = {}) {
  let claimRequired = false;
  const posted: DelegatedRequest[] = [];
  const adapter: AgentAdapter = {
    phrases: claudePhrasebook,
    context: null,
    stopFollowing: () => undefined,
    post: (request) => { posted.push(request); return Promise.resolve(); },
    postMessage: () => Promise.resolve(),
    withdraw: () => false,
    interrupt: () => Promise.resolve(true),
    events: { subscribe: () => () => undefined },
    answerPermission: () => false,
    describe: () => ({
      platform: "claude-code",
      session: { id: "fixture", label: "Fixture", cwd: null, reachable: true, activitySeen: true },
      capabilities: { interrupt: true, permissionsByVoice: true },
    }),
    close: () => undefined,
    ...overrides,
    deliveryPolicy: claudeDeliveryPolicy({
      claimRequired: () => claimRequired,
      withdraw: (id) => adapter.withdraw(id),
      pending: () => [],
      retire: () => false,
    }),
  };
  return { adapter, posted, requireClaim: () => { claimRequired = true; } };
}

it.each(["status", "stop following"] as const)("timestamps the claimed-start deadline after a slow %s callback", async (callback) => {
  let statusDelay = 0;
  const claude = claudeFixture({ stopFollowing: () => {
    if (callback === "stop following") h.advance(300);
  } });
  claude.requireClaim();
  const h = fixture({ agent: claude.adapter, onStatusChanged: () => { h.advance(statusDelay); } });
  try {
    h.words();
    await h.delegate("first");
    if (callback === "status") statusDelay = 200;
    fire(h, 10_000, 600_000);
    expect(h.router.requestsInFlight()).toEqual([]);
    const elapsed = callback === "status" ? 600_200 : 600_300;
    expect(h.events.find(({ kind }) => kind === "request.stopped-following")).toMatchObject({
      data: { reason: "start-timeout", sinceHandoverMs: elapsed }, durMs: elapsed,
    });
  } finally { h.close(); }
});

it.each([
  { elapsed: 595_000, correction: -60_000, logged: 5000, armed: 10_000 },
  { elapsed: 10_000, correction: 200, logged: 10_000, armed: 10_000 },
  { elapsed: 10_000, correction: 585_000, logged: 10_000, armed: 5000 },
  { elapsed: 10_000, correction: 600_000, logged: 10_000, armed: 0 },
  { elapsed: 10_000, correction: 700_000, logged: 10_000, armed: 0 },
])("logs $logged ms and arms $armed ms after a $correction ms clock correction", async ({ elapsed, correction, logged, armed }) => {
  const claude = claudeFixture();
  claude.requireClaim();
  const h = fixture({ agent: claude.adapter, emit: ({ kind }) => {
    if (kind === "request.confirm-extended") h.advance(correction);
  } });
  try {
    h.words();
    await h.delegate("first");
    fire(h, 10_000, elapsed);
    expect(h.events.find(({ kind }) => kind === "request.confirm-extended")).toMatchObject({
      data: { windowMs: logged, sinceHandoverMs: elapsed },
    });
    expect(activeTimers(h).map(({ ms }) => ms)).toEqual([armed]);
  } finally { h.close(); }
});

it("recomputes the armed timer when the extension callback changes claim mode", async () => {
  const claude = claudeFixture();
  const h = fixture({ agent: claude.adapter, emit: ({ kind }) => {
    if (kind === "request.confirm-extended") claude.requireClaim();
  } });
  try {
    h.words();
    await h.delegate("first");
    h.advance(595_000);
    h.router.onAgentEvent({ kind: "tool.used", toolName: "Read", summary: "read files", bySubagent: false });
    fire(h, 10_000, 0);
    expect(h.events.find(({ kind }) => kind === "request.confirm-extended")).toMatchObject({
      data: { windowMs: 10_000 },
    });
    expect(activeTimers(h).map(({ ms }) => ms)).toEqual([5000]);
  } finally { h.close(); }
});

it("includes time spent on a successful withdrawal in the idle disposition", async () => {
  const claude = claudeFixture({ withdraw: () => { h.advance(200); return true; } });
  claude.requireClaim();
  const h = fixture({ agent: claude.adapter });
  try {
    h.words();
    await h.delegate("first");
    fire(h, 10_000);
    expect(h.events.find(({ kind }) => kind === "request.undelivered")).toMatchObject({
      msg: "not confirmed 10200 ms after handover; withdrawn before submission",
      data: { reason: "idle", sinceHandoverMs: 10_200 }, durMs: 10_200,
    });
  } finally { h.close(); }
});

it("withdraws through the previous binding and finalizes through the current adapter on rebind", async () => {
  const withdrawPrevious = vi.fn((_id: string) => true);
  const followPrevious = vi.fn<(id: string) => void>();
  const followCurrent = vi.fn<(id: string) => void>();
  const previous = claudeFixture({ withdraw: withdrawPrevious, stopFollowing: followPrevious });
  const current = claudeFixture({ stopFollowing: followCurrent });
  const h = fixture({ agent: previous.adapter });
  try {
    h.words();
    await h.delegate("first");
    h.bind(current.adapter);
    h.router.onSessionBound({ sameSession: false, previous: { label: "previous", adapter: previous.adapter } });
    expect(withdrawPrevious.mock.calls).toEqual([["d_origin"]]);
    expect(followPrevious.mock.calls).toEqual([]);
    expect(followCurrent.mock.calls).toEqual([["d_origin"]]);
    expect(activeTimers(h)).toEqual([]);
    expect(h.voice.at(-1)?.content).toBe("Agent Vox was re-attached to a Claude Code session, so it no longer follows the request in progress; it may not have run. Tell the user and offer to send it again.");
  } finally { h.close(); }
});

async function shellBridge(extras?: Parameters<typeof startBridge>[1]) {
  const bridge = await startBridge(0, extras);
  const { server, port } = bridge;
  const socket = requireSocket(server.socketPath);
  const sessionId = "10000000-0000-4000-8000-000000000001";
  const post = (path: string, body: object) => postSocketJson(socket, path, { sessionId, ...body });

  return {
    ...bridge,
    sessionId,
    bind: () => post("/api/shell/start", {}),
    call: () => startCall(`http://127.0.0.1:${String(port)}`, { clientId: "laptop" }),
    end: () => post("/api/shell/end", {}),
    listen: () => post("/api/tools/listen", { timeout: 0, claimId: randomUUID() }),
  };
}

async function queueRequest(h: Awaited<ReturnType<typeof shellBridge>>): Promise<void> {
  h.voiceEvent({ event_id: "ev_ready", type: "session.started", session: { id: "live_1" } });
  const start = 1000;
  h.voiceEvent({ event_id: "ev_input_d_origin", type: "session.input_transcript.delta", delta: "Check the release", start_ms: start, end_ms: start + 500 });
  h.voiceEvent({ event_id: "ev_delegate_d_origin", type: "session.delegation.created", offset_ms: start + 600, delegation: { id: "d_origin", target: "client", type: "delegation" } });
  await expect.poll(() => h.server.shellStatus()?.queued).toBe(1);
}

it("uses the replayed words in the exact shell session-end append", async () => {
  const h = await shellBridge();
  try {
    expect((await h.bind()).status).toBe(200);
    await h.call();
    await queueRequest(h);
    h.voiceEvent({ event_id: "ev_build", type: "session.input_transcript.delta",
      delta: "Inspect the build", start_ms: 3000, end_ms: 3500 });
    h.voiceEvent({ event_id: "ev_replay", type: "session.delegation.created", offset_ms: 3600,
      delegation: { id: "d_origin", target: "client", type: "delegation" } });
    h.voiceEvent({ event_id: "ev_repeat_build", type: "session.delegation.created", offset_ms: 3600,
      delegation: { id: "d_repeat_build", target: "client", type: "delegation" } });
    await expect.poll(() => h.voiceSends(), { timeout: 3000 }).toContainEqual(expect.objectContaining({
      type: "session.thinking.append", delegation_id: "d_repeat_build",
    }));
    expect(h.server.shellStatus()?.queued).toBe(1);
    const result = listenResultSchema.parse((await h.listen()).body);
    if (result.outcome !== "request") throw new Error("expected shell delivery");
    expect(result.request.id).toBe("d_origin");
    expect(result.request.exchange.filter((line) => line.speaker === "user").map((line) => line.text))
      .toEqual(["Check the release"]);

    await h.end();
    const notice = h.voiceSends().filter((event) => event.type === "session.commentary.append")
      .map((event) => event.content).find((content) => content.includes("was dropped from the queue."));
    expect(notice).toBe([
      "Do not delegate or promise more agent work. Speak this whole notice aloud exactly as written.",
      "The shell session ended. This call remains open, but I can’t take any more requests.",
      "The request about “Inspect the build” was dropped from the queue.",
    ].join("\n"));
  } finally { await h.server.endVoice(null); await h.server.close(); }
});

it("keeps a waiting shell listener's handover, offer, entry and completion wording", async () => {
  const h = fixture({ deliveryConfirmMs: 1250 });
  try {
    const listening = h.shell.listen("shell", 10_000);
    h.words();
    await h.delegate("first");
    expect(activeTimers(h).map(({ ms }) => ms)).toEqual([1250]);
    const offer = await listening;
    if (offer.outcome !== "request") throw new Error("expected a shell offer");
    expect(h.shell.validateDelivery(offer.deliveryId)).toBe(true);
    expect(h.shell.beginOutput(offer.deliveryId)).toBe(true);
    h.shell.confirmOutput(offer.deliveryId);
    expect(h.shell.reply("d_origin", () => "sent")).toBe("sent");
    expect(h.router.lastEndedRequest()).toEqual({ id: "d_origin", delivery: "answered" });
    expect(h.voice.map(({ content }) => content)).toEqual([
      "A shell listener was waiting. Receipt is unconfirmed.",
      "Background only. The request was offered to the shell agent. Receipt is unconfirmed.",
      "Background only, nothing to say now. The request was handed to the host transport. A reply is pending. Mention this only if asked.",
      "The shell agent replied and its turn ended. No further result is pending for this request.",
    ]);
    expect(h.events.filter(({ kind }) => kind === "request.entered" || kind === "request.turn-ended")
      .map(({ msg }) => msg)).toEqual([
      "request handed to the host transport or acknowledged by a matching reply", "The shell agent submitted a reply",
    ]);
    expect(activeTimers(h)).toEqual([]);
  } finally { h.close(); }
});

it("reports no empty-turn event for shell and preserves the default event for Claude and an unbound router", () => {
  const shell = fixture();
  const claude = fixture({ agent: claudeFixture().adapter });
  const unbound = fixture({ agent: null });
  try {
    for (const h of [shell, claude, unbound]) h.router.onAgentEvent({ kind: "turn.finished", finalText: "" });
    const emptyTurnEvents = (h: Fixture) => h.events.filter(({ kind }) => kind === "session.turn-ended").map(({ msg }) => msg);
    expect(emptyTurnEvents(shell)).toEqual([]);
    expect(emptyTurnEvents(claude)).toEqual(["Claude finished a turn with no request open"]);
    expect(emptyTurnEvents(unbound)).toEqual(["Claude finished a turn with no request open"]);
  } finally { shell.close(); claude.close(); unbound.close(); }
});

it.each([true, false])("posts Claude context once and preserves request fallback when storage returns %s", async (stored) => {
  const postContext = vi.fn((_sequence: number, _exchange: DelegatedRequest["exchange"]) => Promise.resolve(stored));
  const claude = claudeFixture({ context: postContext });
  const h = fixture({ agent: claude.adapter });
  try {
    h.words();
    expect(activeTimers(h).map(({ ms }) => ms)).toEqual([900]);
    fire(h, 900);
    await h.delegate("first");
    expect(postContext.mock.calls).toEqual([[1, [{ speaker: "user", text: "Check the release" }]]]);
    const request = { id: "d_origin", exchange: [{ speaker: "user", text: "Check the release" }] };
    expect(claude.posted).toEqual([stored ? { ...request, context: { first: 1, last: 1, required: [1] } } : request]);
    const contextEvents = h.events.filter(({ kind }) => kind === "utterance.stored" || kind === "utterance.fallback");
    expect(contextEvents.map(({ kind }) => kind)).toEqual([stored ? "utterance.stored" : "utterance.fallback"]);
  } finally { h.close(); }
});

it("uses the unbound default on a failed handover", async () => {
  const h = fixture({ agent: null });
  try {
    h.words();
    await h.delegate("first");
    expect(h.timers.map(({ ms, cancelled }) => [ms, cancelled])).toEqual([[10_000, true]]);
    expect(h.events.find(({ kind }) => kind === "request.post-failed")?.msg).toBe("post failed: no Claude Code session is bound");
    expect(h.voice.at(-1)?.content).toBe("The request could not reach Claude Code: no Claude Code session is bound. Tell the user.");
  } finally { h.close(); }
});

/** A promise whose settlement the test controls. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

it("skips handover when the session changes while context storage is pending", async () => {
  const storageStarted = deferred<undefined>();
  const stored = deferred<boolean>();
  const postContext = vi.fn((_sequence: number, _exchange: DelegatedRequest["exchange"]) => {
    storageStarted.resolve(undefined);
    return stored.promise;
  });
  const previous = claudeFixture({ context: postContext });
  const next = claudeFixture();
  const h = fixture({ agent: previous.adapter });
  try {
    h.words();
    const pending = h.delegate("first");
    await storageStarted.promise;
    h.bind(next.adapter);
    h.router.onSessionBound({ sameSession: false, previous: { label: "previous", adapter: previous.adapter } });
    stored.resolve(true);
    await pending;

    expect(postContext.mock.calls).toEqual([[1, [{ speaker: "user", text: "Check the release" }]]]);
    expect(previous.posted).toEqual([]);
    expect(next.posted).toEqual([]);
    expect(activeTimers(h)).toEqual([]);
    expect(h.events.filter(({ kind }) => kind === "request.rebound-before-handover")).toEqual([{
      level: "debug", src: "router", kind: "request.rebound-before-handover",
      msg: "the bridge was re-bound while the request waited for the user's turn to end; it was not handed over",
      ids: { request: "d_origin" }, data: {},
    }]);
    expect(h.voice).toEqual([{
      kind: "commentary", delegationId: "d_origin",
      content: "Agent Vox was re-attached to a Claude Code session, so it no longer follows the request in progress; it may not have run. Tell the user and offer to send it again.",
    }]);
  } finally { stored.resolve(false); h.close(); }
});

it.each([true, false])("keeps the host-owned request after interrupt depending on withdrawal evidence (%s)", async (withdrawn) => {
  const withdraw = vi.fn((_id: string) => withdrawn);
  const claude = claudeFixture({ withdraw });
  claude.requireClaim();
  const h = fixture({ agent: claude.adapter });
  try {
    h.words();
    await h.delegate("first");
    h.router.onOutputTranscript({ type: "session.output_transcript.delta", event_id: "stop",
      delta: `${STOP_PHRASE}. `, start_ms: 2000, end_ms: 2500 });
    await Promise.resolve();
    await Promise.resolve();
    expect(withdraw.mock.calls).toEqual([["d_origin"]]);
    expect(activeTimers(h).filter(({ ms }) => ms === 10_000)).toHaveLength(withdrawn ? 0 : 1);
    expect(h.router.requestsInFlight().map(({ id }) => id)).toEqual(withdrawn ? [] : ["d_origin"]);
    expect(h.events.filter(({ kind }) => kind === "request.undelivered").map(({ msg }) => msg))
      .toEqual(withdrawn ? ["Claude was stopped before it took the request up"] : []);
  } finally { h.close(); }
});

it("reports the rebind note itself when the previous binding cannot withdraw a posted request", async () => {
  const previous = claudeFixture();
  const next = claudeFixture();
  const h = fixture({ agent: previous.adapter });
  try {
    h.words();
    await h.delegate("first");
    h.bind(next.adapter);
    h.router.onSessionBound({ sameSession: false, previous: { label: "previous", adapter: previous.adapter } });
    expect(h.events.find(({ kind }) => kind === "request.stopped-following")).toMatchObject({
      data: { reason: "re-bound", turn: null, sinceHandoverMs: 0 },
    });
    expect(h.voice.at(-1)?.content).toBe("Background only, nothing to say now. Agent Vox has stopped following this request. Claude already has it waiting in its session and picks it up there after its current work; its result appears only in that session's terminal, not on this call. Mention it only if the user asks about it.");
    expect(activeTimers(h)).toEqual([]);
  } finally { h.close(); }
});

it("preserves the platform-specific instruction lines that explain permission and receipt", () => {
  const context = { userName: "Mina", sessionLabel: "Parity fixture", cwd: "/repo" };
  const shell = new ShellAgentAdapter("shell");
  const claude = buildInstructions(context, claudePhrasebook);
  const remote = buildInstructions(context, shell.phrases);
  expect(claude).toContain('- An approval decision from "Mina" must be relayed to Claude (see the permission rule).');
  expect(claude).toContain("Once a note says it has started, say you are on it now.");
  expect(remote).toContain("- The user is answering a permission prompt or asking you to approve or deny one. If they can access their workspace, ask them to answer it there.");
  expect(remote).toContain("A transport handoff does not prove that the agent received the request or started work.");
  expect(remote).toContain('If "Mina" asks you to stop work, explain that the shell agent cannot be interrupted through this call.');
  expect(remote).not.toContain("Once a note says it has started, say you are on it now.");
});

it("uses the interrupting adapter for all waiting offers even if the first withdrawal changes the binding", async () => {
  const withdrawNext = vi.fn((_id: string) => false);
  const next = claudeFixture({ withdraw: withdrawNext });
  next.requireClaim();
  const withdraw = vi.fn((id: string) => {
    if (id === "d_origin") h.bind(next.adapter);
    return true;
  });
  const previous = claudeFixture({ withdraw });
  previous.requireClaim();
  const h = fixture({ agent: previous.adapter });
  try {
    h.words();
    await h.delegate("first");
    h.words("Inspect the build", 3000, 3500);
    await h.delegate("second", "d_second", 3600);
    h.router.onOutputTranscript({ type: "session.output_transcript.delta", event_id: "stop",
      delta: `${STOP_PHRASE}. `, start_ms: 4000, end_ms: 4500 });
    await Promise.resolve();
    await Promise.resolve();
    expect(withdraw.mock.calls).toEqual([["d_origin"], ["d_second"]]);
    expect(withdrawNext).not.toHaveBeenCalled();
    expect(h.events.filter(({ kind }) => kind === "request.undelivered").map(({ ids }) => ids?.request))
      .toEqual(["d_origin", "d_second"]);
    expect(activeTimers(h).filter(({ ms }) => ms === 10_000)).toEqual([]);
  } finally { h.close(); }
});

it("lapses a preserved request under the unbound default after a session clear", async () => {
  const claude = claudeFixture();
  const h = fixture({ agent: claude.adapter });
  try {
    h.words();
    await h.delegate("first");
    h.bind(null);
    h.router.onSessionCleared();
    fire(h, 10_000);
    expect(h.events.find(({ kind }) => kind === "request.undelivered")).toMatchObject({
      msg: "not confirmed 10000 ms after handover and the session is idle; withdrawing it",
      data: { reason: "idle", sinceHandoverMs: 10_000 }, durMs: 10_000,
    });
    expect(h.voice.at(-1)?.content).toBe("The request did not reach Claude Code: the session did not pick it up in time (it may be idle in a window that cannot be woken). Tell the user it was not received and offer to try again.");
  } finally { h.close(); }
});

it("retires a confirmed handoff on bridge shutdown and returns its notice to the bridge", async () => {
  const h = fixture();
  try {
    h.words();
    await h.delegate("first");
    const offer = await h.shell.listen("shell", 0);
    if (offer.outcome !== "request") throw new Error("expected a shell offer");
    expect(h.shell.validateDelivery(offer.deliveryId)).toBe(true);
    expect(h.shell.beginOutput(offer.deliveryId)).toBe(true);
    h.shell.confirmOutput(offer.deliveryId);
    const before = h.voice.length;
    expect(h.settle(h.call, "bridge-stopping")).toEqual([{
      kind: "handed-off",
      text: "The request about “Check the release” was handed to the host transport, but no further reply will be spoken.",
    }]);
    expect(h.voice.slice(before)).toEqual([]);
    expect(h.events.find(({ kind }) => kind === "request.stopped-following")).toMatchObject({
      msg: "shell delivery was confirmed; no further reply after bridge shutdown",
      data: { reason: "bridge-stopping", turn: 1, sinceHandoverMs: 0 },
    });
  } finally { h.close(); }
});

it("still arms the ordinary timer when an extension callback retires the request", async () => {
  const claude = claudeFixture();
  claude.requireClaim();
  const h = fixture({ agent: claude.adapter, deliveryConfirmMs: 700_000, emit: ({ kind }) => {
    if (kind === "request.confirm-extended") {
      h.router.onAgentEvent({ kind: "request.dropped", requestId: "d_origin", reason: "discarded during extension" });
    }
  } });
  try {
    h.words();
    await h.delegate("first");
    fire(h, 600_000, 10_000);
    expect(h.router.requestsInFlight()).toEqual([]);
    expect(h.events.find(({ kind }) => kind === "request.confirm-extended")).toMatchObject({
      data: { sinceHandoverMs: 10_000, windowMs: 590_000 },
    });
    expect(activeTimers(h).map(({ ms }) => ms)).toEqual([700_000]);
    const before = h.events.length;
    fire(h, 700_000);
    expect(h.events.slice(before)).toEqual([]);
    expect(activeTimers(h)).toEqual([]);
  } finally { h.close(); }
});

it("attributes shell receipt to its transport even when a take-up callback changes the binding", async () => {
  const next = claudeFixture();
  const h = fixture({ emit: ({ kind }) => {
    if (kind === "request.taken-up") h.bind(next.adapter);
  } });
  try {
    h.words();
    await h.delegate("first");
    const offer = await h.shell.listen("shell", 0);
    if (offer.outcome !== "request") throw new Error("expected a shell offer");
    expect(h.shell.validateDelivery(offer.deliveryId)).toBe(true);
    expect(h.shell.beginOutput(offer.deliveryId)).toBe(true);
    h.shell.confirmOutput(offer.deliveryId);
    expect(h.events.find(({ kind }) => kind === "request.entered")).toMatchObject({
      data: { via: "shell-output", sinceHandoverMs: 0 },
      msg: "request handed to the host transport or acknowledged by a matching reply",
    });
    expect(h.voice.at(-1)).toEqual({
      kind: "thinking", delegationId: "d_origin",
      content: "Background only, nothing to say now. The request that was queued is no longer waiting: Claude Code has started on it. It is not finished. Mention this only if asked whether it went through or how it is going.",
    });
  } finally { h.close(); }
});

it("records a pending shell capture that completes after rebind without handing it over", async () => {
  const next = claudeFixture();
  const h = fixture({ speechSettle: { quietMs: 400, capMs: 1500 } });
  const post = vi.spyOn(h.shell, "post");
  try {
    const pending = h.delegate("first");
    await Promise.resolve();
    h.bind(next.adapter);
    h.router.onSessionBound({ sameSession: false, previous: { label: "shell", adapter: h.shell } });
    h.shell.close();
    fire(h, 1500);
    await pending;

    expect(h.events.filter(({ kind }) => kind === "request.rebound-before-handover")).toEqual([{
      level: "debug", src: "router", kind: "request.rebound-before-handover",
      msg: "the bridge was re-bound while the request waited for the user's turn to end; it was not handed over",
      ids: { request: "d_origin" }, data: {},
    }]);
    expect(post).not.toHaveBeenCalled();
    expect(next.posted).toEqual([]);
    expect(h.voice).toEqual([]);
  } finally { h.close(); }
});

it("records one rebind event after a shell call drops during capture, without posting or appending", async () => {
  const events: EmitInput<EventKind>[] = [];
  const h = await shellBridge({ emit: (event) => { events.push(event); } });
  const shellPost = vi.spyOn(ShellAgentAdapter.prototype, "post");
  const claudePost = vi.spyOn(ClaudeCodeAdapter.prototype, "post");
  try {
    expect((await h.bind()).status).toBe(200);
    await h.call();
    h.voiceEvent({ event_id: "ev_ready", type: "session.started", session: { id: "live_1" } });
    const id = "d_pending";
    h.voiceEvent({ event_id: "ev_pending", type: "session.delegation.created", offset_ms: 1600,
      delegation: { id, target: "client", type: "delegation" } });
    const requestEvents = () => events.filter(({ ids }) => ids?.request === id).map(({ kind }) => kind);
    expect(requestEvents()).toContain("request.delegation-timing");

    h.dropCall("socket lost");
    h.server.bindSession({
      sessionId: "next", label: "Next", socketPath: join(tmpdir(), "unused-inbox.sock"),
      cwd: null, token: null, interrupt: { kind: "none" },
    });
    await expect.poll(requestEvents, { timeout: 3000 }).toContain("request.settled");

    expect(requestEvents().filter((kind) => kind === "request.rebound-before-handover")).toHaveLength(1);
    expect(shellPost).not.toHaveBeenCalled();
    expect(claudePost).not.toHaveBeenCalled();
    expect(h.voiceSends().filter((event) => "delegation_id" in event && event.delegation_id === id)).toEqual([]);
    expect(requestEvents()).not.toContain("voice.command.sent");
  } finally {
    shellPost.mockRestore();
    claudePost.mockRestore();
    await h.server.close();
  }
});

it("replaces a nearly expired confirmation timer with a fresh 10000 ms timer on reoffer", async () => {
  const claude = claudeFixture();
  claude.requireClaim();
  const h = fixture({ agent: claude.adapter });
  try {
    h.words();
    await h.delegate("first");
    fire(h, 10_000, 599_000);
    const previous = activeTimers(h)[0];
    expect(previous?.ms).toBe(1000);

    h.router.onAgentEvent({ kind: "request.reoffered", requestId: "d_origin" });

    expect(previous?.cancelled).toBe(true);
    expect(activeTimers(h).map(({ ms }) => ms)).toEqual([10_000]);
  } finally { h.close(); }
});

it("logs the original handover time at timeout and exact late hook and plugin receipt text", async () => {
  const claude = claudeFixture();
  claude.requireClaim();
  const h = fixture({ agent: claude.adapter });
  try {
    h.words();
    await h.delegate("first");
    h.advance(599_000);
    h.router.onAgentEvent({ kind: "request.reoffered", requestId: "d_origin" });
    fire(h, 10_000, 600_000);
    h.router.onAgentEvent({ kind: "turn.started", requestId: "d_origin" });
    h.router.onAgentEvent({ kind: "request.taken-up", requestId: "d_origin" });

    expect(h.events.filter(({ kind }) => kind === "request.stopped-following" || kind === "request.entered-late")).toEqual([
      {
        level: "warn", src: "router", kind: "request.stopped-following", ids: { request: "d_origin" },
        msg: "claimed prompt has not started within the delivery bound; no longer following it",
        data: { reason: "start-timeout", turn: null, sinceHandoverMs: 1_199_000 }, durMs: 1_199_000,
      },
      {
        level: "warn", src: "router", kind: "request.entered-late", ids: { request: "d_origin" },
        msg: "its UserPromptSubmit hook reports it entered, but the bridge was no longer waiting for it", data: { via: "hook" },
      },
      {
        level: "warn", src: "router", kind: "request.entered-late", ids: { request: "d_origin" },
        msg: "its plugin reports it entered, but the bridge was no longer waiting for it", data: { via: "plugin" },
      },
    ]);
  } finally { h.close(); }
});

it("posts once to the shell bound after cut preparation with the originating call token", async () => {
  const id = "d_origin";
  const replacement = "10000000-0000-4000-8000-000000000002";
  let binding: Promise<boolean> | undefined;
  const events: EmitInput<EventKind>[] = [];
  const h = await shellBridge({ emit: (event) => {
    events.push(event);
    if (event.kind !== "request.settled" || event.ids?.request !== id) return;
    // The session choice queues behind the cut's continuation and runs before handover.
    queueMicrotask(() => { binding = h.server.startShellSession(replacement); });
  } });
  const capture = vi.spyOn(ShellAgentAdapter.prototype, "capture");
  const post = vi.spyOn(ShellAgentAdapter.prototype, "post");
  try {
    expect((await h.bind()).status).toBe(200);
    expect((await h.call()).status).toBe(200);
    h.voiceEvent({ event_id: "ev_ready", type: "session.started", session: { id: "live_1" } });
    h.voiceEvent({ event_id: "ev_pending", type: "session.delegation.created", offset_ms: 1600,
      delegation: { id, target: "client", type: "delegation" } });
    h.voiceEvent({ event_id: "ev_input", type: "session.input_transcript.delta",
      delta: "Check the release", start_ms: 1000, end_ms: 1500 });
    h.dropCall("socket lost");

    await expect.poll(() => binding).toBe(true);
    await expect.poll(() => h.server.shellStatus()?.queued).toBe(1);
    expect(post.mock.calls.map(([request]) => request)).toEqual([{
      id, exchange: [{ speaker: "user", text: "Check the release" }],
    }]);
    const receiving = post.mock.contexts[0];
    if (!(receiving instanceof ShellAgentAdapter)) throw new Error("expected a receiving shell");
    expect(receiving.id).toBe(replacement);
    const offer = await receiving.listen(replacement, 0);
    if (offer.outcome !== "request") throw new Error("expected a shell offer");
    expect(receiving.validateDelivery(offer.deliveryId)).toBe(true);
    expect(receiving.beginOutput(offer.deliveryId)).toBe(true);
    receiving.confirmOutput(offer.deliveryId);
    const originatingCall = capture.mock.calls[0]?.[1];
    expect(typeof originatingCall).toBe("symbol");
    const deliver = vi.fn((_owner: symbol | undefined) => "no-live-call" as const);
    expect(receiving.reply(id, deliver)).toBe("no-live-call");
    expect(deliver.mock.calls).toEqual([[originatingCall, id]]);
    expect(await receiving.listen(replacement, 0)).toEqual({ outcome: "timeout" });

    const original = "10000000-0000-4000-8000-000000000001";
    const originalIds = { session: original, request: id };
    const replacementIds = { session: replacement, request: id };
    // Keep the full event shape while masking elapsed times from the real bridge clock.
    const trace = events.filter(({ ids }) => ids?.request === id).map((event) => ({
      ...event,
      msg: event.msg.replace(/^(waited |handed over in )\d+ ms/u, "$1<ms> ms"),
      data: {
        ...event.data,
        ...("waitedMs" in event.data && { waitedMs: "<ms>" }),
        ...("sinceHandoverMs" in event.data && { sinceHandoverMs: "<ms>" }),
      },
      ...(event.durMs === undefined ? {} : { durMs: "<ms>" }),
    }));
    expect(trace).toEqual([
      {
        level: "debug", src: "router", kind: "request.delegation-timing",
        msg: "delegated at 1600 ms; no user speech received yet",
        ids: { ...originalIds, call: "live_1" },
        data: { offsetMs: 1600, latestEndMinusOffsetMs: null },
      },
      {
        level: "debug", src: "router", kind: "request.settled",
        msg: "waited <ms> ms for the user's turn to end (0 fragments)",
        ids: originalIds,
        data: { waitedFor: "turn-end", waitedMs: "<ms>", fragments: 0, lastFragmentMs: null, capped: false },
      },
      {
        level: "info", src: "router", kind: "request.queued",
        msg: "queued for hand-over", ids: replacementIds, data: {}, durMs: "<ms>",
      },
      {
        level: "info", src: "router", kind: "request.handed-over",
        msg: 'handed over in <ms> ms (17 chars) "Check the release"; waiting for the session to confirm it',
        ids: replacementIds, data: { chars: 17, voiceLines: 0, voiceChars: 0 }, durMs: "<ms>",
      },
      {
        level: "info", src: "router", kind: "request.delivered",
        msg: "delivered; waiting for the session to take it up", ids: replacementIds, data: {}, durMs: "<ms>",
      },
      {
        level: "info", src: "router", kind: "voice.command.dropped",
        msg: 'the call that delegated the request has ended; dropped thinking: "The request is queued until the shell agent listens. Tell the user it is still …"',
        ids: replacementIds, data: { kind: "thinking", chars: 87 },
      },
      {
        level: "info", src: "router", kind: "request.taken-up",
        msg: "handed to the host transport; waiting for a shell reply",
        ids: replacementIds, data: { turn: 1 }, durMs: "<ms>",
      },
      {
        level: "info", src: "router", kind: "request.entered",
        msg: "request handed to the host transport or acknowledged by a matching reply",
        ids: replacementIds, data: { via: "shell-output", sinceHandoverMs: "<ms>" },
      },
      {
        level: "info", src: "router", kind: "request.turn-ended",
        msg: "The shell agent submitted a reply", ids: replacementIds, data: { summary: "silent" },
      },
      {
        level: "info", src: "router", kind: "request.answered",
        msg: "answered: turn 1 ended", ids: replacementIds, data: { turn: 1 }, durMs: "<ms>",
      },
      {
        level: "info", src: "router", kind: "voice.command.dropped",
        msg: 'the call that delegated the request has ended; dropped thinking: "The shell agent replied and its turn ended. No further result is pending for th…"',
        ids: replacementIds, data: { kind: "thinking", chars: 90 },
      },
    ]);
  } finally {
    capture.mockRestore();
    post.mockRestore();
    await h.server.close();
  }
});

it("reports a pending capture once across two shell settlements", async () => {
  const events: EmitInput<EventKind>[] = [];
  const h = await shellBridge({ emit: (event) => { events.push(event); } });
  const id = "d_pending";
  const replacement = "10000000-0000-4000-8000-000000000002";
  const delegation = vi.spyOn(DelegationRouter.prototype, "onDelegation");
  try {
    expect((await h.bind()).status).toBe(200);
    expect((await h.call()).status).toBe(200);
    h.voiceEvent({ event_id: "ev_ready", type: "session.started", session: { id: "live_1" } });
    h.voiceEvent({ event_id: "ev_pending", type: "session.delegation.created", offset_ms: 1600,
      delegation: { id, target: "client", type: "delegation" } });
    const cut = delegation.mock.results[0];
    if (cut?.type !== "return") throw new Error("expected pending delegation");

    const requestEvents = () => events.filter(({ ids }) => ids?.request === id);
    const drops = () => requestEvents().filter(({ kind }) => kind === "request.undelivered");
    expect(await h.server.endShellSession(h.sessionId)).toBe("handed-to-call");
    expect(drops()).toMatchObject([{
      msg: "the shell request was dropped before speech capture finished",
      data: { reason: "shell-session-ended", sinceHandoverMs: 0 },
    }]);
    h.dropCall("socket lost");
    expect(await h.server.startShellSession(replacement)).toBe(true);
    expect(await h.server.endShellSession(replacement)).toBe("none");
    expect(requestEvents().map(({ kind }) => kind)).not.toContain("request.settled");
    await cut.value;
    expect(drops()).toHaveLength(1);
    expect(requestEvents().map(({ kind }) => kind)).toEqual([
      "request.delegation-timing", "request.undelivered", "request.settled",
    ]);
  } finally {
    delegation.mockRestore();
    await h.server.close();
  }
});

it("drops the original capture without adding its notice to the replacement caller’s session-end append", async () => {
  const events: EmitInput<EventKind>[] = [];
  const h = await shellBridge({ emit: (event) => { events.push(event); } });
  const id = "d_pending_previous";
  const replacement = "10000000-0000-4000-8000-000000000002";
  const post = vi.spyOn(ShellAgentAdapter.prototype, "post");
  try {
    expect((await h.bind()).status).toBe(200);
    await h.call();
    h.voiceEvent({ event_id: "ev_ready", type: "session.started", session: { id: "live_1" } });
    h.voiceEvent({ event_id: "ev_pending", type: "session.delegation.created", offset_ms: 1600,
      delegation: { id, target: "client", type: "delegation" } });
    const requestEvents = () => events.filter(({ ids }) => ids?.request === id);
    expect(requestEvents().map(({ kind }) => kind)).toContain("request.delegation-timing");

    const originalSends = h.voiceSends();
    h.dropCall("socket lost");
    expect(await h.server.startShellSession(replacement)).toBe(true);
    expect((await h.call()).status).toBe(200);
    h.voiceEvent({ event_id: "ev_replacement_ready", type: "session.started", session: { id: "live_2" } });
    expect(await h.server.endShellSession(replacement)).toBe("handed-to-call");
    await expect.poll(() => requestEvents().map(({ kind }) => kind), { timeout: 3000 }).toContain("request.settled");

    expect(requestEvents().filter(({ kind }) => kind === "request.undelivered")).toMatchObject([{
      msg: "the shell request was dropped before speech capture finished",
      data: { reason: "shell-session-ended", sinceHandoverMs: 0 },
    }]);
    expect(requestEvents().map(({ kind }) => kind)).not.toContain("request.rebound-before-handover");
    expect(requestEvents().map(({ kind }) => kind)).not.toContain("voice.command.sent");
    expect(post).not.toHaveBeenCalled();
    const requestAppends = [...originalSends, ...h.voiceSends()]
      .filter((event) => "delegation_id" in event && event.delegation_id === id);
    expect(requestAppends).toEqual([]);
    expect(h.voiceSends().filter((event) => event.type === "session.commentary.append")
      .map(({ content }) => content)).toEqual([[
      "Do not delegate or promise more agent work. Speak this whole notice aloud exactly as written.",
      "The shell session ended. This call remains open, but I can’t take any more requests.",
    ].join("\n")]);
  } finally {
    post.mockRestore();
    h.dropCall("test finished");
    await h.server.close();
  }
});
