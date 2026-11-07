/**
 * The same synthetic band/control outcomes run on supported old and current engines. A style
 * compatibility decision must preserve the whole band, its help, and the existing command
 * callbacks. Desktop Hang up carries its distinct emoji in styled and childless forms.
 *
 * @see the accepted E5 repair decision (2026-11-07); Claude Code 2.1.285 and 2.1.319.
 */
import { expect, test } from "claude-code/testing";

import type { VoiceStatus } from "../types";

/** Confirmed live-call state with no bridge transport or session access. */
const LIVE: VoiceStatus = {
  reachable: true,
  voiceMissing: [],
  boundLabel: "synthetic",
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
/** A structural mount supplies host geometry, without testing native paint. */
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

for (const surface of ["desktop", "terminal"] as const) {
  for (const [name, status] of [
    ["live here", LIVE],
    ["muted here", { ...LIVE, muted: true }],
    ["connecting", { ...LIVE, call: "connecting" }],
    ["live elsewhere", { ...LIVE, boundHere: false, boundLabel: "other" }],
  ] as const) {
    test(`${surface} ${name} retains band, distinct Hang up and its command`, async ($, on) => {
      on("state.get", (_, e) => ({
        value: { value: e.key === "status" ? status : null, version: 1 },
      }));
      const commands: unknown[] = [];
      on("http.fetch", (_, e) => {
        if (e.init?.body !== undefined) commands.push(JSON.parse(String(e.init.body)));
        return { value: { status: 200, ok: true, headers: {}, text: '{"ok":true}' } };
      });
      const ui = await $.ui.mount({ ...BAND, surface });
      expect(await ui.find({ key: "help" })).toBeDefined();
      expect((await ui.find({ key: "hang-up" }))?.props["label"]).toBe(
        surface === "desktop" ? "🛑 Hang up" : "🛑",
      );
      if (status.call === "live") expect(await ui.find({ key: "mute" })).toBeDefined();
      if (status.boundHere) expect(await ui.find({ key: "page" })).toBeDefined();
      else expect(await ui.find({ key: "call" })).toBeDefined();
      await ui.press({ key: "hang-up" });
      expect(commands).toMatchObject([{ command: { name: "call.hangUp" }, answer: "poll" }]);
      await ui.unmount();
    });
  }
}

for (const surface of ["desktop", "terminal"] as const) {
  for (const [name, status] of [
    ["idle", { ...LIVE, call: "none" }],
    ["not running", { ...LIVE, reachable: false, call: "none" }],
    ["help", { ...LIVE, helpOpen: true }],
    [
      "confirmation",
      {
        ...LIVE,
        boundHere: false,
        question: { label: "other", call: "call-1", starting: false, phone: false },
      },
    ],
  ] as const) {
    test(`${surface} ${name} keeps help when styled controls are constructed but not shown`, async ($, on) => {
      on("state.get", (_, e) => ({
        value: { value: e.key === "status" ? status : null, version: 1 },
      }));
      const ui = await $.ui.mount({ ...BAND, surface });
      expect(await ui.find({ key: "help" })).toBeDefined();
      expect(await ui.find({ key: "hang-up" })).toBeUndefined();
      if (name === "idle" || name === "not running")
        expect(await ui.find({ key: "call" })).toBeDefined();
      if (name === "confirmation") {
        expect(await ui.find({ key: "yes" })).toBeDefined();
        expect(await ui.find({ key: "no" })).toBeDefined();
      }
      await ui.unmount();
    });
  }
}
