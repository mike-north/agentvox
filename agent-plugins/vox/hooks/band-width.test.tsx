/**
 * Regression: the band's right end was clipped in the terminal (`📞 Start cal[-]`, the help button
 * hidden) because its row spanned the full width while Claude Code draws its own `[-]` hide toggle
 * over the last columns and the terminal draws emoji two cells wide.
 *
 * @see the engine's AbovePrompt declaration: "Cells across the band: `bodyColumns`" and "the person
 * collapses it (ctrl+x ctrl+a, `[-]`)". The kit exercises hooks, not paint, so these tests assert
 * the sizes the band hands the engine's layout.
 */
import { expect, test } from "claude-code/testing";

import type { VoiceStatus } from "../types";

const BODY_COLUMNS = 80;
/** `[-]` plus the gap before it. */
const TOGGLE_COLUMNS = 4;

const IDLE: VoiceStatus = {
  reachable: true,
  voiceMissing: [],
  boundLabel: "agentvox",
  boundHere: false,
  call: "idle",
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
const LIVE: VoiceStatus = { ...IDLE, boundHere: true, call: "live" };

const BAND = {
  plugin: "vox",
  component: "AbovePrompt",
  surface: "terminal",
  props: {
    hasSurvey: false,
    isWorking: false,
    maxRows: 4,
    bodyColumns: BODY_COLUMNS,
    scroll: { offset: 0, bodyRows: 4 },
    view: {},
  },
} as const;

for (const [name, status, wideGlyphsOnRight] of [
  ["idle (Start call, help)", IDLE, 1],
  ["live (globe, microphone, help)", LIVE, 2],
] as const) {
  test(`band row leaves the hide toggle's columns free and pads for wide glyphs: ${name}`, async ($, on) => {
    on("state.get", (_, e) => ({ value: { value: e.key === "status" ? status : null, version: 1 } }));
    const ui = await $.ui.mount(BAND);
    const row = await ui.find({ type: "Box", props: { justifyContent: "space-between" } });
    expect(row?.props["width"]).toBe(BODY_COLUMNS - TOGGLE_COLUMNS);
    expect(row?.props["paddingRight"]).toBe(wideGlyphsOnRight);
    await ui.unmount();
  });
}
