/**
 * The spoken-request claim loop: while the bridge is bound to this session, the module asks for
 * the next spoken request every second, submits it as the user's own turn, and tells the bridge
 * whether it entered. It does not ask while the bridge is bound elsewhere or down. Each request
 * is submitted once, and a claim waiting on a running turn does not stop the polling.
 *
 * Whether the bridge is bound here comes from the band's poll of the surface snapshot (the fake
 * bridge in ./testing/fake-bridge.ts). Routes and bodies: packages/server
 * src/http/requests-api.ts. Design: docs/superpowers/specs/2026-11-02-idle-session-delivery.md.
 */
import type { On } from "claude-code";
import { expect, mock, test } from "claude-code/testing";

import { BRIDGE, liveState, standIn, type FakeBridge } from "./testing/fake-bridge";

const SESSION_ID = "sess-here";

const ENVELOPE = [
  "[agentvox · request d_7] Spoken request from Ada:",
  '"Run the tests."',
  "Reply for voice with the `say` tool, or the `vox say` shell command if the tool is missing: as short as you can while giving the user what they need to understand and decide, at most six sentences. If you put a choice or question to the user, explain it aloud with the options. Several questions or decisions: say how many and name them in one sentence, then put the first one in that same reply, then one per reply, waiting for each answer; if the user asks for them all at once, give them all. Code, paths, lists and long output stay in the terminal. Act on the request as transcribed; ask one short question first only if the words look garbled or cut off, or make no sense for this project.",
].join("\n");

interface Posted {
  url: string;
  body: unknown;
}

/** A bridge with a call up, bound to this session; the test moves it elsewhere or takes it down. */
function seed(on: On): FakeBridge {
  return standIn(on, SESSION_ID, liveState(SESSION_ID)).bridge;
}

/** Every request-handoff POST the module made, in order (polls and surface commands left out). */
function posted(bridge: FakeBridge): Posted[] {
  return bridge.hits
    .filter((hit) => hit.path.startsWith("/api/requests/"))
    .map((hit) => ({ url: `${BRIDGE}${hit.path}`, body: hit.body }));
}

function urls(bridge: FakeBridge): string[] {
  return posted(bridge).map((p) => p.url.replace(BRIDGE, ""));
}

test("a claimed request is submitted as the user's turn and reported delivered", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const bridge = seed(on);
  const submitted: unknown[] = [];
  on("prompt.submit", (_, e) => {
    submitted.push({ text: e.text, origin: e.origin });
    return { text: e.text };
  });
  bridge.claims.push({ id: "d_7", text: ENVELOPE });

  await $.session.start({ cwd: "/repo", surface: "desktop", isInteractive: true });
  await clock.advance(1000);

  // Submitted bare, as the person's own words: the plugin origin with asUser set.
  expect(submitted).toEqual([
    { text: ENVELOPE, origin: { kind: "plugin", name: "agentvox", asUser: true } },
  ]);
  expect(posted(bridge)).toContainEqual({
    url: `${BRIDGE}/api/requests/delivered`,
    body: { sessionId: SESSION_ID, requestId: "d_7" },
  });
  expect(urls(bridge).filter((u) => u === "/api/requests/dropped")).toEqual([]);
});

test("a request the engine refuses is reported dropped with the engine's reason", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const bridge = seed(on);
  on("prompt.submit", () => ({ drop: "a Stop hook blocked the prompt" }));
  bridge.claims.push({ id: "d_8", text: ENVELOPE });

  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.advance(1000);

  expect(posted(bridge)).toContainEqual({
    url: `${BRIDGE}/api/requests/dropped`,
    body: { sessionId: SESSION_ID, requestId: "d_8", reason: "a Stop hook blocked the prompt" },
  });
  expect(urls(bridge).filter((u) => u === "/api/requests/delivered")).toEqual([]);
});

test("a dropped request's reason is cut to the bridge's limit", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const bridge = seed(on);
  on("prompt.submit", () => ({ drop: "x".repeat(800) }));
  bridge.claims.push({ id: "d_9", text: ENVELOPE });

  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.advance(1000);

  const dropped = posted(bridge).find((p) => p.url.endsWith("/api/requests/dropped"));
  expect((dropped?.body as { reason: string } | undefined)?.reason.length).toBe(500);
});

test("no claims are made while the bridge is bound to another session", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const bridge = seed(on);
  bridge.state = liveState("sess-elsewhere");
  const submitted: unknown[] = [];
  on("prompt.submit", (_, e) => {
    submitted.push(e.text);
    return { text: e.text };
  });

  await $.session.start({ cwd: "/repo", surface: "desktop", isInteractive: true });
  await clock.advance(5000);

  expect(urls(bridge)).toEqual([]);
  expect(submitted).toEqual([]);
});

