/**
 * The voice band above the prompt: while a call is live on this session it says what the call
 * is doing and offers its buttons, without printing the companion page's address (the Open page
 * button reaches the page).
 */
import { expect, test } from "claude-code/testing";

import type { VoiceStatus } from "../types";

const SURFACES = ["terminal", "desktop"] as const;

const LIVE: VoiceStatus = {
  reachable: true,
  boundLabel: "agentvox",
  boundHere: true,
  voiceConnected: true,
  muted: false,
  working: false,
  pendingTool: null,
  remoteLink: "none",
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
    // A call in progress is a green phone, not a word; idle, the wheel is not drawn.
    expect((await ui.find({ type: "Text", text: /^☎$/ }))?.props["color"]).toBe("green");
    expect(await ui.find({ type: "Text", text: /listening/ })).toBeUndefined();
    expect(await ui.find({ type: "Text", text: /[◥◢◣◤]/ })).toBeUndefined();
    // The controls are glyphs whose labels name them.
    expect((await ui.find({ key: "open" }))?.props["label"]).toBe("Open page");
    expect((await ui.find({ key: "disconnect" }))?.props["label"]).toBe("Hang up");
    expect(await ui.find({ type: "Text", text: /127\.0\.0\.1|http/ })).toBeUndefined();
    expect(await ui.find({ type: "Link" })).toBeUndefined();
    await ui.unmount();
  });
}

for (const surface of SURFACES) {
  test(`the microphone toggle shows the call's mute state and asks the bridge for the other (${surface})`, async ($, on) => {
    let muted = false;
    on("state.get", (_, e) => ({
      value: { value: e.key === "status" ? { ...LIVE, muted } : null, version: 1 },
    }));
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
    expect(posted).toEqual([
      { url: "http://127.0.0.1:7331/api/voice/mute", body: { muted: true } },
    ]);
    await live.unmount();

    muted = true;
    const quiet = await $.ui.mount({ ...BAND, surface });
    expect((await quiet.find({ key: "mute" }))?.props["label"]).toBe("🔇");
    expect((await quiet.find({ type: "Text", text: /muted/ }))?.text).toBe(" · muted");
    await quiet.unmount();
  });
}
