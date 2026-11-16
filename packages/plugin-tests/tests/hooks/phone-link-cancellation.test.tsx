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
    expect((await ui.find({ key: "cancel-link" }))?.props["label"]).toBe(surface === "desktop" ? "Cancel link" : "❌");
    const before = engine.bridge.commands().length;
    await ui.press({ key: "cancel-link" });
    await clock.settle();
    await ui.unmount();
    expect(engine.bridge.commands().length, JSON.stringify(engine.toasts)).toBeGreaterThan(before);
    const posted = engine.bridge.commands().at(-1);
    expect(posted?.surface.role).toBe("control");
    expect(posted?.command.name).toBe("remoteLink.cancel");
    expect(posted?.command.args).toEqual({ id: "fake-link" });
    if (posted === undefined) throw new Error("No cancellation command");
    engine.bridge.change({ remoteLink: null });
    engine.bridge.answer({ type: "ack", commandId: posted.command.id, rev: engine.bridge.rev });
    await clock.advance(1000);
    const settled = await $.ui.mount({ plugin: "agentvox", component: "AbovePrompt", surface, props: {
      hasSurvey: false, isWorking: false, maxRows: 10, bodyColumns: 100,
      scroll: { offset: 0, bodyRows: 10 }, view: {},
    } });
    expect(await settled.find({ key: "open-link" })).toBeUndefined();
    expect(await settled.find({ key: "hang-up" })).toBeDefined();
    expect(engine.bridge.state.call).toEqual({ phase: "live", media: "laptop", placement: null });
    expect(engine.bridge.commands().length).toBe(before + 1);
    await settled.unmount();
  });
}

for (const surface of ["terminal", "desktop"] as const) {
  test(`failed phone notification remains observable after the pending row disappears (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, "here", liveState("here", { remoteLink: { id: "link-a", expiresAt: "2099-01-01T00:00:00.000Z" } }));
    await $.session.start({ cwd: "/repo", surface, isInteractive: true });
    await clock.settle();
    const mount = () => $.ui.mount({ plugin: "agentvox", component: "AbovePrompt", surface, props: {
      hasSurvey: false, isWorking: false, maxRows: 10, bodyColumns: 100,
      scroll: { offset: 0, bodyRows: 10 }, view: {},
    } });
    const ui = await mount();
    await ui.press({ key: "cancel-link" });
    await clock.settle();
    const posted = engine.bridge.commands().at(-1);
    if (posted === undefined) throw new Error("No cancellation command");
    const message = "The link is disabled locally, but the phone could not be told. Ask for a fresh link.";
    engine.bridge.change({ remoteLink: null });
    engine.bridge.answer({ type: "rejected", commandId: posted.command.id, reason: "failed", message });
    await clock.advance(1000);
    await ui.unmount();
    const settled = await mount();
    expect(await settled.find({ key: "open-link" })).toBeUndefined();
    expect(engine.toasts).toEqual([message]);
    const sent = engine.bridge.commands().length;
    await clock.advance(5000);
    expect(engine.bridge.commands().length).toBe(sent);
    expect(engine.bridge.state.call.phase).toBe("live");
    await settled.unmount();
  });
}

for (const surface of ["terminal", "desktop"] as const) {
  test(`an old mounted cancel control still targets its displayed link after remint (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, "here", liveState("here", { remoteLink: { id: "link-a", expiresAt: "2099-01-01T00:00:00.000Z" } }));
    await $.session.start({ cwd: "/repo", surface, isInteractive: true });
    await clock.settle();
    const mount = () => $.ui.mount({ plugin: "agentvox", component: "AbovePrompt", surface, props: {
      hasSurvey: false, isWorking: false, maxRows: 10, bodyColumns: 100,
      scroll: { offset: 0, bodyRows: 10 }, view: {},
    } });
    const old = await mount();
    engine.bridge.change({ remoteLink: { id: "link-b", expiresAt: "2099-01-01T00:00:00.000Z" } });
    await clock.advance(1000);
    await old.press({ key: "cancel-link" });
    await clock.settle();
    const stale = engine.bridge.commands().at(-1);
    expect(stale?.command.name).toBe("remoteLink.cancel");
    expect(stale?.command.args).toEqual({ id: "link-a" });
    expect(engine.bridge.state.remoteLink?.id).toBe("link-b");
    if (stale === undefined) throw new Error("No cancellation command");
    engine.bridge.answer({ type: "rejected", commandId: stale.command.id, reason: "not-allowed-now", message: "This phone link is no longer pending." });
    await clock.advance(1000);
    await old.unmount();
    const current = await mount();
    await current.press({ key: "cancel-link" });
    await clock.settle();
    const fresh = engine.bridge.commands().at(-1);
    expect(fresh?.command.args).toEqual({ id: "link-b" });
    expect(fresh?.command.id).not.toBe(stale.command.id);
    await current.unmount();
    const pending = await mount();
    expect((await pending.find({ key: "cancel-link" }))?.props["dimColor"]).toBe(true);
    await pending.unmount();
  });

  test(`consuming a pending link removes cancel while preserving the phone call mark (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, "here", liveState("here", { remoteLink: { id: "link-a", expiresAt: "2099-01-01T00:00:00.000Z" } }));
    await $.session.start({ cwd: "/repo", surface, isInteractive: true });
    await clock.settle();
    engine.bridge.change({ remoteLink: null, call: { phase: "live", media: "phone", placement: null } });
    await clock.advance(1000);
    const ui = await $.ui.mount({ plugin: "agentvox", component: "AbovePrompt", surface, props: {
      hasSurvey: false, isWorking: false, maxRows: 10, bodyColumns: 100,
      scroll: { offset: 0, bodyRows: 10 }, view: {},
    } });
    expect(await ui.find({ key: "cancel-link" })).toBeUndefined();
    expect(await ui.find({ key: "open-link" })).toBeUndefined();
    expect(await ui.find({ key: "hang-up" })).toBeDefined();
    expect(await ui.find({ type: "Text", text: /📱/ })).toBeDefined();
    expect(engine.bridge.commands()).toEqual([]);
    await ui.unmount();
  });
}
