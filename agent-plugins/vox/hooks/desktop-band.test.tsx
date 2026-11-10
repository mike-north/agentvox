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
  test(`a new call here, after moving the call from a session still working on a request, starts with no warning (${surface})`, async ($, on) => {
    // Pins how the band draws a move: the call in another session ended while Claude worked on a
    // request there, then Call here re-bound the bridge, which starts this session with no last
    // request (the bridge's own tests in packages/server/test/server-delivery.test.ts pin that).
    // The band's first line on the new call then carries no warning.
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const elsewhere = liveState("other", {
      agent: { requests: [{ id: "item_working", delivery: "taken-up" }], lastEnded: null },
    });
    const engine = standIn(on, "here", elsewhere);
    await $.session.start({ cwd: "/repo", surface, isInteractive: true });
    await clock.settle();
    // The call there ends; Claude is still working on the request in that session.
    engine.bridge.change({ call: { phase: "idle", media: null, placement: null } });
    await clock.advance(1000);
    // Call here: the bridge re-binds to this session and the call comes up.
    const here = liveState("here");
    engine.bridge.change({
      session: here.session,
      call: { phase: "idle", media: null, placement: { id: "call-5", status: "waiting" } },
      agent: { requests: [], lastEnded: null },
    });
    await clock.advance(1000);
    engine.bridge.change({ call: here.call });
    await clock.advance(1000);

    const status = engine.stored("status") as VoiceStatus;
    expect(status.call).toBe("live");
    expect(status.boundHere).toBe(true);
    expect(status.health).toBeNull();
    const ui = await $.ui.mount({ ...BAND, surface });
    const drawn = JSON.stringify(await ui.drawn());
    expect(drawn).not.toContain("didn't receive");
    expect(drawn).not.toContain("⚠️");
    await ui.unmount();
  });
}

for (const surface of ["terminal", "desktop"] as const) {
  test(`a request whose session went away mid-turn may not have finished, never "didn't receive" (${surface})`, async ($, on) => {
    // Regression: the band said Claude didn't receive a request it had taken up before its
    // session died; the voice already said it may not have finished.
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, "here", liveState("here", { agent: { requests: [], lastEnded: { id: "cut", delivery: "unfinished" } } }));
    await $.session.start({ cwd: "/repo", surface, isInteractive: true });
    await clock.settle();
    expect((engine.stored("status") as VoiceStatus).health).toEqual({ text: "Your last request may not have finished", known: true });
  });

  test(`a move that withdrew the other session's last request warns once, naming that session (${surface})`, async ($, on) => {
    // Regression: after the move the new session's band had no sign at all of the lost request.
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(
      on,
      "here",
      liveState("here", { agent: { requests: [], lastEnded: null, movedFrom: { label: "other-repo", request: "lost", status: "withdrawn" } } }),
    );
    await $.session.start({ cwd: "/repo", surface, isInteractive: true });
    await clock.settle();
    expect((engine.stored("status") as VoiceStatus).health).toEqual({
      text: "Claude didn't receive your last request in other-repo",
      known: true,
    });
    const ui = await $.ui.mount({ ...BAND, surface });
    expect(JSON.stringify(await ui.drawn())).toContain("⚠️");
    await ui.unmount();
    // The bridge clears it once that call ends or a request is made here; the band follows.
    engine.bridge.change({ agent: { requests: [], lastEnded: null, movedFrom: null } });
    await clock.advance(1000);
    expect((engine.stored("status") as VoiceStatus).health).toBeNull();
  });

  test(`a move that left the other session's last request handed over there says so plainly, with no warning (${surface})`, async ($, on) => {
    // Regression: the band warned "Claude didn't receive your last request in other-repo" for a
    // request that session's plugin had claimed, and that Claude there runs after its current work.
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(
      on,
      "here",
      liveState("here", { agent: { requests: [], lastEnded: null, movedFrom: { label: "other-repo", request: "held", status: "handed-over" } } }),
    );
    await $.session.start({ cwd: "/repo", surface, isInteractive: true });
    await clock.settle();
    const status = engine.stored("status") as VoiceStatus;
    expect(status.health).toBeNull();
    expect(status.requestElsewhere).toBe("Your last request is still with other-repo: Claude picks it up there after its current work");
    const ui = await $.ui.mount({ ...BAND, surface });
    const drawn = JSON.stringify(await ui.drawn());
    expect(drawn).toContain("📨");
    expect(drawn).not.toContain("⚠️");
    expect(drawn).not.toContain("didn't receive");
    await ui.unmount();
    engine.bridge.change({ agent: { requests: [], lastEnded: null, movedFrom: null } });
    await clock.advance(1000);
    expect((engine.stored("status") as VoiceStatus).requestElsewhere).toBeNull();
  });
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
