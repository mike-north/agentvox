/**
 * AbovePrompt already reserves the engine's right-edge toggle. The band uses the whole supplied
 * body while retaining its existing terminal spacing protection for the help control.
 *
 * @see Claude Code 2.1.319 AbovePrompt: bodyColumns = max(0, columns - 5).
 * @see the accepted 2026-11-07 band decision (2026-11-07 item 6 and Addendum 4)
 */
import { expect, test } from "claude-code/testing";

import type { VoiceStatus } from "../types";

/** Confirmed state independent of the host; the engine tests inject it without any network. */
const IDLE: VoiceStatus = {
  reachable: true,
  voiceMissing: [],
  boundLabel: "agentvox",
  boundHere: false,
  call: "none",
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
/** Each form of the band must keep the engine's usable body, including help and questions. */
const STATES: readonly VoiceStatus[] = [
  IDLE,
  { ...IDLE, boundHere: true, call: "live" },
  { ...IDLE, helpOpen: true },
  { ...IDLE, question: { label: "other", call: "call-1", starting: false, phone: false } },
];

for (const surface of ["terminal", "desktop"] as const) {
  for (const bodyColumns of [0, 24, 80]) {
    for (const [index, status] of STATES.entries()) {
      test(`${surface} state ${String(index)} uses the supplied ${String(bodyColumns)} body columns without a second toggle reserve`, async ($, on) => {
        on("state.get", (_, e) => ({
          value: { value: e.key === "status" ? status : null, version: 1 },
        }));
        const ui = await $.ui.mount({
          plugin: "vox",
          component: "AbovePrompt",
          surface,
          props: {
            hasSurvey: false,
            isWorking: false,
            maxRows: 4,
            bodyColumns,
            scroll: { offset: 0, bodyRows: 4 },
            view: {},
          },
        });
        const tree = await ui.drawn();
        expect(tree).toMatchObject({ type: "Box", props: { width: bodyColumns } });
        expect(await ui.find({ key: "help" })).toBeDefined();
        const buttons = await ui.findAll({ type: "Button" });
        // Existing terminal compensation is intentionally unchanged; desktop has no compensation.
        // Idle: receiver plus three blanks. Live: page, mic and stop plus three blanks.
        // Help/question: only the info emoji, which the existing compensation does not count.
        const terminalPadding = [4, 6, 3, 3][index];
        expect(tree).toMatchObject({
          props: { paddingRight: surface === "terminal" ? terminalPadding : 0 },
        });
        const slots = await ui.findAll({ type: "Box" });
        if (index < 2)
          expect(
            slots.filter((box) => box.props["marginLeft"] === (surface === "terminal" ? 1 : 0))
              .length,
          ).toBe(buttons.length);
        await ui.unmount();
      });
    }
  }
}
