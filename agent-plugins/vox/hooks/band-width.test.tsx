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

/** Blank cells kept after the last control on the terminal, clear of the `[-]` toggle. */
const TERMINAL_RIGHT_PADDING = 3;

for (const [name, status, wideGlyphsOnRight] of [
  ["idle (Start call, help)", IDLE, 1],
  ["live (globe, microphone, help)", LIVE, 2],
] as const) {
  test(`band row leaves the hide toggle's columns free and pads for wide glyphs: ${name}`, async ($, on) => {
    on("state.get", (_, e) => ({ value: { value: e.key === "status" ? status : null, version: 1 } }));
    const ui = await $.ui.mount(BAND);
    const row = await ui.find({ type: "Box", props: { justifyContent: "space-between" } });
    expect(row?.props["width"]).toBe(BODY_COLUMNS - TOGGLE_COLUMNS);
    expect(row?.props["paddingRight"]).toBe(wideGlyphsOnRight + TERMINAL_RIGHT_PADDING);
    await ui.unmount();
  });
}

/**
 * The terminal draws the right-hand icons two cells wide, so each control gets one blank cell on
 * its left (`marginLeft: 1`) beyond the gap between controls; desktop draws them correctly and
 * gets none. The row's own width is unchanged, so the toggle's columns stay free.
 */
for (const [name, status, labels] of [
  ["idle", IDLE, ["📞 Start call", "ⓘ"]],
  ["live", LIVE, ["🌐", "🎙", "☎", "ⓘ"]],
] as const) {
  for (const [surface, margin] of [
    ["terminal", 1],
    ["desktop", 0],
  ] as const) {
    test(`right-hand controls have ${String(margin)} leading cell(s) on ${surface}: ${name}`, async ($, on) => {
      on("state.get", (_, e) => ({ value: { value: e.key === "status" ? status : null, version: 1 } }));
      const ui = await $.ui.mount({ ...BAND, surface });
      const row = await ui.find({ type: "Box", props: { justifyContent: "space-between" } });
      expect(row?.props["width"]).toBe(BODY_COLUMNS - TOGGLE_COLUMNS);
      const wide = labels.length === 2 ? 1 : 2;
      expect(row?.props["paddingRight"]).toBe(wide + (surface === "terminal" ? TERMINAL_RIGHT_PADDING : 0));
      const wrappers = await ui.findAll({ type: "Box", props: { marginLeft: margin } });
      for (const label of labels) {
        const button = await ui.find({ type: "Button", props: { label } });
        expect(button, label).toBeDefined();
      }
      expect(wrappers.length).toBeGreaterThanOrEqual(margin === 0 ? 0 : labels.length);
      await ui.unmount();
    });
  }
}

/** The question and help rows are band rows too: each keeps the terminal's trailing cells. */
for (const [name, status, rowProps] of [
  ["question", { ...LIVE, question: "Hang up that call?" }, { justifyContent: "space-between" }],
  ["help", { ...LIVE, helpOpen: true }, { flexDirection: "column" }],
] as const) {
  for (const [surface, padding] of [
    ["terminal", TERMINAL_RIGHT_PADDING],
    ["desktop", 0],
  ] as const) {
    test(`${name} row keeps ${String(padding)} trailing cells on ${surface}`, async ($, on) => {
      on("state.get", (_, e) => ({ value: { value: e.key === "status" ? status : null, version: 1 } }));
      const ui = await $.ui.mount({ ...BAND, surface });
      const row = await ui.find({ type: "Box", props: rowProps });
      expect(row?.props["width"]).toBe(BODY_COLUMNS - TOGGLE_COLUMNS);
      // The help row holds no wide glyphs; the question row holds only the one-cell help glyph.
      expect(row?.props["paddingRight"]).toBe(padding);
      await ui.unmount();
    });
  }
}
