/**
 * An unconsumed phone link has its own row, with a visible spinner while waiting. Rendering and
 * clock updates use a fake bridge; no link is minted and no real call is changed by these tests.
 * @see ../../../docs/superpowers/specs/2026-11-08-voice-band-states.md
 */
import { expect, mock, test } from "claude-code/testing";

import { LIVE, seedBand } from "./testing/band-fixture";
import { liveState, standIn } from "./testing/fake-bridge";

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
      plugin: "agentvox",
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

for (const surface of ["terminal", "desktop"] as const) {
  test(`the waiting phone row advances at 100ms and stops after the link goes away (${surface})`, async ($, on) => {
    const fixture = seedBand(on, { ...LIVE, remoteLink: "pending" });
    const mount = () =>
      $.ui.mount({
        plugin: "agentvox",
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
    const waiting = await mount();
    expect((await waiting.find({ key: "open-link" }))?.text).toContain("📱⣾");
    await fixture.clock.advance(99);
    expect(fixture.stored("spinnerStep")).toBeUndefined();
    await fixture.clock.advance(1);
    await waiting.unmount();
    // The stand-in stores frame updates without invalidating mounted trees. Remounting renders
    // the actual engine hook against that updated state, rather than asserting a model-only frame.
    const advanced = await mount();
    expect((await advanced.find({ key: "open-link" }))?.text).toContain("📱⣽");
    await advanced.unmount();
    fixture.set({ ...LIVE, remoteLink: "none" });
    const settled = await mount();
    expect(await settled.find({ key: "open-link" })).toBeUndefined();
    expect(await settled.find({ key: "cancel-link" })).toBeUndefined();
    const stoppedAt = fixture.stored("spinnerStep");
    await fixture.clock.advance(1000);
    expect(fixture.stored("spinnerStep")).toBe(stoppedAt);
    await settled.unmount();
  });
}
