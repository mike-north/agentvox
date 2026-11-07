/**
 * The voice band above the prompt: while a call is live on this session it says what the call
 * is doing and offers its buttons, without printing the companion page's address (the Show page
 * button reaches the page). Mute and hang up are surface-contract commands posted for a poll
 * answer (packages/server src/http/commands-api.ts).
 */
import { expect, test } from "claude-code/testing";

import type { VoiceStatus } from "../types";

const SURFACES = ["terminal", "desktop"] as const;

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

for (const surface of SURFACES) {
  test(`a live call's band shows its state and buttons but no page address (${surface})`, async ($, on) => {
    on("state.get", (_, e) => ({
      value: { value: e.key === "status" ? LIVE : null, version: 1 },
    }));
    const ui = await $.ui.mount({ ...BAND, surface });
    // The band no longer draws a name.
    expect(await ui.find({ type: "Text", text: /Agent Vox/ })).toBeUndefined();
    // A call in progress is a phone (black on the green stripe), not a word; the band draws no wheel of its own.
    expect((await ui.find({ type: "Text", text: /^🟢📞$/ }))?.props["color"]).toBe(surface === "terminal" ? "black" : "green");
    expect(await ui.find({ type: "Text", text: /listening/ })).toBeUndefined();
    expect(await ui.find({ type: "Text", text: /[◥◢◣◤]/ })).toBeUndefined();
    // Each control is one glyph, and the glyph is its whole label, drawn plain (no brackets).
    for (const key of ["page", "mute", "hang-up", "help"]) {
      expect((await ui.find({ key }))?.props["plain"]).toBe(surface === "terminal" || key === "help" ? true : undefined);
    }
    expect((await ui.find({ key: "page" }))?.props["label"]).toBe(surface === "terminal" ? "🌐" : "Page");
    expect((await ui.find({ key: "hang-up" }))?.props["label"]).toBe(surface === "terminal" ? "🛑" : "🛑 Hang up");
    expect(await ui.find({ type: "Text", text: /127\.0\.0\.1|http/ })).toBeUndefined();
    expect(await ui.find({ type: "Link" })).toBeUndefined();
    await ui.unmount();
  });
}

for (const surface of SURFACES) {
  test(`the microphone toggle shows the call's mute state and sends the bridge a command for the other (${surface})`, async ($, on) => {
    let muted = false;
    // The band writes its pending cue on a press, so the stand-in keeps what is written.
    const written = new Map<string, { value: unknown; version: number }>();
    on("state.get", (_, e) => ({
      value: written.get(e.key) ?? {
        value: e.key === "status" ? { ...LIVE, muted } : null,
        version: 1,
      },
    }));
    on("state.set", (_, e) => {
      const version = (written.get(e.key)?.version ?? 1) + 1;
      written.set(e.key, { value: e.value, version });
      return { value: { isSet: true as const, version } };
    });
    const posted: unknown[] = [];
    on("http.fetch", (_, e) => {
      posted.push({
        url: e.url,
        body: e.init?.body === undefined ? null : JSON.parse(String(e.init.body)),
      });
      return { value: { status: 200, ok: true, headers: {}, text: '{"ok":true}' } };
    });
    const live = await $.ui.mount({ ...BAND, surface });
    expect((await live.find({ key: "mute" }))?.props["label"]).toBe(surface === "terminal" ? "🎙️" : "Mute");
    await live.press({ key: "mute" });
    expect(posted).toMatchObject([
      {
        url: "http://127.0.0.1:7331/api/surface/commands",
        body: {
          surface: { host: "claude-code", role: "control" },
          command: { type: "command", name: "call.setMuted", args: { muted: true } },
          answer: "poll",
        },
      },
    ]);
    await live.unmount();

    muted = true;
    written.clear();
    const quiet = await $.ui.mount({ ...BAND, surface });
    expect((await quiet.find({ key: "mute" }))?.props["label"]).toBe(surface === "terminal" ? "🔇" : "Unmute");
    expect((await quiet.find({ type: "Text", text: /muted/ }))?.text).toBe(surface === "terminal" ? " On a call here, muted" : "On a call · muted");
    await quiet.unmount();
  });
}

/** A band row: the root sized to the columns the toggle leaves (the engine's usable 100), or a full-width help row inside it. */
const isBandRow = (box: { props: Record<string, unknown> }): boolean => box.props["width"] === "100%" || box.props["width"] === 100;

/** The stripe's documented colour: a green, raw so it reads the same on light and dark themes. */
const LIVE_GREEN = "rgb(46,160,67)";

const NO_STRIPE_STATES: readonly (readonly [string, VoiceStatus])[] = [
  ["idle, ready to call", { ...LIVE, call: "none" }],
  ["no bridge is running", { ...LIVE, reachable: false, boundHere: false, call: "none" }],
  ["a call is connecting here", { ...LIVE, call: "connecting" }],
  ["a call is live in another session", { ...LIVE, boundHere: false }],
  ["the hang-up question is asked", { ...LIVE, boundHere: false, question: { call: "live", label: "other", starting: false, phone: false } }],
];

for (const surface of SURFACES) {
  for (const helpOpen of [false, true]) {
    test(`a call live on this session uses a terminal stripe and a desktop badge (${surface}, help ${helpOpen ? "open" : "closed"})`, async ($, on) => {
      on("state.get", (_, e) => ({ value: { value: e.key === "status" ? { ...LIVE, helpOpen } : null, version: 1 } }));
      const ui = await $.ui.mount({ ...BAND, surface });
      const rows = (await ui.findAll({ type: "Box" })).filter(isBandRow);
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) expect(row.props["backgroundColor"]).toBe(surface === "terminal" ? LIVE_GREEN : undefined);
      if (!helpOpen) {
        // A green phone would vanish on the stripe, so it is drawn black there.
        expect((await ui.find({ type: "Text", text: /^🟢📞$/ }))?.props["color"]).toBe(surface === "terminal" ? "black" : "green");
      }
      await ui.unmount();
    });
  }

  for (const [name, status] of NO_STRIPE_STATES) {
    test(`no stripe is drawn when ${name} (${surface})`, async ($, on) => {
      on("state.get", (_, e) => ({ value: { value: e.key === "status" ? status : null, version: 1 } }));
      const ui = await $.ui.mount({ ...BAND, surface });
      const rows = (await ui.findAll({ type: "Box" })).filter(isBandRow);
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) expect(row.props["backgroundColor"]).toBeUndefined();
      await ui.unmount();
    });
  }
}
