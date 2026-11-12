/** A plugin claims context only on proven surfaces and acknowledges the exact stored row. */
import { expect, mock, test } from "claude-code/testing";
import { liveState, standIn } from "./testing/fake-bridge";

const HERE = "sess-here";
const ROW = "[agentvox · context 1] Conversation context only. Do not act.\n\"synthetic words\"";

test("a terminal stores context as a hidden row without starting a turn", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const session = mock.session(on);
  const engine = standIn(on, HERE, liveState(HERE));
  engine.bridge.contextRows.push({ id: "row-1", text: ROW });
  const prompts: string[] = [];
  on("prompt.submit", (_, e) => { prompts.push(e.text); return { text: e.text }; });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.advance(2_000);
  expect(session.appended().map((row) => row.message.content)).toEqual([[{ type: "text", text: ROW }]]);
  expect(session.appended()[0]?.message.isMeta).toBe(true);
  expect(prompts).toEqual([]);
  expect(engine.toasts).toEqual([]);
  expect(engine.bridge.hits.some((hit) => hit.path === "/api/context/receipt" && JSON.stringify(hit.body) === JSON.stringify({ sessionId: HERE, id: "row-1", stored: true }))).toBe(true);
});

test("desktop declines context so the request carries the words", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const session = mock.session(on);
  const engine = standIn(on, HERE, liveState(HERE));
  engine.bridge.contextRows.push({ id: "row-1", text: ROW });
  await $.session.start({ cwd: "/repo", surface: "desktop", isInteractive: true });
  await clock.advance(2_000);
  expect(session.appended()).toEqual([]);
  expect(engine.bridge.hits.some((hit) => hit.path === "/api/context/claim" && JSON.stringify(hit.body) === JSON.stringify({ sessionId: HERE, compatible: false }))).toBe(true);
  expect(engine.bridge.contextRows).toHaveLength(1);
});

test("a refused context row is reported as not stored", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, liveState(HERE));
  engine.bridge.contextRows.push({ id: "row-1", text: ROW });
  on("session.append", () => ({ deny: "refused" }));
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.advance(2_000);
  expect(engine.bridge.hits.some((hit) => hit.path === "/api/context/receipt" && JSON.stringify(hit.body) === JSON.stringify({ sessionId: HERE, id: "row-1", stored: false }))).toBe(true);
});

test("a rewritten context row is reported as not stored", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, liveState(HERE));
  engine.bridge.contextRows.push({ id: "row-1", text: ROW });
  on("session.append", (_, e, next) => next({ ...e, message: { ...e.message, content: [{ type: "text", text: "rewritten" }] } }));
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.advance(2_000);
  expect(engine.bridge.hits.some((hit) => hit.path === "/api/context/receipt" && JSON.stringify(hit.body) === JSON.stringify({ sessionId: HERE, id: "row-1", stored: false }))).toBe(true);
});

test("absence from bounded history does not negate an acknowledged row", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, liveState(HERE));
  const submitted: string[] = [];
  on("session.messages", () => ({ value: [] }));
  on("prompt.submit", (_, e) => { submitted.push(e.text); return { text: e.text }; });
  engine.bridge.contextRows.push({ id: "row-1", text: ROW });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.advance(2_000);
  engine.bridge.claims.push({ id: "d-1", text: "short signal", context: { rows: [{ id: "row-1", text: ROW }], fallback: "full request" } });
  await clock.advance(2_000);
  expect(submitted).toEqual(["short signal"]);
  expect(engine.bridge.hits.some((hit) => hit.path === "/api/context/fallback")).toBe(false);
});

test("a row not acknowledged by this plugin makes it submit the full request", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, liveState(HERE));
  const submitted: string[] = [];
  on("prompt.submit", (_, e) => { submitted.push(e.text); return { text: e.text }; });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  engine.bridge.claims.push({ id: "d-1", text: "short signal", context: { rows: [{ id: "row-1", text: ROW }], fallback: "full request" } });
  await clock.advance(2_000);
  expect(submitted).toEqual(["full request"]);
  expect(engine.bridge.hits.some((hit) => hit.path === "/api/context/fallback" && JSON.stringify(hit.body) === JSON.stringify({ sessionId: HERE, requestId: "d-1", reason: "receipt" }))).toBe(true);
});

test("compaction invalidates an acknowledged row even if matching older text remains", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, liveState(HERE));
  const submitted: string[] = [];
  on("session.messages", () => ({ value: [{ role: "user", content: ROW }] }));
  on("session.compact", () => ({ messages: [{ role: "user", text: "Summary.", toolUses: [] }] }));
  on("prompt.submit", (_, e) => { submitted.push(e.text); return { text: e.text }; });
  engine.bridge.contextRows.push({ id: "row-1", text: ROW });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.advance(2_000);
  await $.session.compact({ trigger: "auto", messages: [{ role: "user", text: "Earlier.", toolUses: [] }] });
  engine.bridge.claims.push({ id: "d-1", text: "short signal", context: { rows: [{ id: "row-1", text: ROW }], fallback: "full request" } });
  await clock.advance(2_000);
  expect(submitted).toEqual(["full request"]);
  expect(engine.bridge.hits.some((hit) => hit.path === "/api/context/fallback" && JSON.stringify(hit.body) === JSON.stringify({ sessionId: HERE, requestId: "d-1", reason: "receipt" }))).toBe(true);
});
