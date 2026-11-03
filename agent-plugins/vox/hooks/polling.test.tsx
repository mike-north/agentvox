/**
 * The band as a `control` surface on the polling transport: it reads the bridge state from
 * `/api/surface/snapshot` under one surface id made when the module loads, sends every control
 * as a `command` envelope with `answer: "poll"`, and draws only what the bridge has confirmed.
 *
 * - Cadence: a poll every second while the bridge is bound to this session (or a command waits
 *   for its answer), otherwise every five seconds; claims every second only when bound here.
 * - Cursors: `since` and `seen` name what the band holds; a new bridge run voids both, and every
 *   pending command, before its state is drawn.
 * - Bind here: only the button's press sends `session.bind`, never a tick, a state change, a
 *   session change or session start (Mike's answer to Q3).
 * - Mute: the bridge's value with a pending cue from the press until the ack and a state at its
 *   revision arrive; never flipped before.
 *
 * @see ../../../docs/plans/2026-11-02-architecture-plan.md (Tasks 20 and 21)
 * @see ../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("The cycle every surface follows", "Transports")
 */
import { expect, mock, test } from "claude-code/testing";

import type { VoiceStatus } from "../types";
import { idleState, liveState, standIn, type Engine } from "./testing/fake-bridge";

const SURFACES = ["terminal", "desktop"] as const;
const HERE = "sess-here";
const ELSEWHERE = "sess-elsewhere";
const PAGE = "http://127.0.0.1:7331";

