/**
 * The band's rendered state, controls and explanatory rows follow the presentation contract.
 * Synthetic stored states isolate rendering; command effects are tested against the fake bridge
 * in call/polling tests. Expected faces, words and timing are handwritten from the specification.
 *
 * @see ../../../docs/superpowers/specs/2026-11-08-voice-band-states.md
 */
import { expect, test } from "claude-code/testing";

import { BAND, LIVE, seedBand } from "./testing/band-fixture";

/** At-rest text excludes terminal-only hover explanations, preserving visual row order. */
function text(node: unknown): string {
  if (typeof node === "string") return node;
  if (typeof node !== "object" || node === null) return "";
  const props = "props" in node ? node.props : {};
  if (typeof props !== "object" || props === null) return "";
  if ("display" in props && props.display === "none") return "";
  const children = "children" in node && Array.isArray(node.children) ? node.children : [];
  return children.length === 0 && "label" in props
    ? String(props.label)
    : children.map(text).join("");
}

for (const surface of ["terminal", "desktop"] as const) {
  for (const boundHere of [false, true]) {
    test(`ready offers only Begin voice call with no status or help (${surface}, bound ${String(boundHere)})`, async ($, on) => {
      seedBand(on, { ...LIVE, boundHere, call: "none" });
      const ui = await $.ui.mount({ ...BAND, surface });
      expect((await ui.find({ key: "call" }))?.props["label"]).toBe("📞 Begin voice call");
      expect((await ui.findAll({ type: "Button" })).length).toBe(1);
      expect(await ui.find({ type: "Text" })).toBeUndefined();
      await ui.unmount();
    });
  }

  test(`live controls use borderless faces, confirmed mute alone has a border (${surface})`, async ($, on) => {
    const fixture = seedBand(on, LIVE);
    for (const muted of [false, true]) {
      fixture.set({ ...LIVE, muted });
      const ui = await $.ui.mount({ ...BAND, surface });
      for (const [key, label] of [
        ["voice", "🗣️"],
        ["hang-up", "🛑"],
        ["help", "ℹ️"],
      ]) {
        expect((await ui.find({ key }))?.props["label"]).toBe(label);
        expect((await ui.find({ key }))?.props["plain"]).toBe(true);
      }
      expect((await ui.find({ key: "mute" }))?.props["label"]).toBe(muted ? "🔇" : "🎙️");
      expect((await ui.find({ key: "mute" }))?.props["plain"]).toBe(muted ? undefined : true);
      if (surface === "desktop") {
        const words = await ui.find({
          type: "Text",
          text: muted ? "On a call · muted" : "On a call",
        });
        expect(words?.props["bold"]).toBe(true);
        expect(words?.props["color"]).toBe("rgb(46,160,67)");
        expect(text(await ui.drawn())).toMatch(/^🛑On a call/);
      } else {
        expect(text(await ui.drawn())).toMatch(/^🟢📞 Voice active/);
        expect((await ui.find({ key: "status" }))?.props["backgroundColor"]).toBe("rgb(46,160,67)");
      }
      expect(JSON.stringify(await ui.drawn())).not.toMatch(/127\.0\.0\.1|http/);
      await ui.unmount();
    }
  });

  for (const [call, caption] of [
    ["placing", "Ringing… press Start call on the page"],
    ["connecting", "Connecting…"],
  ] as const) {
    test(`a ${call} call has a dim spinner, voice page and Hang up (${surface})`, async ($, on) => {
      seedBand(on, { ...LIVE, call });
      const ui = await $.ui.mount({ ...BAND, surface });
      expect((await ui.find({ type: "Text", text: "⣾" }))?.props["dimColor"]).toBe(true);
      expect((await ui.find({ key: "voice" }))?.props["label"]).toBe("🗣️");
      expect((await ui.find({ key: "hang-up" }))?.props["label"]).toBe("🛑");
      if (surface === "desktop") expect(text(await ui.drawn())).toContain(`🛑⣾ ${caption}`);
      expect((await ui.find({ key: "status" }))?.props["backgroundColor"]).toBeUndefined();
      await ui.unmount();
    });
  }

  for (const [calling, words] of [
    ["starting", "Starting Agent Vox…"],
    ["asking", "Calling…"],
  ] as const) {
    test(`a Call press ${calling} shows motion and suppresses errors (${surface})`, async ($, on) => {
      seedBand(on, { ...LIVE, call: "none", calling, callError: "Can't call: old failure" });
      const ui = await $.ui.mount({ ...BAND, surface });
      expect((await ui.find({ type: "Text", text: "⣾" }))?.props["dimColor"]).toBe(true);
      if (surface === "desktop") expect(text(await ui.drawn())).toContain(words);
      expect(await ui.find({ key: "error-0" })).toBeUndefined();
      expect(await ui.find({ key: "hang-up" })).toBeUndefined();
      await ui.unmount();
    });
  }

  for (const call of ["live", "placing", "connecting"] as const) {
    test(`another session's ${call} call is faded and keeps its applicable controls (${surface})`, async ($, on) => {
      seedBand(on, { ...LIVE, boundHere: false, boundLabel: "other-repo", call });
      const ui = await $.ui.mount({ ...BAND, surface });
      expect(
        (await ui.find({ type: "Text", text: call === "live" ? "📞" : "📞⣾" }))?.props["dimColor"],
      ).toBe(true);
      expect((await ui.find({ key: "call" }))?.props["label"]).toBe(
        surface === "desktop" ? "Switch to this session" : "📞",
      );
      expect(await ui.find({ key: "hang-up" })).toBeDefined();
      expect(Boolean(await ui.find({ key: "mute" }))).toBe(call === "live");
      if (surface === "desktop") {
        const caption = await ui.find({
          type: "Text",
          text: call === "live" ? " On a call in other-repo" : " A call is starting in other-repo",
        });
        expect(caption?.props["dimColor"]).toBe(true);
      }
      await ui.unmount();
    });
  }

  test(`with no bridge running the band is the ready band: no mark, no "isn't running", the same lead control (${surface})`, async ($, on) => {
    const fixture = seedBand(on, { ...LIVE, call: "none" });
    const ready = await $.ui.mount({ ...BAND, surface });
    const readyDrawn = text(await ready.drawn());
    const readyButtons = (await ready.findAll({ type: "Button" })).map((b) => [
      b.props["key"],
      b.props["label"],
    ]);
    await ready.unmount();

    fixture.set({ ...LIVE, reachable: false, call: "none" });
    const ui = await $.ui.mount({ ...BAND, surface });
    expect(text(await ui.drawn())).toBe(readyDrawn);
    expect(readyDrawn).toBe("📞 Begin voice call");
    expect(
      (await ui.findAll({ type: "Button" })).map((b) => [b.props["key"], b.props["label"]]),
    ).toEqual(readyButtons);
    expect((await ui.find({ key: "call" }))?.props["label"]).toBe("📞 Begin voice call");
    expect(await ui.find({ type: "Text" })).toBeUndefined();
    expect(await ui.find({ key: "help" })).toBeUndefined();
    expect(JSON.stringify(await ui.drawn())).not.toMatch(/isn.t running|⚪/);
    await ui.unmount();
  });

  test(`errors remain separate ordered red rows below the call action (${surface})`, async ($, on) => {
    seedBand(on, {
      ...LIVE,
      call: "lapsed",
      callError: "Can't call: denied",
      dropped: "connection-lost",
      voiceMissing: ["OPENAI_API_KEY"],
    });
    const ui = await $.ui.mount({ ...BAND, surface });
    const errors = (await ui.findAll({ type: "Text" })).filter((el) => el.props["color"] === "red");
    expect(errors.map((el) => el.text)).toEqual([
      "Can't call: denied",
      "Your call dropped: the connection was lost. Press Call to start again.",
      "The ring expired. Start a new ring to try again.",
      "Can't call: OPENAI_API_KEY isn't set in ~/.agentvox/.env or your shell. Add it, then press Call again.",
    ]);
    expect((await ui.find({ key: "call" }))?.props["label"]).toBe("📞 Begin voice call");
    expect(text(await ui.drawn())).toMatch(/^📞 Begin voice callCan't call:/);
    await ui.unmount();
  });

  test(`live help keeps the status and controls above explanation and borders its toggle (${surface})`, async ($, on) => {
    seedBand(on, { ...LIVE, helpOpen: true });
    const ui = await $.ui.mount({ ...BAND, surface });
    expect(await ui.find({ key: "status" })).toBeDefined();
    expect(await ui.find({ key: "hang-up" })).toBeDefined();
    expect((await ui.find({ key: "help" }))?.props["plain"]).toBeUndefined();
    expect(text(await ui.drawn())).toContain("ℹ️  Hide this help");
    const help = (await ui.findAll({ type: "Text" }))
      .filter((el) => el.props["dimColor"] === true)
      .map((el) => el.text)
      .join("\n");
    for (const words of [
      "Go to the voice conversation",
      "Mute your microphone",
      "Hang up the call",
    ])
      expect(help).toContain(words);
    if (surface === "desktop") expect(help).not.toContain("On a call here");
    else expect(help).toContain("On a call here");
    await ui.unmount();
  });

  for (const [starting, phone, wording] of [
    [false, false, "the call"],
    [true, false, "the call starting"],
    [false, true, "the phone call"],
  ] as const) {
    test(`question names the session boldly with ✅/❌ and explains ${wording} (${surface})`, async ($, on) => {
      seedBand(on, {
        ...LIVE,
        boundHere: false,
        helpOpen: true,
        question: { label: "other-repo", call: "call-7", starting, phone },
        callError: "Can't call: old failure",
      });
      const ui = await $.ui.mount({ ...BAND, surface });
      expect(
        (await ui.findAll({ type: "Text", text: "other-repo" })).some(
          (el) => el.props["bold"] === true,
        ),
      ).toBe(true);
      expect((await ui.find({ key: "confirm" }))?.props["label"]).toBe("✅");
      expect((await ui.find({ key: "cancel" }))?.props["label"]).toBe("❌");
      expect(text(await ui.drawn())).toContain(
        `You may only have one voice call active at a time. Switching to this session will hang up ${wording} in other-repo.`,
      );
      expect(text(await ui.drawn())).toContain(`❌  Keep ${wording} in other-repo`);
      expect(await ui.find({ key: "error-0" })).toBeUndefined();
      expect(await ui.find({ key: "hang-up" })).toBeUndefined();
      await ui.unmount();
    });
  }

  test(`pending mute stays dim and retains its confirmed face (${surface})`, async ($, on) => {
    seedBand(on, { ...LIVE, mutePending: true });
    const ui = await $.ui.mount({ ...BAND, surface });
    expect((await ui.find({ key: "mute" }))?.props["label"]).toBe("🎙️");
    expect((await ui.find({ key: "mute" }))?.props["dimColor"]).toBe(true);
    await ui.unmount();
  });

  test(`spinner advances each 100ms through the handwritten sequence and stops when ready (${surface})`, async ($, on) => {
    const fixture = seedBand(on, { ...LIVE, call: "connecting" });
    const ui = await $.ui.mount({ ...BAND, surface });
    expect(await ui.find({ type: "Text", text: "⣾" })).toBeDefined();
    await fixture.clock.advance(99);
    expect(fixture.stored("spinnerStep")).toBeUndefined();
    await fixture.clock.advance(1);
    expect(fixture.stored("spinnerStep")).toBe(1);
    await ui.unmount();
    for (const frame of ["⣽", "⣻", "⢿", "⡿", "⣟", "⣯", "⣷", "⣾"]) {
      const next = await $.ui.mount({ ...BAND, surface });
      expect(await next.find({ type: "Text", text: frame })).toBeDefined();
      await next.unmount();
      await fixture.clock.advance(100);
    }
    const stoppedAt = fixture.stored("spinnerStep");
    fixture.set({ ...LIVE, call: "none" });
    const ready = await $.ui.mount({ ...BAND, surface });
    await fixture.clock.advance(1000);
    expect(fixture.stored("spinnerStep")).toBe(stoppedAt);
    expect(await ready.find({ type: "Text", text: /[⣾⣽⣻⢿⡿⣟⣯⣷]/ })).toBeUndefined();
    await ready.unmount();
  });
}

for (const surface of ["terminal", "desktop"] as const) {
  test(`attention marks use normal ink rather than yellow text (${surface})`, async ($, on) => {
    seedBand(on, {
      ...LIVE,
      pendingTool: "Bash",
      health: { text: "Claude's session isn't answering", known: true },
    });
    const ui = await $.ui.mount({ ...BAND, surface });
    expect(await ui.find({ type: "Text", text: "✋" })).toBeDefined();
    expect(await ui.find({ type: "Text", text: "⚠️" })).toBeDefined();
    expect(
      (await ui.findAll({ type: "Text" })).filter((el) => el.props["color"] === "yellow"),
    ).toEqual([]);
    await ui.unmount();
  });

  test(`help collapses into one row when space is scarce and never draws a spinner (${surface})`, async ($, on) => {
    seedBand(on, { ...LIVE, call: "connecting", helpOpen: true });
    const ui = await $.ui.mount({ ...BAND, surface, props: { ...BAND.props, maxRows: 2 } });
    expect(await ui.find({ key: "status" })).toBeDefined();
    const help = await ui.find({ key: "help-0" });
    expect(text(help)).toContain("Hide this help");
    expect(text(help)).not.toMatch(/[⣾⣽⣻⢿⡿⣟⣯⣷]/);
    expect(await ui.find({ key: "help-1" })).toBeUndefined();
    await ui.unmount();
  });

  test(`an older persisted status yields to the engine until a valid poll arrives (${surface})`, async ($, on) => {
    seedBand(on, { voiceConnected: true, working: false });
    on("ui.render", { component: "AbovePrompt" }, ($, e) => {
      const { Text } = $.ui.resolve(e);
      return <Text>engine prompt</Text>;
    });
    const ui = await $.ui.mount({ ...BAND, surface });
    expect(await ui.find({ type: "Text", text: "engine prompt" })).toBeDefined();
    expect(await ui.find({ key: "call" })).toBeUndefined();
    await ui.unmount();
  });
}
