/**
 * Borderless controls retain their command callbacks across call states and surfaces. Help
 * augments the live band rather than replacing it; ready offers only the action to begin.
 *
 * @see ../../../docs/superpowers/specs/2026-11-08-voice-band-states.md
 */
import { expect, test } from "claude-code/testing";

import type { VoiceStatus } from "../types";
import { bandClock } from "./testing/band-fixture";

/** Confirmed live-call state with no bridge transport or session access. */
const LIVE: VoiceStatus = {
  reachable: true,
  voiceMissing: [],
  boundLabel: "synthetic",
  boundHere: true,
  call: "live",
  muted: false,
  mutePending: false,
  hangUpPending: false,
  pendingTool: null,
  remoteLink: "none",
  health: null,
  requestElsewhere: null,
  calling: null,
  question: null,
  callError: null,
  helpOpen: false,
};
/** A structural mount supplies host geometry, without testing native paint. */
const BAND = {
  plugin: "agentvox",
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
      bandClock(on);
      on("env.get", () => ({ value: "/tmp/vox-engine-home" }));
      on("state.get", (_, e) => ({
        value: { value: e.key === "status" ? status : null, version: 1 },
      }));
      // The check that the bridge's socket is private to this user, which comes before any request.
      on("process.run", () => ({
        value: { exitCode: 0, stdout: "", stderr: "", isStdoutTruncated: false, isStderrTruncated: false },
      }));
      const commands: unknown[] = [];
      on("http.fetch", (_, e) => {
        if (e.init?.body !== undefined) commands.push(JSON.parse(String(e.init.body)));
        return { value: { status: 200, ok: true, headers: {}, text: '{"ok":true}' } };
      });
      const ui = await $.ui.mount({ ...BAND, surface });
      expect(await ui.find({ key: "help" })).toBeDefined();
      expect((await ui.find({ key: "hang-up" }))?.props["label"]).toBe("🛑");
      if (status.call === "live") expect(await ui.find({ key: "mute" })).toBeDefined();
      if (status.boundHere) expect(await ui.find({ key: "voice" })).toBeDefined();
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
    test(`${surface} ${name} keeps the applicable controls`, async ($, on) => {
      bandClock(on);
      on("state.get", (_, e) => ({
        value: { value: e.key === "status" ? status : null, version: 1 },
      }));
      const ui = await $.ui.mount({ ...BAND, surface });
      expect(Boolean(await ui.find({ key: "help" }))).toBe(
        name !== "idle" && name !== "not running",
      );
      expect(Boolean(await ui.find({ key: "hang-up" }))).toBe(name === "help");
      if (name === "idle" || name === "not running")
        expect(await ui.find({ key: "call" })).toBeDefined();
      if (name === "confirmation") {
        expect(await ui.find({ key: "confirm" })).toBeDefined();
        expect(await ui.find({ key: "cancel" })).toBeDefined();
      }
      await ui.unmount();
    });
  }
}
