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
    // The band names itself first, dim, so its marks read as Agent Vox's.
    expect((await ui.find({ type: "Text", text: /^Agent Vox$/ }))?.props["dimColor"]).toBe(true);
    // A call in progress is a green phone, not a word; the band draws no wheel of its own.
    expect((await ui.find({ type: "Text", text: /^☎$/ }))?.props["color"]).toBe("green");
    expect(await ui.find({ type: "Text", text: /listening/ })).toBeUndefined();
    expect(await ui.find({ type: "Text", text: /[◥◢◣◤]/ })).toBeUndefined();
    // Each control is one glyph, and the glyph is its whole label, drawn plain (no brackets).
    for (const key of ["page", "mute", "hang-up", "help"]) {
      expect((await ui.find({ key }))?.props["plain"]).toBe(true);
    }
    expect((await ui.find({ key: "page" }))?.props["label"]).toBe("🌐");
    expect((await ui.find({ key: "hang-up" }))?.props["label"]).toBe("☎");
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
    expect((await live.find({ key: "mute" }))?.props["label"]).toBe("🎙");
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
    expect((await quiet.find({ key: "mute" }))?.props["label"]).toBe("🔇");
    expect((await quiet.find({ type: "Text", text: /muted/ }))?.text).toBe(" On a call here, muted");
    await quiet.unmount();
  });
}
