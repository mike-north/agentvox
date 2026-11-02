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
  boundLabel: "voice-claude",
  boundHere: true,
  voiceConnected: true,
  muted: false,
  working: false,
  pendingTool: null,
  remoteLink: "none",
};

const BAND = {
  plugin: "voice-claude",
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
    expect((await ui.find({ type: "Text", text: /^listening$/ }))?.text).toBe("listening");
    expect(await ui.find({ key: "open" })).toBeDefined();
    expect(await ui.find({ key: "disconnect" })).toBeDefined();
    expect(await ui.find({ type: "Text", text: /127\.0\.0\.1|http/ })).toBeUndefined();
    expect(await ui.find({ type: "Link" })).toBeUndefined();
    await ui.unmount();
  });
}
