/**
 * Desktop and terminal presentation follow the accepted band decision: desktop has a compact
 * green call badge and worded controls; terminal keeps its live stripe. Glyphs use color emoji
 * on both surfaces, with receipt uncertainty based only on observed request delivery.
 *
 * @see the accepted 2026-11-07 band decision (2026-11-07 band decision and addenda 2 and 4)
 * @see ../../../docs/product-principles.md (4: truthful state; 6: deliberate presentation)
 */
import { expect, mock, test } from "claude-code/testing";

import type { VoiceStatus } from "../types";
import { liveState, standIn } from "./testing/fake-bridge";

/** A confirmed live call without warnings; presentation tests never contact a real bridge. */
const LIVE: VoiceStatus = {
  reachable: true,
  voiceMissing: [],
  boundLabel: "agentvox",
  boundHere: true,
  call: "live",
  muted: false,
  mutePending: false,
  pendingTool: null,
  remoteLink: "none",
  health: null,
  calling: null,
  question: null,
  callError: null,
  helpOpen: false,
};
/** The engine supplies the usable band body, already excluding its own right-edge toggle. */
const BAND = {
  plugin: "vox",
  component: "AbovePrompt",
  props: {
    hasSurvey: false,
    isWorking: false,
    maxRows: 4,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 4 },
    view: {},
  },
} as const;
/** The accepted green is independent of the host theme. */
const GREEN = "rgb(46,160,67)";

for (const muted of [false, true]) {
  test(`desktop has a local green badge and worded controls (muted ${String(muted)})`, async ($, on) => {
    on("state.get", (_, e) => ({
      value: { value: e.key === "status" ? { ...LIVE, muted } : null, version: 1 },
    }));
    const ui = await $.ui.mount({ ...BAND, surface: "desktop" });
    expect(
      (await ui.find({ type: "Text", text: muted ? /^On a call · muted$/ : /^On a call$/ }))?.props[
        "color"
      ],
    ).toBe("black");
    const badge = await ui.find({ key: "call-badge" });
    expect(badge?.props["backgroundColor"]).toBe(GREEN);
    expect(badge?.props["borderStyle"]).toBe("round");
    expect((await ui.find({ type: "Box", text: /On a call/ }))?.props["width"]).toBe(100);
    for (const row of (await ui.findAll({ type: "Box" })).filter(
      (box) => box.props["width"] === 100 || box.props["width"] === "100%",
    )) {
      expect(row.props["backgroundColor"]).toBeUndefined();
    }
    expect((await ui.find({ key: "page" }))?.props["label"]).toBe("Page");
    expect((await ui.find({ key: "mute" }))?.props["label"]).toBe(muted ? "Unmute" : "Mute");
    expect((await ui.find({ key: "hang-up" }))?.props["label"]).toBe("🛑 Hang up");
    // Button has no color prop. Its supported Text child supplies the label's red ink.
    expect((await ui.find({ type: "Text", text: /^🛑 Hang up$/ }))?.props["color"]).toBe("red");
    expect((await ui.find({ key: "help" }))?.props["label"]).toBe("ℹ️");
    expect(await ui.find({ type: "Text", text: /Voice active/ })).toBeUndefined();
    await ui.unmount();
  });
}

for (const [name, state, words] of [
  ["ready", { ...LIVE, call: "none" }, "Ready to call"],
  ["connecting", { ...LIVE, call: "connecting" }, "Connecting the call"],
  ["elsewhere", { ...LIVE, boundHere: false, boundLabel: "other-repo" }, "On a call in other-repo"],
] as const) {
  test(`desktop words its ${name} state without a live badge or stripe`, async ($, on) => {
    on("state.get", (_, e) => ({
      value: { value: e.key === "status" ? state : null, version: 1 },
    }));
    const ui = await $.ui.mount({ ...BAND, surface: "desktop" });
    expect(await ui.find({ type: "Text", text: words })).toBeDefined();
    expect(await ui.find({ key: "call-badge" })).toBeUndefined();
    for (const box of await ui.findAll({ type: "Box" }))
      expect(box.props["backgroundColor"]).toBeUndefined();
    await ui.unmount();
  });
}

