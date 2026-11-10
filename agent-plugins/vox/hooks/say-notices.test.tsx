/**
 * The actual vox mod draws only the bridge's session-scoped say notices that ride its existing
 * poll, never tool results or model rows. Node integration tests separately drive these answers
 * from the real bridge and agent entries.
 * @see ../../../docs/superpowers/specs/2026-11-09-spoken-reply-notices.md
 */
import { expect, mock, test } from "claude-code/testing";
import { idleState, liveState, standIn } from "./testing/fake-bridge";

const HERE = "notice-caller";
const note = (outcome: string, text: string, sessionId = HERE) => ({ sessionId, text, outcome });

for (const surface of ["terminal", "desktop"] as const) {
  for (const [outcome, line] of [
    ["sent", "🔊 Tests passed. Ready. 😀"],
    ["no-live-call", "🔇 Not spoken (no-live-call): Tests passed. Ready. 😀"],
  ] as const) {
    test(`the bridge's ${outcome} notice is one display-only line (${surface})`, async ($, on) => {
      const clock = mock.clock(on, { now: 1_700_000_000_000 });
      const engine = standIn(on, HERE, idleState(HERE));
      const session = mock.session(on);
      const lines: string[] = [];
      on("ui.log", (_, e) => { lines.push(e.text); return { value: undefined }; });
      engine.bridge.nextNotices = [note(outcome, "Tests passed.\nReady. 😀")];
      await $.session.start({ cwd: "/repo", surface, isInteractive: true });
      await clock.advance(1000);
      expect(lines).toEqual([line]);
      expect(session.appended()).toEqual([]);
      await clock.advance(2000);
      expect(lines).toEqual([line]);
      // This recorder does see model-visible rows; absence above is a meaningful negative check.
      await $.session.append({ message: { type: "user", content: [{ type: "text", text: "positive control" }] } });
      expect(session.appended().length).toBe(1);
    });
  }

  test(`several notices in one poll are drawn in order, once each (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, idleState(HERE));
    const lines: string[] = [];
    on("ui.log", (_, e) => { lines.push(e.text); return { value: undefined }; });
    engine.bridge.nextNotices = [note("sent", "First."), note("no-live-call", "Second.")];
    await $.session.start({ cwd: "/repo", surface, isInteractive: true });
    await clock.advance(3000);
    expect(lines).toEqual(["🔊 First.", "🔇 Not spoken (no-live-call): Second."]);
  });

  test(`notices cost no request beyond the poll the band already makes (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, idleState(HERE));
    await $.session.start({ cwd: "/repo", surface, isInteractive: true });
    await clock.advance(10_000);
    expect(engine.bridge.hits.filter((hit) => hit.path.includes("notice"))).toEqual([]);
    // Every poll names the session so the bridge can hand over its notices.
    const polls = engine.bridge.pollSessionHeaders;
    expect(polls.length).toBeGreaterThanOrEqual(9);
    expect(new Set(polls)).toEqual(new Set([HERE]));
  });

  test(`resuming under a different id rejects the old session's notice (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, liveState(HERE));
    const lines: string[] = [];
    on("ui.log", (_, e) => { lines.push(e.text); return { value: undefined }; });
    await $.session.start({ cwd: "/repo", surface, isInteractive: true });
    await clock.advance(1000);
    engine.sessionId = "resumed-id";
    engine.bridge.change({ session: liveState("resumed-id").session });
    engine.bridge.nextNotices = [note("sent", "Old reply.")];
    await clock.advance(2000);
    expect(lines).toEqual([]);
  });

  for (const notices of [
    [note("sent", "Private.", "another-session")],
    [{ ...note("sent", "Wrong outcome."), outcome: "invalid-input" }],
    [{ ...note("sent", "Extra field."), secret: "not-allowed" }],
    [{ sessionId: HERE, text: "Missing outcome." }],
    "not an array",
  ]) {
    test(`a misaddressed or invalid notice draws nothing (${surface}, ${JSON.stringify(notices)})`, async ($, on) => {
      const clock = mock.clock(on, { now: 1_700_000_000_000 });
      const engine = standIn(on, HERE, idleState(HERE));
      const lines: string[] = [];
      on("ui.log", (_, e) => { lines.push(e.text); return { value: undefined }; });
      engine.bridge.nextNotices = notices as unknown[];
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
    engine.bridge.nextNotices = [note("sent", "😀".repeat(300))];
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

  test(`the existing curl fallback carries the notice and the session header (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, idleState(HERE));
    engine.fetchRefusal = "nonessential network traffic is disabled for this session";
    engine.bridge.nextNotices = [note("sent", "Done.")];
    const lines: string[] = [];
    on("ui.log", (_, e) => { lines.push(e.text); return { value: undefined }; });
    await $.session.start({ cwd: "/repo", surface, isInteractive: true });
    await clock.advance(1000);
    expect(lines).toEqual(["🔊 Done."]);
    expect(engine.bridge.hits.some((hit) => hit.path === "/api/surface/snapshot" && hit.via === "curl")).toBe(true);
    expect(engine.bridge.pollSessionHeaders.at(-1)).toBe(HERE);
  });
}
