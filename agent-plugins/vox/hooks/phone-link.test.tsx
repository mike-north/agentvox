/**
 * A pending phone link represents authority to take over a call. Its cancel control must revoke
 * that authority through the bridge; drawing a control or displaying a toast cannot cancel it.
 * These engine presses use only the fake bridge and never contact a real call.
 *
 * @see ../../../docs/superpowers/specs/2026-11-08-voice-band-states.md (Faces and words)
 */
import { expect, mock, test } from "claude-code/testing";

import { liveState, standIn } from "./testing/fake-bridge";

for (const surface of ["terminal", "desktop"] as const) {
  test(`pressing the pending phone link's cancel control asks the bridge to revoke it (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(
      on,
      "here",
      liveState("here", { remoteLink: { id: "fake-link", expiresAt: "2099-01-01T00:00:00.000Z" } }),
    );
    await $.session.start({ cwd: "/repo", surface, isInteractive: true });
    await clock.settle();
    const ui = await $.ui.mount({
      plugin: "vox",
      component: "AbovePrompt",
      surface,
      props: {
        hasSurvey: false,
        isWorking: false,
        maxRows: 10,
        bodyColumns: 100,
        scroll: { offset: 0, bodyRows: 10 },
        view: {},
      },
    });
    expect((await ui.find({ key: "cancel-link" }))?.props["label"]).toBe("❌");
    const before = engine.bridge.commands().length;
    await ui.press({ key: "cancel-link" });
    await clock.settle();
    await ui.unmount();
    // A revocation must cross the bridge boundary, which owns the link. No wire command name is
    // assumed here: the presentation spec requires the effect without prescribing its transport.
    expect(
      engine.bridge.commands().length,
      JSON.stringify({ toasts: engine.toasts, state: engine.bridge.state.remoteLink }),
    ).toBeGreaterThan(before);
  });
}

for (const surface of ["terminal", "desktop"] as const) {
  test(`a waiting phone link shows motion on its own cancel row (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    standIn(
      on,
      "here",
      liveState("here", { remoteLink: { id: "fake-link", expiresAt: "2099-01-01T00:00:00.000Z" } }),
    );
    await $.session.start({ cwd: "/repo", surface, isInteractive: true });
    await clock.settle();
    const ui = await $.ui.mount({
      plugin: "vox",
      component: "AbovePrompt",
      surface,
      props: {
        hasSurvey: false,
        isWorking: false,
        maxRows: 10,
        bodyColumns: 100,
        scroll: { offset: 0, bodyRows: 10 },
        view: {},
      },
    });
    expect(await ui.find({ key: "open-link" })).toBeDefined();
    expect(await ui.find({ key: "cancel-link" })).toBeDefined();
    expect(await ui.find({ type: "Text", text: /📱[⣾⣽⣻⢿⡿⣟⣯⣷]/ })).toBeDefined();
    await ui.unmount();
  });
}