for (const surface of ["terminal", "desktop"] as const) {
  test(`receipt uncertainty follows observed delivery, never a call start or unrelated session activity (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const initial = liveState("here");
    const session = initial.session;
    if (session === null) throw new Error("The fixture must have a bound session");
    const engine = standIn(on, "here", {
      ...initial,
      session: { ...session, activitySeen: false },
    });
    await $.session.start({ cwd: "/repo", surface, isInteractive: true });
    await clock.settle();
    expect((engine.stored("status") as VoiceStatus).health).toBeNull();
    engine.bridge.change({
      agent: { requests: [{ id: "new", delivery: "queued" }], lastEnded: null },
    });
    await clock.advance(1000);
    expect((engine.stored("status") as VoiceStatus).health).toBeNull();
    engine.bridge.change({
      agent: { requests: [{ id: "new", delivery: "delivered" }], lastEnded: null },
    });
    await clock.advance(1000);
    expect((engine.stored("status") as VoiceStatus).health?.known).toBe(false);
    const ui = await $.ui.mount({ ...BAND, surface });
    expect(await ui.find({ type: "Text", text: /^❓$/ })).toBeDefined();
    await ui.unmount();
    engine.bridge.change({ session: { ...session, activitySeen: true } });
    await clock.advance(1000);
    expect((engine.stored("status") as VoiceStatus).health?.known).toBe(false);
    engine.bridge.change({
      agent: { requests: [{ id: "new", delivery: "taken-up" }], lastEnded: null },
    });
    await clock.advance(1000);
    expect((engine.stored("status") as VoiceStatus).health).toBeNull();
    engine.bridge.change({
      agent: { requests: [{ id: "second", delivery: "delivered" }], lastEnded: null },
    });
    await clock.advance(1000);
    expect((engine.stored("status") as VoiceStatus).health?.known).toBe(false);
    engine.bridge.change({
      agent: { requests: [], lastEnded: { id: "second", delivery: "answered" } },
    });
    await clock.advance(1000);
    expect((engine.stored("status") as VoiceStatus).health).toBeNull();
  });

  for (const delivery of ["queued", "delivered"] as const) {
    test(`initial ${delivery} requests are baselined, but an observed queued-to-delivered transition counts (${surface})`, async ($, on) => {
      const clock = mock.clock(on, { now: 1_700_000_000_000 });
      const initial = liveState("here");
      const engine = standIn(on, "here", {
        ...initial,
        agent: { requests: [{ id: "old", delivery }], lastEnded: null },
      });
      await $.session.start({ cwd: "/repo", surface, isInteractive: true });
      await clock.settle();
      expect((engine.stored("status") as VoiceStatus).health).toBeNull();
      engine.bridge.change({
        agent: { requests: [{ id: "old", delivery: "delivered" }], lastEnded: null },
      });
      await clock.advance(1000);
      expect((engine.stored("status") as VoiceStatus).health?.known ?? null).toBe(
        delivery === "queued" ? false : null,
      );
    });
  }

  for (const boundary of [
    "call",
    "connecting",
    "ending",
    "reconnect",
    "run",
    "session",
    "session-recovery",
  ] as const) {
    test(`a ${boundary} boundary baselines retained delivery instead of claiming it was sent in this call (${surface})`, async ($, on) => {
      const clock = mock.clock(on, { now: 1_700_000_000_000 });
      const initial = liveState("here");
      const engine = standIn(on, "here", initial);
      await $.session.start({ cwd: "/repo", surface, isInteractive: true });
      await clock.settle();
      engine.bridge.change({
        agent: { requests: [{ id: "retained", delivery: "delivered" }], lastEnded: null },
      });
      await clock.advance(1000);
      expect((engine.stored("status") as VoiceStatus).health?.known).toBe(false);
      if (boundary === "call" || boundary === "connecting" || boundary === "ending") {
        engine.bridge.change({
          call: {
            phase: boundary === "call" ? "idle" : boundary,
            media: "laptop",
            placement: null,
          },
        });
        await clock.advance(1000);
        engine.bridge.change({ call: initial.call });
      } else if (boundary === "reconnect") {
        engine.bridge.down = true;
        await clock.advance(1000);
        engine.bridge.down = false;
      } else if (boundary === "session-recovery") {
        const session = initial.session;
        if (session === null) throw new Error("The fixture must have a bound session");
        engine.bridge.change({ session: { ...session, reachable: false } });
        await clock.advance(1000);
        expect((engine.stored("status") as VoiceStatus).health).toEqual({
          text: "Claude's session isn't answering",
          known: true,
        });
        engine.bridge.change({ session });
      } else if (boundary === "run") {
        engine.bridge.restart("run-2", engine.bridge.state);
      } else {
        engine.sessionId = "other";
        const session = initial.session;
        if (session === null) throw new Error("The fixture must have a bound session");
        engine.bridge.change({ session: { ...session, id: "other" } });
      }
      await clock.advance(5000);
      expect((engine.stored("status") as VoiceStatus).health).toBeNull();
    });
  }
}

for (const surface of ["terminal", "desktop"] as const) {
  for (const failure of ["unreachable", "undelivered"] as const) {
    test(`known ${failure} warning survives the conservative receipt baseline (${surface})`, async ($, on) => {
      const clock = mock.clock(on, { now: 1_700_000_000_000 });
      const initial = liveState("here");
      const session = initial.session;
      if (session === null) throw new Error("The fixture must have a bound session");
      const engine = standIn(on, "here", {
        ...initial,
        session: { ...session, reachable: failure !== "unreachable", activitySeen: false },
        agent: {
          requests: [],
          lastEnded: failure === "undelivered" ? { id: "old", delivery: "undelivered" } : null,
        },
      });
      await $.session.start({ cwd: "/repo", surface, isInteractive: true });
      await clock.settle();
      expect((engine.stored("status") as VoiceStatus).health).toEqual({
        text:
          failure === "unreachable"
            ? "Claude's session isn't answering"
            : "Claude didn't receive your last request",
        known: true,
      });
    });
  }
}

for (const [name, status, caption, detail] of [
  [
    "can't call",
    { ...LIVE, call: "none", callError: "Can't call: cannot find Agent Vox. Install it." },
    " Can't call",
    "Can't call: cannot find Agent Vox. Install it.",
  ],
  [
    "permission",
    { ...LIVE, pendingTool: "Bash" },
    " Waiting for your permission",
    "Waiting for your permission: Bash",
  ],
  [
    "uncertain receipt",
    {
      ...LIVE,
      health: { text: "Can't tell yet whether Claude is receiving your requests", known: false },
    },
    " Can't tell yet",
    "Can't tell yet whether Claude is receiving your requests",
  ],
] as const) {
  test(`desktop uses a short ${name} caption and retains the full explanation on hover`, async ($, on) => {
    on("state.get", (_, e) => ({
      value: { value: e.key === "status" ? status : null, version: 1 },
    }));
    const ui = await $.ui.mount({ ...BAND, surface: "desktop" });
    expect(await ui.find({ type: "Text", text: new RegExp(`^${caption}$`) })).toBeDefined();
    expect(await ui.find({ type: "Text", text: ` ${detail}` })).toBeDefined();
    await ui.unmount();
  });
}