const BAND = {
  plugin: "vox",
  component: "AbovePrompt",
  requestId: "above-prompt",
  props: {
    hasSurvey: false,
    isWorking: false,
    maxRows: 10,
    bodyColumns: 120,
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
} as const;

/** Routes the band must never use again: the surface contract replaced them. */
const LEGACY_PATHS = [
  "/api/state",
  "/api/voice/mute",
  "/api/voice/end",
  "/api/page/focus",
  "/api/bind",
];

function status(engine: Engine): VoiceStatus | null {
  return engine.stored("status") as VoiceStatus | null;
}

for (const surface of SURFACES) {
  const start = { cwd: "/repo", surface, isInteractive: true } as const;

  test(`the first poll reads the surface snapshot as one control surface, and no legacy route is used (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, liveState(HERE));
    await $.session.start(start);
    await clock.settle();

    const [first] = engine.bridge.polls();
    expect(first?.method).toBe("GET");
    const surfaceId = first?.query["surfaceId"] ?? "";
    expect(surfaceId).not.toBe("");
    // The first poll names who is asking and nothing it holds.
    expect(first?.query).toEqual({ host: "claude-code", role: "control", surfaceId });

    const ui = await $.ui.mount({ ...BAND, surface });
    await ui.press({ key: "mute" });
    await ui.press({ key: "open" });
    await ui.press({ key: "disconnect" });
    await ui.unmount();
    await clock.advance(3000);

    for (const posted of engine.bridge.commands()) {
      expect(posted.surface).toEqual({ host: "claude-code", role: "control", id: surfaceId });
    }
    for (const poll of engine.bridge.polls()) expect(poll.query["surfaceId"]).toBe(surfaceId);
    for (const path of engine.bridge.hits.map((hit) => hit.path))
      expect(LEGACY_PATHS).not.toContain(path);
  });

  test(`a changed state redraws the band and an unchanged poll leaves it alone (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, idleState(HERE));
    await $.session.start(start);
    await clock.settle();
    expect(status(engine)?.voiceConnected).toBe(false);

    engine.bridge.change({ call: { phase: "live", media: "laptop" } });
    await clock.advance(1000);
    expect(status(engine)?.voiceConnected).toBe(true);
    const ui = await $.ui.mount({ ...BAND, surface });
    expect((await ui.find({ type: "Text", text: /^☎$/ }))?.props["color"]).toBe("green");
    await ui.unmount();

    // The band names the run and revision it holds, so the bridge leaves the state out.
    const stored = status(engine);
    await clock.advance(1000);
    const last = engine.bridge.polls().at(-1);
    expect(last?.query["run"]).toBe("run-1");
    expect(last?.query["since"]).toBe("1");
    expect(status(engine)).toEqual(stored);
  });

  test(`a new bridge run replaces the old state even at a lower revision (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, idleState(HERE));
    await $.session.start(start);
    for (let rev = 0; rev < 5; rev += 1) engine.bridge.change({ muted: false });
    engine.bridge.change({ call: { phase: "live", media: "laptop" } });
    await clock.advance(1000);
    expect(status(engine)?.voiceConnected).toBe(true);

    engine.bridge.restart("run-2", idleState(HERE), 2);
    await clock.advance(1000);
    expect(status(engine)?.voiceConnected).toBe(false);
    await clock.advance(1000);
    const last = engine.bridge.polls().at(-1);
    expect(last?.query).toMatchObject({ run: "run-2", since: "2", seen: "0" });
  });

  test(`a bound band polls each second and claims each second (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, idleState(HERE));
    await $.session.start(start);
    for (let second = 0; second < 5; second += 1) await clock.advance(1000);

    expect(engine.bridge.polls().length).toBe(6);
    expect(engine.bridge.otherPaths().filter((path) => path === "/api/requests/claim").length).toBe(
      5,
    );
  });

  test(`an unbound band polls only every five seconds and never claims (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, idleState(null));
    await $.session.start(start);
    await clock.settle();
    const times: number[] = [];
    let seen = engine.bridge.polls().length;
    for (let second = 1; second <= 9; second += 1) {
      await clock.advance(1000);
      if (engine.bridge.polls().length > seen) times.push(second);
      seen = engine.bridge.polls().length;
    }
    expect(engine.bridge.polls().length).toBe(2);
    expect(times).toEqual([5]);
    expect(engine.bridge.otherPaths()).toEqual([]);
  });

  test(`a band bound to another session polls only every five seconds (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, liveState(ELSEWHERE));
    await $.session.start(start);
    for (let second = 0; second < 6; second += 1) await clock.advance(1000);
    expect(engine.bridge.polls().length).toBe(2);
    expect(engine.bridge.otherPaths()).toEqual([]);
  });

  test(`a /clear changes whether the band is bound here, not its surface id (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, "sess-before-clear", idleState(HERE));
    await $.session.start(start);
    await clock.settle();
    expect(status(engine)?.boundHere).toBe(false);
    const surfaceId = engine.bridge.polls()[0]?.query["surfaceId"];

    engine.sessionId = HERE;
    await clock.advance(1000);
    expect(status(engine)?.boundHere).toBe(true);
    await clock.advance(1000);
    // Bound here now, so it polls each second, under the same id.
    expect(engine.bridge.polls().length).toBe(3);
    for (const poll of engine.bridge.polls()) expect(poll.query["surfaceId"]).toBe(surfaceId);
  });

  test(`mute shows the bridge's value with a pending cue until the ack and its state arrive (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, liveState(HERE));
    await $.session.start(start);
    await clock.settle();

    const before = await $.ui.mount({ ...BAND, surface });
    expect((await before.find({ key: "mute" }))?.props["label"]).toBe("🎙");
    expect(await before.find({ type: "Text", text: /^…$/ })).toBeUndefined();
    await before.press({ key: "mute" });
    await before.unmount();

    const [posted] = engine.bridge.commands();
    expect(posted).toEqual({
      surface: {
        host: "claude-code",
        role: "control",
        id: engine.bridge.polls()[0]?.query["surfaceId"],
      },
      command: {
        type: "command",
        id: posted?.command.id,
        name: "call.setMuted",
        args: { muted: true },
      },
      answer: "poll",
    });
    const commandId = posted?.command.id ?? "";
    expect(commandId).not.toBe("");

    // Pressed: the old glyph, with the cue.
    const pressed = await $.ui.mount({ ...BAND, surface });
    expect((await pressed.find({ key: "mute" }))?.props["label"]).toBe("🎙");
    expect(await pressed.find({ type: "Text", text: /^…$/ })).toBeDefined();
    await pressed.unmount();

    // Acked at a revision the band's state has not reached: still the old glyph, still pending.
    engine.bridge.answer({ type: "ack", commandId, rev: 1 });
    await clock.advance(1000);
    const acked = await $.ui.mount({ ...BAND, surface });
    expect((await acked.find({ key: "mute" }))?.props["label"]).toBe("🎙");
    expect(await acked.find({ type: "Text", text: /^…$/ })).toBeDefined();
    await acked.unmount();
    // The answer was processed once, so the next poll says so.
    await clock.advance(1000);
    expect(engine.bridge.polls().at(-1)?.query["seen"]).toBe("1");

    engine.bridge.change({ muted: true });
    await clock.advance(1000);
    const confirmed = await $.ui.mount({ ...BAND, surface });
    expect((await confirmed.find({ key: "mute" }))?.props["label"]).toBe("🔇");
    expect(await confirmed.find({ type: "Text", text: /^…$/ })).toBeUndefined();
    expect((await confirmed.find({ type: "Text", text: /muted/ }))?.text).toBe(" · muted");
    await confirmed.unmount();
    expect(new Set(engine.bridge.commands().map((c) => c.command.id))).toEqual(
      new Set([commandId]),
    );
  });

  test(`a rejected mute toasts its message and leaves the bridge's value drawn (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, liveState(HERE));
    await $.session.start(start);
    await clock.settle();
    const ui = await $.ui.mount({ ...BAND, surface });
    await ui.press({ key: "mute" });
    await ui.unmount();
    const commandId = engine.bridge.commands()[0]?.command.id ?? "";

    engine.bridge.answer({
      type: "rejected",
      commandId,
      reason: "not-allowed-now",
      message: "There is no call to mute.",
    });
    await clock.advance(1000);
    expect(engine.toasts).toEqual(["There is no call to mute."]);
    const after = await $.ui.mount({ ...BAND, surface });
    expect((await after.find({ key: "mute" }))?.props["label"]).toBe("🎙");
    expect(await after.find({ type: "Text", text: /^…$/ })).toBeUndefined();
    await after.unmount();
  });

  test(`a command whose post failed is retried with the same id (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, liveState(HERE));
    await $.session.start(start);
    await clock.settle();
    engine.bridge.refuseCommands = true;
    const ui = await $.ui.mount({ ...BAND, surface });
    await ui.press({ key: "mute" });
    await ui.unmount();
    engine.bridge.refuseCommands = false;
    await clock.advance(1000);

    const ids = engine.bridge.commands().map((c) => c.command.id);
    expect(ids.length).toBe(2);
    expect(ids[1]).toBe(ids[0]);
    expect(engine.toasts).toEqual([]);
  });

  test(`a new bridge run drops a pending command without resending it (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, liveState(HERE));
    await $.session.start(start);
    await clock.settle();
    const ui = await $.ui.mount({ ...BAND, surface });
    await ui.press({ key: "mute" });
    await ui.unmount();
    const sent = engine.bridge.commands().length;

    engine.bridge.restart("run-2", liveState(HERE));
    await clock.advance(1000);
    await clock.advance(1000);
    expect(engine.bridge.commands().length).toBe(sent);
    expect(status(engine)?.mutePending).toBe(false);
    const after = await $.ui.mount({ ...BAND, surface });
    expect(await after.find({ type: "Text", text: /^…$/ })).toBeUndefined();
    await after.unmount();
  });

  test(`hang-up sends call.hangUp (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, liveState(HERE));
    await $.session.start(start);
    await clock.settle();
    const ui = await $.ui.mount({ ...BAND, surface });
    await ui.press({ key: "disconnect" });
    await ui.unmount();
    const [posted] = engine.bridge.commands();
    expect(posted?.command).toEqual({
      type: "command",
      id: posted?.command.id,
      name: "call.hangUp",
      args: {},
    });
    expect(posted?.answer).toBe("poll");
  });

  test(`Open page sends page.focus and opens the page only when no tab took focus (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, liveState(HERE));
    await $.session.start(start);
    await clock.settle();

    const first = await $.ui.mount({ ...BAND, surface });
    await first.press({ key: "open" });
    await first.unmount();
    const [focused] = engine.bridge.commands();
    expect(focused?.command).toEqual({
      type: "command",
      id: focused?.command.id,
      name: "page.focus",
      args: {},
    });
    expect(focused?.answer).toBe("poll");
    engine.bridge.answer({
      type: "ack",
      commandId: focused?.command.id ?? "",
      rev: 0,
      result: { focused: true },
    });
    await clock.advance(1000);
    expect(engine.processes).toEqual([]);

    const second = await $.ui.mount({ ...BAND, surface });
    await second.press({ key: "open" });
    await second.unmount();
    const unfocused = engine.bridge.commands().at(-1);
    engine.bridge.answer({
      type: "ack",
      commandId: unfocused?.command.id ?? "",
      rev: 0,
      result: { focused: false },
    });
    await clock.advance(1000);
    expect(engine.processes).toEqual([["open", PAGE]]);
  });

  test(`Open page tells where the page is when the bridge does not answer (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, liveState(HERE));
    await $.session.start(start);
    await clock.settle();
    engine.bridge.refuseCommands = true;
    const ui = await $.ui.mount({ ...BAND, surface });
    await ui.press({ key: "open" });
    await ui.unmount();
    expect(engine.toasts).toEqual([`Open ${PAGE} in your browser`]);
    await clock.advance(1000);
    // A focus is not retried later: the page jumping forward then would surprise.
    expect(engine.bridge.commands().length).toBe(1);
  });

  // Regression: a refused focus dropped every pending command, so a mute still waiting for its
  // answer lost its cue and was never posted again.
  test(`a refused Open page leaves another pending command alone (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, liveState(HERE));
    await $.session.start(start);
    await clock.settle();
    engine.bridge.refuseCommands = true;
    const ui = await $.ui.mount({ ...BAND, surface });
    await ui.press({ key: "mute" });
    await ui.press({ key: "open" });
    await ui.unmount();
    expect(status(engine)?.mutePending).toBe(true);

    engine.bridge.refuseCommands = false;
    await clock.advance(1000);
    const names = engine.bridge.commands().map((c) => c.command.name);
    expect(names).toEqual(["call.setMuted", "page.focus", "call.setMuted"]);
  });

  for (const [shape, state] of [
    ["unbound", idleState(null)],
    ["bound to another session", liveState(ELSEWHERE)],
  ] as const) {
    test(`only pressing Bind here sends session.bind: ${shape} (${surface})`, async ($, on) => {
      const clock = mock.clock(on, { now: 1_700_000_000_000 });
      const engine = standIn(on, "sess-first", state);
      await $.session.start(start);
      // Ticks, state changes and session changes: none of them binds.
      for (let second = 0; second < 6; second += 1) await clock.advance(1000);
      engine.bridge.change({ call: { phase: "connecting", media: "laptop" } });
      engine.sessionId = HERE;
      for (let second = 0; second < 6; second += 1) await clock.advance(1000);
      engine.bridge.change({ call: { phase: "idle", media: null } });
      for (let second = 0; second < 6; second += 1) await clock.advance(1000);
      expect(engine.bridge.commands()).toEqual([]);

      const ui = await $.ui.mount({ ...BAND, surface });
      expect((await ui.find({ key: "bind-here" }))?.props["label"]).toBe("Bind here");
      await ui.press({ key: "bind-here" });
      await ui.unmount();

      const binds = engine.bridge.commands();
      expect(binds.length).toBe(1);
      expect(binds[0]?.command).toEqual({
        type: "command",
        id: binds[0]?.command.id,
        name: "session.bind",
        args: { sessionId: HERE },
      });
      expect(binds[0]?.answer).toBe("poll");

      // The bridge binds, and the band is then bound here; nothing sends another bind.
      engine.bridge.change({ session: idleState(HERE).session });
      engine.bridge.answer({
        type: "ack",
        commandId: binds[0]?.command.id ?? "",
        rev: engine.bridge.rev,
      });
      for (let second = 0; second < 6; second += 1) await clock.advance(1000);
      expect(status(engine)?.boundHere).toBe(true);
      expect(engine.bridge.commands().length).toBe(1);
      const bound = await $.ui.mount({ ...BAND, surface });
      expect(await bound.find({ key: "bind-here" })).toBeUndefined();
      await bound.unmount();
    });
  }

  test(`a band bound here offers no Bind here (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    standIn(on, HERE, idleState(HERE));
    await $.session.start(start);
    await clock.settle();
    const ui = await $.ui.mount({ ...BAND, surface });
    expect(await ui.find({ key: "bind-here" })).toBeUndefined();
    await ui.unmount();
  });

  test(`a phone-owned call reads as the remote page joined (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    standIn(on, HERE, liveState(HERE, { call: { phase: "live", media: "phone" } }));
    await $.session.start(start);
    await clock.settle();
    const ui = await $.ui.mount({ ...BAND, surface });
    expect((await ui.find({ type: "Text", text: /remote page joined/ }))?.text).toBe(
      " · remote page joined",
    );
    await ui.unmount();
  });

  test(`a waiting remote link reads as ready, only where remote links are configured (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const link = { id: "l-1", expiresAt: "2026-11-03T12:00:00.000Z" };
    const engine = standIn(on, HERE, { ...idleState(HERE), remoteLink: link });
    await $.session.start(start);
    await clock.settle();
    const ready = await $.ui.mount({ ...BAND, surface });
    expect((await ready.find({ type: "Text", text: /remote link ready/ }))?.text).toBe(
      "remote link ready · waiting for the phone",
    );
    await ready.unmount();

    engine.bridge.change({ features: { remoteLinks: false } });
    await clock.advance(1000);
    expect(status(engine)?.remoteLink).toBe("none");
  });

  for (const [shape, body] of [
    ["not JSON", "{not json"],
    [
      "a state with an unknown field",
      JSON.stringify({
        run: "run-1",
        rev: 1,
        state: { ...liveState(HERE), voiceConnected: true },
        answers: [],
      }),
    ],
    [
      "an answer of an unknown kind",
      JSON.stringify({
        run: "run-1",
        rev: 1,
        state: liveState(HERE),
        answers: [{ seq: 1, envelope: { type: "event" } }],
      }),
    ],
  ] as const) {
    test(`a malformed poll answer makes the band offline, never partly trusted: ${shape} (${surface})`, async ($, on) => {
      const clock = mock.clock(on, { now: 1_700_000_000_000 });
      const engine = standIn(on, HERE, idleState(HERE));
      on("ui.render", { component: "AbovePrompt" }, ($, e) => {
        const { Box } = $.ui.resolve(e);
        return <Box />;
      });
      engine.bridge.pollBody = body;
      await $.session.start(start);
      await clock.settle();
      expect(status(engine)?.reachable).toBe(false);
      const ui = await $.ui.mount({ ...BAND, surface });
      expect(await ui.find({ type: "Text", text: /voice/ })).toBeUndefined();
      await ui.unmount();
      expect(engine.toasts).toEqual([]);
    });
  }

  test(`a stopped bridge keeps an unbound band quiet: one poll every five seconds, no toasts (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, idleState(null));
    engine.bridge.down = true;
    await $.session.start(start);
    for (let second = 0; second < 10; second += 1) await clock.advance(1000);
    expect(engine.bridge.polls().length).toBe(3);
    expect(engine.bridge.otherPaths()).toEqual([]);
    expect(engine.toasts).toEqual([]);
    expect(status(engine)?.reachable).toBe(false);
  });
}
