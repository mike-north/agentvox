/**
 * Context claims stay within their binding and acknowledge only the exact row stored.
 * @see ../../../../docs/superpowers/specs/2026-11-12-settled-exchange-delivery.md
 */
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
  for (const path of ["/api/context/claim", "/api/context/receipt"]) {
    const index = engine.fetchUrls.findIndex((url) => new URL(url).pathname === path);
    expect(index).toBeGreaterThanOrEqual(0);
    expect(new URL(engine.fetchUrls[index] ?? "").port).toBe("0");
    expect(engine.fetchSocketPaths[index]).toBe("/tmp/vox-engine-home/.agentvox/run/7331.sock");
  }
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

test("a claimed request with an invalid context row id is never submitted; a valid claim still is", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, liveState(HERE));
  const submitted: string[] = [];
  on("prompt.submit", (_, e) => { submitted.push(e.text); return { text: e.text }; });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  engine.bridge.claims.push({ id: "invalid", text: "invalid signal", context: { rows: [{ id: "", text: ROW }], fallback: "invalid fallback" } });
  await clock.advance(2_000);
  expect(engine.bridge.claims).toHaveLength(0);
  expect(submitted).toEqual([]);

  engine.bridge.claims.push({ id: "valid", text: "valid signal", context: { rows: [{ id: "row-1", text: ROW }], fallback: "valid fallback" } });
  await clock.advance(2_000);
  expect(submitted).toEqual(["valid fallback"]);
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

test("compaction during an append prevents its late receipt from authorizing a signal", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, liveState(HERE));
  const submitted: string[] = [];
  let appended = false;
  let release: () => void = () => undefined;
  on("session.append", async (_, e, next) => {
    const result = await next(e);
    appended = true;
    await new Promise<void>((resolve) => { release = resolve; });
    return result;
  });
  on("session.compact", () => ({ messages: [{ role: "user", text: "Summary.", toolUses: [] }] }));
  on("prompt.submit", (_, e) => { submitted.push(e.text); return { text: e.text }; });
  engine.bridge.contextRows.push({ id: "row-1", text: ROW });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.advance(2_000);
  expect(appended).toBe(true);
  await $.session.compact({ trigger: "auto", messages: [{ role: "user", text: "Earlier.", toolUses: [] }] });
  release();
  await clock.advance(2_000);
  engine.bridge.claims.push({ id: "d-1", text: "short signal", context: { rows: [{ id: "row-1", text: ROW }], fallback: "full request" } });
  await clock.advance(2_000);
  expect(submitted).toEqual(["full request"]);
  expect(engine.bridge.hits.some((hit) => hit.path === "/api/context/receipt" && JSON.stringify(hit.body) === JSON.stringify({ sessionId: HERE, id: "row-1", stored: false }))).toBe(true);
});

test("a late context append after a full request starts no extra turn or action", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const storedRows: unknown[] = [];
  const engine = standIn(on, HERE, liveState(HERE));
  const submitted: string[] = [];
  const actions: string[] = [];
  let appendStarted = false;
  let release: () => void = () => undefined;
  on("session.append", async (_, e, next) => {
    appendStarted = true;
    await new Promise<void>((resolve) => { release = resolve; });
    const result = await next(e);
    storedRows.push(result.message);
    return result;
  });
  on("prompt.submit", (_, e) => {
    submitted.push(e.text);
    if (e.text === 'Full request: "synthetic words"') actions.push("requested action");
    return { text: e.text };
  });
  engine.bridge.contextRows.push({ id: "row-1", text: ROW });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.advance(2_000);
  expect(appendStarted).toBe(true);
  expect(storedRows).toEqual([]);
  // The bridge's receipt deadline passed, so it hands over the full quotation.
  engine.bridge.claims.push({ id: "d-1", text: 'Full request: "synthetic words"' });
  await clock.advance(2_000);
  expect(actions).toEqual(["requested action"]);
  release();
  await clock.advance(2_000);
  expect(storedRows).toEqual([expect.objectContaining({ type: "user", isMeta: true })]);
  expect(submitted).toEqual(['Full request: "synthetic words"']);
  expect(actions).toEqual(["requested action"]);
});

test("a rebind clears receipts even if the same session is bound again", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, liveState(HERE));
  const submitted: string[] = [];
  on("prompt.submit", (_, e) => { submitted.push(e.text); return { text: e.text }; });
  engine.bridge.contextRows.push({ id: "row-1", text: ROW });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.advance(2_000);
  engine.bridge.change({ session: liveState("sess-other").session });
  await clock.advance(2_000);
  engine.bridge.change({ session: liveState(HERE).session });
  await clock.advance(2_000);
  engine.bridge.claims.push({ id: "d-1", text: "short signal", context: { rows: [{ id: "row-1", text: ROW }], fallback: "full request" } });
  await clock.advance(2_000);
  expect(submitted).toEqual(["full request"]);
});

test("rebinding the same session invalidates its earlier receipts", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, liveState(HERE));
  const submitted: string[] = [];
  on("prompt.submit", (_, e) => { submitted.push(e.text); return { text: e.text }; });
  engine.bridge.contextRows.push({ id: "row-1", text: ROW });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.advance(2_000);
  const bound = engine.bridge.state.session;
  if (bound === null) throw new Error("expected a bound session");
  engine.bridge.change({ session: { ...bound, bindingGeneration: bound.bindingGeneration + 1 } });
  await clock.advance(2_000);
  engine.bridge.claims.push({ id: "d-1", text: "short signal", context: { rows: [{ id: "row-1", text: ROW }], fallback: "full request" } });
  await clock.advance(2_000);
  expect(submitted).toEqual(["full request"]);
});

