/**
 * Receipt health depends on observed per-request delivery across call/session boundaries.
 * Desktop marks carry words without hover; terminal retains hover explanations. Synthetic
 * presentation tests do not claim to verify native paint or real bridge delivery.
 * @see ../../../docs/superpowers/specs/2026-11-08-voice-band-states.md
 */
import { expect, mock, test } from "claude-code/testing";

import type { VoiceStatus } from "../types";
import { BAND, LIVE, seedBand } from "./testing/band-fixture";
import { liveState, standIn } from "./testing/fake-bridge";

for (const surface of ["terminal", "desktop"] as const) {
  test(`receipt uncertainty follows observed delivery, never a call start or unrelated session activity (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const initial = liveState("here");
    const session = initial.session;
    if (session === null) throw new Error("The fixture must have a bound session");
    const engine = standIn(on, "here", {
      ...initial,
      session: { ...session, activitySeen: false },
    });
    await $.session.start({ cwd: "/repo", surface, isInteractive: true });
    await clock.settle();
    expect((engine.stored("status") as VoiceStatus).health).toBeNull();
    engine.bridge.change({
      agent: { requests: [{ id: "new", delivery: "queued" }], lastEnded: null },
    });
    await clock.advance(1000);
    expect((engine.stored("status") as VoiceStatus).health).toBeNull();
    engine.bridge.change({
      agent: { requests: [{ id: "new", delivery: "delivered" }], lastEnded: null },
    });
    await clock.advance(1000);
    expect((engine.stored("status") as VoiceStatus).health?.known).toBe(false);
    const ui = await $.ui.mount({ ...BAND, surface });
    expect(await ui.find({ type: "Text", text: /^❓$/ })).toBeDefined();
    await ui.unmount();
    engine.bridge.change({ session: { ...session, activitySeen: true } });
    await clock.advance(1000);
    expect((engine.stored("status") as VoiceStatus).health?.known).toBe(false);
    engine.bridge.change({
      agent: { requests: [{ id: "new", delivery: "taken-up" }], lastEnded: null },
    });
    await clock.advance(1000);
    expect((engine.stored("status") as VoiceStatus).health).toBeNull();
    engine.bridge.change({
      agent: { requests: [{ id: "second", delivery: "delivered" }], lastEnded: null },
    });
    await clock.advance(1000);
    expect((engine.stored("status") as VoiceStatus).health?.known).toBe(false);
    engine.bridge.change({
      agent: { requests: [], lastEnded: { id: "second", delivery: "answered" } },
    });
    await clock.advance(1000);
    expect((engine.stored("status") as VoiceStatus).health).toBeNull();
  });

  for (const delivery of ["queued", "delivered"] as const) {
    test(`initial ${delivery} requests are baselined, but an observed queued-to-delivered transition counts (${surface})`, async ($, on) => {
      const clock = mock.clock(on, { now: 1_700_000_000_000 });
      const initial = liveState("here");
      const engine = standIn(on, "here", {
        ...initial,
        agent: { requests: [{ id: "old", delivery }], lastEnded: null },
      });
      await $.session.start({ cwd: "/repo", surface, isInteractive: true });
      await clock.settle();
      expect((engine.stored("status") as VoiceStatus).health).toBeNull();
      engine.bridge.change({
        agent: { requests: [{ id: "old", delivery: "delivered" }], lastEnded: null },
      });
      await clock.advance(1000);
      expect((engine.stored("status") as VoiceStatus).health?.known ?? null).toBe(
        delivery === "queued" ? false : null,
      );
    });
  }

  for (const boundary of [
    "call",
    "connecting",
    "ending",
    "reconnect",
    "run",
    "session",
    "session-recovery",
  ] as const) {
    test(`a ${boundary} boundary baselines retained delivery instead of claiming it was sent in this call (${surface})`, async ($, on) => {
      const clock = mock.clock(on, { now: 1_700_000_000_000 });
      const initial = liveState("here");
      const engine = standIn(on, "here", initial);
      await $.session.start({ cwd: "/repo", surface, isInteractive: true });
      await clock.settle();
      engine.bridge.change({
        agent: { requests: [{ id: "retained", delivery: "delivered" }], lastEnded: null },
      });
      await clock.advance(1000);
      expect((engine.stored("status") as VoiceStatus).health?.known).toBe(false);
      if (boundary === "call" || boundary === "connecting" || boundary === "ending") {
        engine.bridge.change({
          call: {
            phase: boundary === "call" ? "idle" : boundary,
            media: "laptop",
            placement: null,
          },
        });
        await clock.advance(1000);
        engine.bridge.change({ call: initial.call });
      } else if (boundary === "reconnect") {
        engine.bridge.down = true;
        await clock.advance(1000);
        engine.bridge.down = false;
      } else if (boundary === "session-recovery") {
        const session = initial.session;
        if (session === null) throw new Error("The fixture must have a bound session");
        engine.bridge.change({ session: { ...session, reachable: false } });
        await clock.advance(1000);
        expect((engine.stored("status") as VoiceStatus).health).toEqual({
          text: "Claude's session isn't answering",
          known: true,
        });
        engine.bridge.change({ session });
      } else if (boundary === "run") {
        engine.bridge.restart("run-2", engine.bridge.state);
      } else {
        engine.sessionId = "other";
        const session = initial.session;
        if (session === null) throw new Error("The fixture must have a bound session");
        engine.bridge.change({ session: { ...session, id: "other" } });
      }
      await clock.advance(5000);
      expect((engine.stored("status") as VoiceStatus).health).toBeNull();
    });
  }
}

for (const surface of ["terminal", "desktop"] as const) {
  for (const failure of ["unreachable", "undelivered"] as const) {
    test(`known ${failure} warning survives the conservative receipt baseline (${surface})`, async ($, on) => {
      const clock = mock.clock(on, { now: 1_700_000_000_000 });
      const initial = liveState("here");
      const session = initial.session;
      if (session === null) throw new Error("The fixture must have a bound session");
      const engine = standIn(on, "here", {
        ...initial,
        session: { ...session, reachable: failure !== "unreachable", activitySeen: false },
        agent: {
          requests: [],
          lastEnded: failure === "undelivered" ? { id: "old", delivery: "undelivered" } : null,
        },
      });
      await $.session.start({ cwd: "/repo", surface, isInteractive: true });
      await clock.settle();
      expect((engine.stored("status") as VoiceStatus).health).toEqual({
        text:
          failure === "unreachable"
            ? "Claude's session isn't answering"
            : "Claude didn't receive your last request",
        known: true,
      });
    });
  }
}

for (const surface of ["terminal", "desktop"] as const) {
  test(`marks reveal full explanations only on terminal hover (${surface})`, async ($, on) => {
    seedBand(on, {
      ...LIVE,
      pendingTool: "Bash",
      health: { text: "Can't tell yet whether Claude is receiving your requests", known: false },
    });
    const ui = await $.ui.mount({ ...BAND, surface });
    const hidden = (await ui.findAll({ type: "Box" })).filter(
      (box) => box.props["display"] === "none",
    );
    expect(hidden.length).toBe(surface === "desktop" ? 0 : 3);
    if (surface === "desktop") {
      expect(await ui.find({ type: "Text", text: " Waiting for your permission" })).toBeDefined();
      expect(await ui.find({ type: "Text", text: " Can't tell yet" })).toBeDefined();
    } else {
      expect(
        await ui.find({ type: "Text", text: " Waiting for your permission: Bash" }),
      ).toBeDefined();
      expect(
        await ui.find({
          type: "Text",
          text: " Can't tell yet whether Claude is receiving your requests",
        }),
      ).toBeDefined();
    }
    await ui.unmount();
  });
}
