/**
 * Cross-state rendering obligations of the band: pending controls reflect bridge answers,
 * unconsumed links survive call phases, explanation follows the rows it describes, and hidden
 * host chrome does not keep invisible animation alive. All presses use fake bridge boundaries.
 *
 * @see ../../../docs/superpowers/specs/2026-11-08-voice-band-states.md
 */
import { expect, mock, test } from "claude-code/testing";

import { BAND, LIVE, seedBand } from "./testing/band-fixture";
import { liveState, standIn } from "./testing/fake-bridge";

for (const surface of ["terminal", "desktop"] as const) {
  for (const completion of ["ack", "rejection", "new-run"] as const) {
    test(`Hang up is dim until its own ${completion} resolves the pending press (${surface})`, async ($, on) => {
      const clock = mock.clock(on, { now: 1_700_000_000_000 });
      const engine = standIn(on, "here", liveState("here"));
      await $.session.start({ cwd: "/repo", surface, isInteractive: true });
      await clock.settle();
      const before = await $.ui.mount({ ...BAND, surface });
      expect((await before.find({ key: "hang-up" }))?.props["dimColor"]).toBeUndefined();
      await before.press({ key: "mute" });
      await before.press({ key: "hang-up" });
      await before.unmount();
      const mute = engine.bridge.commands().find((p) => p.command.name === "call.setMuted");
      const hangup = engine.bridge.commands().find((p) => p.command.name === "call.hangUp");
      if (mute === undefined || hangup === undefined)
        throw new Error("Both presses must reach the fake bridge");
      expect(hangup.answer).toBe("poll");
      expect(hangup.command).toEqual({
        type: "command",
        id: hangup.command.id,
        name: "call.hangUp",
        args: {},
      });
      const pending = await $.ui.mount({ ...BAND, surface });
      expect((await pending.find({ key: "hang-up" }))?.props["dimColor"]).toBe(true);
      expect((await pending.find({ key: "hang-up" }))?.props["label"]).toBe("🛑");
      expect((await pending.find({ key: "mute" }))?.props["label"]).toBe("🎙️");
      expect((await pending.find({ key: "mute" }))?.props["dimColor"]).toBe(true);
      await pending.unmount();

      // Another command's answer cannot resolve Hang up. The missing answer retries its same ID.
      engine.bridge.answer({ type: "ack", commandId: mute.command.id, rev: 0 });
      await clock.advance(1000);
      const unrelated = await $.ui.mount({ ...BAND, surface });
      expect((await unrelated.find({ key: "hang-up" }))?.props["dimColor"]).toBe(true);
      expect((await unrelated.find({ key: "mute" }))?.props["dimColor"]).toBeUndefined();
      expect((await unrelated.find({ key: "mute" }))?.props["label"]).toBe("🎙️");
      await unrelated.unmount();
      const retries = engine.bridge.commands().filter((p) => p.command.name === "call.hangUp");
      expect(retries.length).toBeGreaterThan(1);
      expect(new Set(retries.map((p) => p.command.id))).toEqual(new Set([hangup.command.id]));

      if (completion === "ack") {
        engine.bridge.answer({ type: "ack", commandId: hangup.command.id, rev: 1 });
        await clock.advance(1000);
        const ahead = await $.ui.mount({ ...BAND, surface });
        expect((await ahead.find({ key: "hang-up" }))?.props["dimColor"]).toBe(true);
        await ahead.unmount();
        engine.bridge.change({ call: { phase: "ending", media: "laptop", placement: null } });
      } else if (completion === "rejection") {
        engine.bridge.answer({
          type: "rejected",
          commandId: hangup.command.id,
          reason: "not-allowed-now",
          message: "The call cannot end yet.",
        });
      } else {
        engine.bridge.restart("run-2", liveState("here"));
      }
      const commandsBeforeCompletion = engine.bridge.commands().length;
      await clock.advance(1000);
      const completed = await $.ui.mount({ ...BAND, surface });
      expect((await completed.find({ key: "hang-up" }))?.props["dimColor"]).toBeUndefined();
      expect((await completed.find({ key: "hang-up" }))?.props["label"]).toBe("🛑");
      expect(await completed.find({ key: "mute" })).toBeDefined();
      expect(engine.bridge.commands().length).toBe(commandsBeforeCompletion);
      if (completion === "rejection") expect(engine.toasts).toEqual(["The call cannot end yet."]);
      await completed.unmount();
    });
  }

  for (const boundHere of [true, false]) {
    for (const call of ["none", "placing", "connecting", "live", "lapsed"] as const) {
      test(`an unconsumed link keeps its own row during ${call}, bound here ${String(boundHere)} (${surface})`, async ($, on) => {
        seedBand(on, { ...LIVE, boundHere, call, remoteLink: "pending" });
        const ui = await $.ui.mount({ ...BAND, surface });
        expect((await ui.find({ key: "open-link" }))?.text).toContain("📱⣾");
        expect((await ui.find({ key: "cancel-link" }))?.props["label"]).toBe(surface === "desktop" ? "Cancel link" : "❌");
        expect(await ui.find({ key: "status" })).toBeDefined();
        if (call === "placing" || call === "connecting" || call === "live") {
          expect(await ui.find({ key: "hang-up" })).toBeDefined();
        } else {
          expect(await ui.find({ key: "call" })).toBeDefined();
        }
        if (call === "lapsed" && boundHere) {
          expect(
            (await ui.find({ type: "Text", text: "The ring expired. Press Call to start a new call." }))?.props[
              "color"
            ],
          ).toBe("red");
        }
        await ui.unmount();
      });
    }
  }

  test(`removing a pending link preserves connection animation until the call settles (${surface})`, async ($, on) => {
    const fixture = seedBand(on, { ...LIVE, call: "connecting", remoteLink: "pending" });
    const waiting = await $.ui.mount({ ...BAND, surface });
    expect((await waiting.find({ key: "open-link" }))?.text).toContain("📱⣾");
    await fixture.clock.advance(100);
    await waiting.unmount();
    const advanced = await $.ui.mount({ ...BAND, surface });
    expect((await advanced.find({ key: "open-link" }))?.text).toContain("📱⣽");
    await advanced.unmount();
    fixture.set({ ...LIVE, call: "connecting", remoteLink: "none" });
    const connecting = await $.ui.mount({ ...BAND, surface });
    expect(await connecting.find({ key: "open-link" })).toBeUndefined();
    await fixture.clock.advance(100);
    expect(fixture.stored("spinnerStep")).toBe(2);
    await connecting.unmount();
    fixture.set(LIVE);
    const settled = await $.ui.mount({ ...BAND, surface });
    await fixture.clock.advance(1000);
    expect(fixture.stored("spinnerStep")).toBe(2);
    await settled.unmount();
  });

  for (const form of ["status", "phone", "question", "error"] as const) {
    test(`document order keeps main rows before help and errors last (${form}) (${surface})`, async ($, on) => {
      seedBand(on, {
        ...LIVE,
        helpOpen: true,
        ...(form === "phone" ? { remoteLink: "pending" } : {}),
        ...(form === "question"
          ? { question: { call: "other-call", label: "other", starting: false, phone: false } }
          : {}),
        ...(form === "error"
          ? { callError: "Can't call: denied", dropped: "connection-lost" }
          : {}),
      });
      const ui = await $.ui.mount({ ...BAND, surface });
      // findAll returns actual rendered document order, including nested boxes. Assert semantic
      // row addresses rather than a whole-tree snapshot or incidental layout wrappers.
      const keys = (await ui.findAll({ type: "Box" })).map((box) => box.key);
      const main = keys.indexOf(form === "question" ? "question" : "status");
      const help = keys.indexOf("help-0");
      expect(main).toBeGreaterThan(-1);
      expect(help).toBeGreaterThan(main);
      if (form === "phone") {
        expect(keys.indexOf("open-link")).toBeGreaterThan(main);
        expect(help).toBeGreaterThan(keys.indexOf("open-link"));
      }
      if (form === "error") {
        const helpIndices = keys.flatMap((key, index) => (key?.startsWith("help-") ? [index] : []));
        const errorIndices = keys.flatMap((key, index) =>
          key?.startsWith("error-") ? [index] : [],
        );
        // Errors belong below the entire explanation. Multiple help rows make an error inserted
        // between explanations distinguishable from one correctly placed at the band's bottom.
        expect(helpIndices.length).toBeGreaterThan(1);
        expect(errorIndices.length).toBeGreaterThan(0);
        for (const errorIndex of errorIndices) {
          for (const helpIndex of helpIndices) {
            expect(errorIndex).toBeGreaterThan(helpIndex);
          }
        }
      }
      await ui.unmount();
    });
  }

  for (const hidden of ["survey", "missing", "old-shape"] as const) {
    test(`passing through ${hidden} chrome stops invisible animation and resumes once (${surface})`, async ($, on) => {
      const fixture = seedBand(on, { ...LIVE, call: "connecting" });
      on("ui.render", { component: "AbovePrompt" }, ($, e) => {
        const { Text } = $.ui.resolve(e);
        return <Text>host chrome</Text>;
      });
      const turning = await $.ui.mount({ ...BAND, surface });
      await fixture.clock.advance(100);
      await turning.unmount();
      expect(fixture.stored("spinnerStep")).toBe(1);
      fixture.set(
        hidden === "missing" ? null : hidden === "old-shape" ? { voiceConnected: true } : LIVE,
      );
      const passed = await $.ui.mount({
        ...BAND,
        surface,
        props: { ...BAND.props, hasSurvey: hidden === "survey" },
      });
      expect(await passed.find({ type: "Text", text: "host chrome" })).toBeDefined();
      await fixture.clock.advance(1000);
      expect(fixture.stored("spinnerStep")).toBe(1);
      await passed.unmount();
      fixture.set({ ...LIVE, call: "connecting" });
      const resumed = await $.ui.mount({ ...BAND, surface });
      await fixture.clock.advance(99);
      expect(fixture.stored("spinnerStep")).toBe(1);
      await fixture.clock.advance(1);
      expect(fixture.stored("spinnerStep")).toBe(2);
      await resumed.unmount();
    });
  }

  for (const call of ["none", "placing", "connecting", "live", "lapsed"] as const) {
    test(`phone-row Help explains ❌ honestly without desktop repetition during ${call} (${surface})`, async ($, on) => {
      seedBand(on, { ...LIVE, call, remoteLink: "pending", helpOpen: true });
      const ui = await $.ui.mount({ ...BAND, surface });
      expect(await ui.find({ key: "cancel-link" })).toBeDefined();
      const help = (await ui.findAll({ type: "Box" }))
        .filter((box) => box.key?.startsWith("help-"))
        .map((box) => box.text)
        .join("\n");
      expect(help).toContain("❌");
      expect(help).toContain("Cancel link: prevent this phone link from taking the call");
      expect(help).not.toContain("⣾");
      if (surface === "desktop") expect(help).not.toContain("A remote link is ready");
      else expect(help).toContain("A remote link is ready");
      await ui.unmount();
    });
  }
}

for (const surface of ["terminal", "desktop"] as const) {
  test(`a pending phone row survives the question and explains its visible control (${surface})`, async ($, on) => {
    seedBand(on, {
      ...LIVE,
      remoteLink: "pending",
      helpOpen: true,
      question: { call: "other-call", label: "other", starting: false, phone: false },
    });
    const ui = await $.ui.mount({ ...BAND, surface });
    expect(await ui.find({ key: "question" })).toBeDefined();
    expect((await ui.find({ key: "open-link" }))?.text).toContain("📱⣾");
    const help = (await ui.findAll({ type: "Box" }))
      .filter((box) => box.key?.startsWith("help-"))
      .map((box) => box.text)
      .join("\n");
    expect(help).toContain("❌");
    expect(help).toContain("Cancel link: prevent this phone link from taking the call");
    await ui.unmount();
  });
}