for (const when of ["before", "after"] as const) {
  test(`a delayed context claim cannot append a row ${when} the band polls a same-session rebind`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const session = mock.session(on);
    const engine = standIn(on, HERE, liveState(HERE));
    const claimResponse = Promise.withResolvers<undefined>();
    engine.bridge.holdContextClaimUntil = claimResponse.promise;
    engine.bridge.contextRows.push({ id: "row-1", text: ROW });
    await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
    let bandPolls = 0;
    try {
      await clock.advance(2_000);
      expect(engine.bridge.contextRows).toEqual([]);
      expect(session.appended()).toEqual([]);
      const bound = engine.bridge.state.session;
      if (bound === null) throw new Error("expected a bound session");
      engine.bridge.change({ session: { ...bound, bindingGeneration: bound.bindingGeneration + 1 } });
      bandPolls = engine.bridge.pollSessionHeaders.length;
      if (when === "after") await clock.advance(2_000);
    } finally {
      claimResponse.resolve(undefined);
    }
    await clock.settle();
    if (when === "before") expect(engine.bridge.pollSessionHeaders.slice(bandPolls)).not.toContain(HERE);
    expect(session.appended()).toEqual([]);
    expect(engine.bridge.hits.filter((hit) => hit.path === "/api/context/receipt").map((hit) => hit.body)).toEqual([
      { sessionId: HERE, id: "row-1", stored: false },
    ]);
  });
}

test("a pending append cannot restore a receipt after a same-session rebind", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, liveState(HERE));
  const submitted: string[] = [];
  let appended = false;
  let release: () => void = () => undefined;
  on("session.append", async (_, e, next) => {
    const result = await next(e);
    appended = true;
    await new Promise<void>((resolve) => { release = resolve; });
    return result;
  });
  on("prompt.submit", (_, e) => { submitted.push(e.text); return { text: e.text }; });
  engine.bridge.contextRows.push({ id: "row-1", text: ROW });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.advance(2_000);
  expect(appended).toBe(true);
  const bound = engine.bridge.state.session;
  if (bound === null) throw new Error("expected a bound session");
  engine.bridge.change({ session: { ...bound, bindingGeneration: bound.bindingGeneration + 1 } });
  await clock.advance(2_000);
  release();
  await clock.advance(2_000);
  engine.bridge.claims.push({ id: "d-1", text: "short signal", context: { rows: [{ id: "row-1", text: ROW }], fallback: "full request" } });
  await clock.advance(2_000);
  expect(submitted).toEqual(["full request"]);
  expect(engine.bridge.hits.some((hit) => hit.path === "/api/context/receipt" && JSON.stringify(hit.body) === JSON.stringify({ sessionId: HERE, id: "row-1", stored: false }))).toBe(true);
});

test("a signal cannot use a receipt while compaction is still in flight", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, liveState(HERE));
  const submitted: string[] = [];
  let appendStarted = false;
  let compactStarted = false;
  let releaseAppend: () => void = () => undefined;
  let releaseCompact: () => void = () => undefined;
  on("session.append", async (_, e, next) => {
    const result = await next(e);
    appendStarted = true;
    await new Promise<void>((resolve) => { releaseAppend = resolve; });
    return result;
  });
  on("session.compact", async () => {
    compactStarted = true;
    await new Promise<void>((resolve) => { releaseCompact = resolve; });
    return { messages: [{ role: "user", text: "Summary.", toolUses: [] }] };
  });
  on("prompt.submit", (_, e) => { submitted.push(e.text); return { text: e.text }; });
  engine.bridge.contextRows.push({ id: "row-1", text: ROW });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.advance(2_000);
  expect(appendStarted).toBe(true);
  const compacting = $.session.compact({ trigger: "auto", messages: [{ role: "user", text: "Earlier.", toolUses: [] }] });
  await clock.advance(1_000);
  expect(compactStarted).toBe(true);
  releaseAppend();
  await clock.advance(2_000);
  engine.bridge.claims.push({ id: "d-1", text: "short signal", context: { rows: [{ id: "row-1", text: ROW }], fallback: "full request" } });
  await clock.advance(2_000);
  expect(submitted).toEqual(["full request"]);
  releaseCompact();
  await compacting;
});

test("a bridge restart invalidates receipts even when its first snapshot omits state", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, liveState(HERE));
  const submitted: string[] = [];
  on("prompt.submit", (_, e) => { submitted.push(e.text); return { text: e.text }; });
  engine.bridge.contextRows.push({ id: "row-1", text: ROW });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.advance(2_000);
  engine.bridge.restart("run-new", liveState(HERE));
  engine.bridge.pollBody = JSON.stringify({ run: "run-new", rev: 0, answers: [] });
  await clock.advance(2_000);
  engine.bridge.pollBody = null;
  await clock.advance(7_000);
  engine.bridge.claims.push({ id: "d-1", text: "short signal", context: { rows: [{ id: "row-1", text: ROW }], fallback: "full request" } });
  await clock.advance(2_000);
  expect(submitted).toEqual(["full request"]);
});
