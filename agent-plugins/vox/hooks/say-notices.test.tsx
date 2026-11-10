/**
 * The actual vox mod draws only session-scoped bridge notices, never tool results or model rows.
 * Node integration tests separately drive these responses from the real bridge and agent entries.
 * @see ../../../docs/superpowers/specs/2026-11-09-spoken-reply-notices.md
 */
import { expect, mock, test } from "claude-code/testing";
import { idleState, liveState, standIn } from "./testing/fake-bridge";

const HERE = "notice-caller";

for (const surface of ["terminal", "desktop"] as const) {
  for (const [outcome, line] of [
    ["sent", "🔊 Tests passed. Ready. 😀"],
    ["no-live-call", "🔇 Not spoken (no-live-call): Tests passed. Ready. 😀"],
    ["invalid-input", "🔇 Not spoken (invalid-input): Tests passed. Ready. 😀"],
  ] as const) {
    test(`the bridge's ${outcome} notice is one display-only line (${surface})`, async ($, on) => {
      const clock = mock.clock(on, { now: 1_700_000_000_000 });
      const engine = standIn(on, HERE, idleState(HERE));
      const session = mock.session(on);
      const lines: string[] = [];
      on("ui.log", (_, e) => { lines.push(e.text); return { value: undefined }; });
      engine.bridge.nextNoticeBody = JSON.stringify({ notice: { run: "run-1", sessionId: HERE,
        text: "Tests passed.\nReady. 😀", outcome } });
      await $.session.start({ cwd: "/repo", surface, isInteractive: true });
      await clock.advance(1000);
      expect(lines).toEqual([line]);
      expect(session.appended()).toEqual([]);
      await clock.advance(1000);
      expect(lines).toEqual([line]);
      // This recorder does see model-visible rows; absence above is a meaningful negative check.
      await $.session.append({ message: { type: "user", content: [{ type: "text", text: "positive control" }] } });
      expect(session.appended().length).toBe(1);
    });
  }

  test(`resuming under a different id rejects the old session's notice (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, liveState(HERE));
    const lines: string[] = [];
    on("ui.log", (_, e) => { lines.push(e.text); return { value: undefined }; });
    await $.session.start({ cwd: "/repo", surface, isInteractive: true });
    await clock.advance(1000);
    engine.sessionId = "resumed-id";
    engine.bridge.change({ session: liveState("resumed-id").session });
    engine.bridge.nextNoticeBody = JSON.stringify({ notice: { run: "run-1", sessionId: HERE,
      text: "Old reply.", outcome: "sent" } });
    await clock.advance(2000);
    expect(lines).toEqual([]);
  });

  for (const notice of [
    { run: "run-1", sessionId: "another-session", text: "Private.", outcome: "sent" },
    { run: "old-run", sessionId: HERE, text: "Old bridge.", outcome: "sent" },
    { run: "run-1", sessionId: HERE, text: "Wrong outcome.", outcome: "not-bound-session" },
    { run: "run-1", sessionId: HERE, text: "Extra field.", outcome: "sent", secret: "not-allowed" },
  ]) {
    test(`an invalid or misaddressed notice draws nothing (${surface}, ${JSON.stringify(notice)})`, async ($, on) => {
      const clock = mock.clock(on, { now: 1_700_000_000_000 });
      const engine = standIn(on, HERE, idleState(HERE));
      const lines: string[] = [];
      on("ui.log", (_, e) => { lines.push(e.text); return { value: undefined }; });
      engine.bridge.nextNoticeBody = JSON.stringify({ notice });
      await $.session.start({ cwd: "/repo", surface, isInteractive: true });
      await clock.advance(2000);
      expect(lines).toEqual([]);
    });
  }

  test(`the notice stays one line and truncates Unicode without splitting a surrogate pair (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, idleState(HERE));
    const lines: string[] = [];
    on("ui.log", (_, e) => { lines.push(e.text); return { value: undefined }; });
    engine.bridge.nextNoticeBody = JSON.stringify({ notice: { run: "run-1", sessionId: HERE,
      text: "😀".repeat(300), outcome: "sent" } });
    await $.session.start({ cwd: "/repo", surface, isInteractive: true });
    await clock.advance(1000);
    expect(lines).toEqual([`🔊 ${"😀".repeat(237)}…`]);
  });

  test(`bridge down leaves no notice and never adds a model row (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, idleState(HERE));
    const session = mock.session(on);
    const lines: string[] = [];
    on("ui.log", (_, e) => { lines.push(e.text); return { value: undefined }; });
    engine.bridge.down = true;
    await $.session.start({ cwd: "/repo", surface, isInteractive: true });
    await clock.advance(5000);
    expect(lines).toEqual([]);
    expect(session.appended()).toEqual([]);
  });

  test(`one pending notice never blocks state, claims or session start (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, idleState(HERE));
    const pending: { finish?: () => void } = {};
    let requests = 0;
    engine.bridge.noticeReply = () => {
      requests += 1;
      return new Promise((resolve) => {
        pending.finish = () => { resolve({ value: { status: 200, ok: true, headers: {}, text: '{"notice":null}' } }); };
      });
    };
    await $.session.start({ cwd: "/repo", surface, isInteractive: true });
    await clock.advance(5000);
    expect(requests).toBe(1);
    expect(engine.bridge.polls().length).toBeGreaterThanOrEqual(5);
    expect(engine.bridge.otherPaths().filter((path) => path === "/api/requests/claim").length).toBeGreaterThanOrEqual(4);
    if (pending.finish === undefined) throw new Error("the bounded notice request never started");
    pending.finish();
    await clock.settle();
  });

  test(`a response arriving after an unpolled session change is discarded (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, idleState(HERE));
    const lines: string[] = [];
    on("ui.log", (_, e) => { lines.push(e.text); return { value: undefined }; });
    const pending: { finish?: () => void } = {};
    engine.bridge.noticeReply = () => new Promise((resolve) => {
      pending.finish = () => { resolve({ value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ notice: {
        run: "run-1", sessionId: HERE, text: "Late private reply.", outcome: "sent",
      } }) } }); };
    });
    await $.session.start({ cwd: "/repo", surface, isInteractive: true });
    await clock.advance(1000);
    // The held state is still old: only a fresh session.id read can catch this race.
    engine.sessionId = "new-session";
    if (pending.finish === undefined) throw new Error("the notice request never started");
    pending.finish();
    await clock.settle();
    expect(lines).toEqual([]);
  });


  // A say that reaches the bridge while the mod is bound must find a waiting request, whatever its
  // offset against the mod's tick and the bridge's 750 ms hold. The simulated bridge below holds a
  // request for 750 ms of fake time, hands a published notice to the open request only, and loses
  // it otherwise, exactly as the real transport does.
  for (const offset of Array.from({ length: 20 }, (_, i) => i * 50)) {
    test(`a say ${offset} ms into the tick finds an open notice request (${surface})`, async ($, on) => {
      const clock = mock.clock(on, { now: 1_700_000_000_000 });
      const engine = standIn(on, HERE, idleState(HERE));
      const lines: string[] = [];
      on("ui.log", (_, e) => { lines.push(e.text); return { value: undefined }; });
      let virtualMs = 0;
      let open: { readonly expiresAt: number; readonly answer: (body: string) => void } | null = null;
      engine.bridge.noticeReply = () => new Promise((resolve) => {
        open = {
          expiresAt: virtualMs + 750,
          answer: (text) => { resolve({ value: { status: 200, ok: true, headers: {}, text } }); },
        };
      });
      const step = async (): Promise<void> => {
        virtualMs += 50;
        await clock.advance(50);
        if (open !== null && virtualMs >= open.expiresAt) {
          const expired: { answer: (body: string) => void } = open;
          open = null;
          expired.answer(JSON.stringify({ notice: null }));
          await clock.settle();
        }
      };
      await $.session.start({ cwd: "/repo", surface, isInteractive: true });
      // Settle into steady state: several ticks and waits have already come and gone.
      while (virtualMs < 5000 + offset) await step();
      const waiting: { readonly answer: (body: string) => void } | null = open;
      if (waiting !== null) {
        open = null;
        waiting.answer(JSON.stringify({ notice: { run: "run-1", sessionId: HERE, text: "Reply.", outcome: "sent" } }));
      }
      await clock.settle();
      expect(waiting, "no notice request was open when the say arrived").not.toBeNull();
      expect(lines).toEqual(["🔊 Reply."]);
    });
  }

  // A bridge that answers at once (a conflict, or a session it no longer binds) must not be spun
  // on: the loop waits for the next tick instead of re-arming without a pause.
  for (const [label, reply] of [
    ["an immediate empty answer", { status: 200, ok: true, headers: {}, text: '{"notice":null}' }],
    ["a conflict", { status: 409, ok: false, headers: {}, text: '{"error":"active"}' }],
  ] as const) {
    test(`${label} is retried once per tick, never in a tight loop (${surface})`, async ($, on) => {
      const clock = mock.clock(on, { now: 1_700_000_000_000 });
      const engine = standIn(on, HERE, idleState(HERE));
      let requests = 0;
      engine.bridge.noticeReply = () => { requests += 1; return Promise.resolve({ value: reply }); };
      await $.session.start({ cwd: "/repo", surface, isInteractive: true });
      await clock.advance(5000);
      expect(requests).toBeGreaterThanOrEqual(4);
      expect(requests).toBeLessThanOrEqual(6);
    });
  }

  test(`the existing curl fallback carries a notice without changing its text (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, idleState(HERE));
    engine.fetchRefusal = "nonessential network traffic is disabled for this session";
    engine.bridge.nextNoticeBody = JSON.stringify({ notice: { run: "run-1", sessionId: HERE,
      text: "Done.", outcome: "sent" } });
    const lines: string[] = [];
    on("ui.log", (_, e) => { lines.push(e.text); return { value: undefined }; });
    await $.session.start({ cwd: "/repo", surface, isInteractive: true });
    await clock.advance(1000);
    expect(lines).toEqual(["🔊 Done."]);
    expect(engine.bridge.hits.some((hit) => hit.path === "/api/surface/say-notice" && hit.via === "curl")).toBe(true);
  });

}
