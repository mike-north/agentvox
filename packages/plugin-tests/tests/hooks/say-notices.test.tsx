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
    ["sent", "📨 Tests passed. Ready. 😀"],
    ["no-live-call", "🔇 Not spoken (no-live-call): Tests passed. Ready. 😀"],
    ["kept-for-next-call", "🔇 Not spoken yet: the call dropped; it may be offered on your next call: Tests passed. Ready. 😀"],
    ["append-rejected", "🔇 Not spoken (call refused the note): Tests passed. Ready. 😀"],
    ["not-heard", "🔇 Speech not confirmed: Tests passed. Ready. 😀"],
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
    expect(lines).toEqual(["📨 First.", "🔇 Not spoken (no-live-call): Second."]);
  });

  for (const transport of ["fetch", "curl"] as const) {
    test(`notices cost no request beyond the poll and claim a bound band already makes (${surface}, ${transport})`, async ($, on) => {
      const clock = mock.clock(on, { now: 1_700_000_000_000 });
      const engine = standIn(on, HERE, liveState(HERE));
      if (transport === "curl") engine.fetchRefusal = "nonessential network traffic is disabled for this session";
      await $.session.start({ cwd: "/repo", surface, isInteractive: true });
      await clock.advance(10_000);
      const requests = engine.bridge.hits.filter((hit) => hit.via === transport);
      // Notices share the snapshot; claims, the token ask and the session report have their own jobs.
      expect(requests.filter((hit) => hit.path === "/api/surface/snapshot")).toHaveLength(11);
      expect(requests.filter((hit) => hit.path === "/api/reply-token")).toHaveLength(1);
      expect(new Set(requests.map((hit) => hit.path))).toEqual(
        new Set(["/api/surface/snapshot", "/api/requests/claim", "/api/context/claim", "/api/reply-token", "/api/session-report"]),
      );
      // Every poll names the session so the bridge can hand over its notices.
      expect(new Set(engine.bridge.pollSessionHeaders)).toEqual(new Set([HERE]));
    });
  }

  test(`one failed poll delays a notice to the next successful poll, which draws it (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, liveState(HERE));
    const lines: string[] = [];
    on("ui.log", (_, e) => { lines.push(e.text); return { value: undefined }; });
    await $.session.start({ cwd: "/repo", surface, isInteractive: true });
    await clock.advance(1000);
    engine.bridge.down = true;
    await clock.advance(1000);
    engine.bridge.down = false;
    engine.bridge.nextNotices = [note("sent", "After the gap.")];
    // A failed poll slows the band to its idle cadence; the next success still draws the line.
    await clock.advance(8000);
    expect(lines).toEqual(["📨 After the gap."]);
  });

  test(`a bad notice beside a good one loses only the bad one; the band stays reachable and claims (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, liveState(HERE));
    const lines: string[] = [];
    on("ui.log", (_, e) => { lines.push(e.text); return { value: undefined }; });
    await $.session.start({ cwd: "/repo", surface, isInteractive: true });
    await clock.advance(1000);
    engine.bridge.nextNotices = [{ ...note("sent", "Unknown outcome."), outcome: "held" }, note("sent", "Good."), "junk"];
    const claimsBefore = engine.bridge.otherPaths().filter((path) => path === "/api/requests/claim").length;
    await clock.advance(3000);
    expect(lines).toEqual(["📨 Good."]);
    expect(engine.bridge.otherPaths().filter((path) => path === "/api/requests/claim").length).toBeGreaterThanOrEqual(claimsBefore + 3);
    expect(engine.bridge.polls().length).toBeGreaterThanOrEqual(4);
  });

  test(`a notice with an object-valued constructor field leaves valid notices and claims working (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, liveState(HERE));
    const lines: string[] = [];
    on("ui.log", (_, e) => { lines.push(e.text); return { value: undefined }; });
    engine.bridge.nextNotices = [
      { ...note("sent", "Malformed."), constructor: {} },
      note("sent", "Good."),
    ];
    await $.session.start({ cwd: "/repo", surface, isInteractive: true });
    await clock.advance(1000);
    expect(lines).toEqual(["📨 Good."]);
    expect(engine.bridge.otherPaths()).toContain("/api/requests/claim");
  });

  // The state check duplicates the bridge's own: a later change may hide the session id from roles
  // that do not need it, and this control role must keep seeing it for the check to hold.
  test(`a notice is dropped when the held state no longer names this session (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, liveState(HERE));
    const lines: string[] = [];
    on("ui.log", (_, e) => { lines.push(e.text); return { value: undefined }; });
    await $.session.start({ cwd: "/repo", surface, isInteractive: true });
    await clock.advance(1000);
    engine.bridge.nextNotices = [note("sent", "Stale binding.")];
    engine.bridge.duringPoll = () => { engine.bridge.change({ session: liveState("someone-else").session }); };
    await clock.advance(1000);
    expect(lines).toEqual([]);
  });

  test(`a session id that changes while a poll is in flight draws nothing from it (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, liveState(HERE));
    const lines: string[] = [];
    on("ui.log", (_, e) => { lines.push(e.text); return { value: undefined }; });
    await $.session.start({ cwd: "/repo", surface, isInteractive: true });
    await clock.advance(1000);
    engine.bridge.nextNotices = [note("sent", "Old session's reply.")];
    engine.bridge.duringPoll = () => { engine.sessionId = "cleared-id"; };
    await clock.advance(1000);
    expect(lines).toEqual([]);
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
    test(`a misaddressed or invalid notice draws nothing and leaves the band healthy (${surface}, ${JSON.stringify(notices)})`, async ($, on) => {
      const clock = mock.clock(on, { now: 1_700_000_000_000 });
      const engine = standIn(on, HERE, liveState(HERE));
      const lines: string[] = [];
      on("ui.log", (_, e) => { lines.push(e.text); return { value: undefined }; });
      engine.bridge.nextNotices = notices as unknown[];
      await $.session.start({ cwd: "/repo", surface, isInteractive: true });
      await clock.advance(3000);
      expect(lines).toEqual([]);
      expect(engine.bridge.otherPaths().filter((path) => path === "/api/requests/claim").length).toBeGreaterThanOrEqual(2);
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
    expect(lines).toEqual([`📨 ${"😀".repeat(237)}…`]);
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
    expect(lines).toEqual(["📨 Done."]);
    expect(engine.bridge.hits.some((hit) => hit.path === "/api/surface/snapshot" && hit.via === "curl")).toBe(true);
    expect(engine.bridge.pollSessionHeaders.at(-1)).toBe(HERE);
  });
}