test("a request waiting on a running turn does not stop the claims, and each is submitted once", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const bridge = seed(on);
  const submitted: string[] = [];
  // The engine holds a mid-turn prompt until the turn ends: this one never resolves in the test.
  on("prompt.submit", (_, e) => {
    submitted.push(e.text);
    return new Promise(() => undefined);
  });
  bridge.claims.push({ id: "d_10", text: ENVELOPE });

  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.advance(1000);
  await clock.advance(1000);
  await clock.advance(1000);

  expect(submitted).toEqual([ENVELOPE]);
  expect(urls(bridge).filter((u) => u === "/api/requests/claim").length).toBeGreaterThanOrEqual(3);
  expect(urls(bridge).filter((u) => u !== "/api/requests/claim")).toEqual([]);
});

test("a bridge that went down is not asked for requests", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const bridge = seed(on);
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.advance(1000);
  bridge.down = true;
  await clock.advance(1000); // the poll sees the bridge gone
  const before = urls(bridge).length;

  await clock.advance(3000);

  expect(urls(bridge).length).toBe(before);
});


test("a session change after claim drops the request without submitting it", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, SESSION_ID, liveState(SESSION_ID));
  const submitted: string[] = [];
  on("prompt.submit", (_, e) => { submitted.push(e.text); return { text: e.text }; });
  engine.bridge.claims.push({ id: "d_clear", text: ENVELOPE });
  engine.duringClaim = () => { engine.sessionId = "sess-after-clear"; };
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.advance(1000);
  expect(submitted).toEqual([]);
  expect(posted(engine.bridge)).toContainEqual({
    url: `${BRIDGE}/api/requests/dropped`,
    body: { sessionId: SESSION_ID, requestId: "d_clear", reason: "session-changed" },
  });
});

test("clear retires the old session and reports its successor without waiting for a tick", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, SESSION_ID, liveState(SESSION_ID));
  on("session.end", (_, e) => ({ sessionId: e.sessionId }));
  on("classic.SessionStart", () => ({}));
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.session.end({ reason: "clear", sessionId: SESSION_ID, resume: { id: SESSION_ID } });
  expect(engine.bridge.hits.some((hit) => hit.path === "/api/session-retirement" &&
    (hit.body as { sessionId?: string; socketPath?: string }).sessionId === SESSION_ID && (hit.body as { socketPath?: string }).socketPath === "/tmp/cc-socks/123.sock")).toBe(true);
  engine.sessionId = "sess-after-clear";
  await $.classic.SessionStart({ source: "clear" });
  expect(engine.bridge.hits.some((hit) => hit.path === "/api/session-report" &&
    (hit.body as { sessionId?: string }).sessionId === "sess-after-clear")).toBe(true);
});


test("a clear during context verification drops the claim before submission", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, SESSION_ID, liveState(SESSION_ID));
  const submitted: string[] = [];
  on("prompt.submit", (_, e) => { submitted.push(e.text); return { text: e.text }; });
  engine.bridge.claims.push({ id: "d_context_clear", text: "signal", context: { rows: [{ id: "row", text: "context" }], fallback: "full request" } });
  engine.duringClaim = () => { engine.duringSurfaces = () => { engine.sessionId = "sess-after-clear"; }; };
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.advance(1000);
  expect(submitted).toEqual([]);
  expect(posted(engine.bridge)).toContainEqual({
    url: `${BRIDGE}/api/requests/dropped`,
    body: { sessionId: SESSION_ID, requestId: "d_context_clear", reason: "session-changed" },
  });
});

test("resume on the same socket continues its persistent ordering", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, SESSION_ID, liveState(SESSION_ID));
  const key = "report-seq:/tmp/cc-socks/123.sock";
  engine.persistent.set(key, { seq: 70, updatedAt: 1_699_999_999_000 });
  on("session.end", (_, e) => ({ sessionId: e.sessionId }));
  on("classic.SessionStart", () => ({}));
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  await $.session.end({ reason: "resume", sessionId: SESSION_ID, resume: { id: SESSION_ID } });
  engine.sessionId = "sess-resumed";
  await $.classic.SessionStart({ source: "resume" });
  const events = engine.bridge.hits.filter((hit) => hit.path === "/api/session-report" || hit.path === "/api/session-retirement");
  const retirement = events.find((hit) => hit.path === "/api/session-retirement");
  const resumed = events.find((hit) => hit.path === "/api/session-report" && (hit.body as { sessionId?: string }).sessionId === "sess-resumed");
  const retiredSequence = (retirement?.body as { sequence: number }).sequence;
  const resumedSequence = (resumed?.body as { sequence: number }).sequence;
  expect(retiredSequence).toBeGreaterThan(70);
  expect(resumedSequence).toBeGreaterThan(retiredSequence);
  expect((engine.persistent.get(key) as { seq: number }).seq).toBeGreaterThanOrEqual(resumedSequence);
});
