/**
 * Call summaries use event facts, never transcript words, and distinguish unfinished work from
 * a final request with no reply or notice. The sequences here are invented from the catalogue.
 */
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readCallSpan } from "../../src/observability/call-summary-reader.js";
import { CallSummarySink } from "../../src/observability/call-summary-sink.js";
import { EventLog } from "../../src/observability/event-log.js";
import { summarizeCall } from "../../src/observability/call-summary.js";
import type { LoggedEvent, EventKind } from "../../src/observability/events.js";

function event(kind: EventKind, seq: number, data: unknown = {}, ids: { call?: string; request?: string; permission?: string } = {}): LoggedEvent {
  const defaults: Partial<Record<EventKind, object>> = {
    "voice.started": { createMs: 100, user: "unnamed", boundTo: "fixture" },
    "request.handed-over": { chars: 12, voiceLines: 0, voiceChars: 0 },
    "request.reply-voiced": { afterMs: 100, reoffer: false },
  };
  const facts = typeof data === "object" && data !== null ? { ...defaults[kind], ...data } : data;
  return { v: 1, ts: `2026-11-10T12:00:${String(seq).padStart(2, "0")}.000Z`, seq, run: "r_test", level: "info", src: "bridge", kind, msg: "private words", data: facts, ...ids };
}
const call = { call: "live_test" };
const request = { ...call, request: "request_test" };
function sequence(middle: LoggedEvent[]): LoggedEvent[] {
  return [event("voice.started", 1, {}, call), event("call.summary-coverage", 2, {}, call), event("hooks.received", 3, { hook: "stop", bound: true, suppressed: 0 }, call), ...middle.map((e) => ({ ...e, seq: e.seq + 1 })), event("call.ended", 19, { by: "page" }, call), event("voice.ended", 20, { reason: "close_requested" }, call)];
}

describe("call summaries", () => {
  it("keeps one call across media replacement and ends it when its final media ends", async () => {
    const dir = await mkdtemp(join(tmpdir(), "summary-rejoin-"));
    const events = [
      event("voice.started", 1, {}, call),
      event("call.summary-coverage", 2, {}, call),
      event("call.standby-savings", 3, { mode: "measured", milliseconds: 20_000, usd: 0.01 }, call),
      event("voice.ended", 4, { reason: "connection_lost", continuing: true }, call),
      event("voice.started", 5, { rejoined: true }, call),
      event("call.ended", 6, { by: "phone" }, call),
      event("call.standby-savings", 7, { mode: "measured", milliseconds: 40_000, usd: 0.02 }, call),
      event("voice.ended", 8, { reason: "close_requested" }, call),
    ];
    const sink = new CallSummarySink(join(dir, "summaries"));
    for (const item of events.slice(0, 4)) sink.record(item);
    await sink.flush();
    expect(summarizeCall(events.slice(0, 4), "r_test", "live_test").endedAt).toBeNull();
    for (const item of events.slice(4)) sink.record(item);
    await sink.flush();
    const [file] = await readdir(join(dir, "summaries"));
    if (file === undefined) throw new Error("summary missing");
    expect(JSON.parse(await readFile(join(dir, "summaries", file), "utf8"))).toMatchObject({
      startedAt: events[0]?.ts, endedAt: events[7]?.ts,
      standbySavings: { mode: "measured", milliseconds: 60_000, usd: 0.03 },
    });
    await writeFile(join(dir, "bridge-2026-11-10.jsonl"), events.map((item) => JSON.stringify(item)).join("\n") + "\n");
    expect((await readCallSpan(dir, "2026-11-10", "2026-11-10")).calls).toBe(1);
  });

  it("persists standby savings and leaves older call records unknown", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vox-savings-"));
    const sink = new CallSummarySink(dir);
    const savings = { mode: "measured", milliseconds: 120_000, usd: 0.06 };
    const events = sequence([event("call.standby-savings", 3, savings, call)]);
    for (const entry of events) sink.record(entry);
    await sink.flush();
    const [file] = await readdir(dir);
    if (file === undefined) throw new Error("missing summary");
    expect(JSON.parse(await readFile(join(dir, file), "utf8"))).toMatchObject({ standbySavings: savings });
    expect(summarizeCall(sequence([]), "r_test", "live_test").standbySavings).toBeNull();
  });
  it("finds a clean call whose request received a spoken reply", () => {
    const result = summarizeCall(sequence([event("request.handed-over", 3, {}, request), event("request.reply-voiced", 4, {}, request)]), "r_test", "live_test");
    expect(result.requests).toEqual({ handedOver: 1, spoken: 1, noticeIssued: 0, lost: 0, open: 0, handoverPending: 0 });
    expect(result.flags).toEqual([]);
    expect(result.status).toBe("clean");
    expect(JSON.stringify(result)).not.toContain("private words");
  });
  it("flags a final request with neither reply nor notice", () => {
    const result = summarizeCall(sequence([event("request.handed-over", 3, {}, request), event("request.turn-ended", 4, { summary: "silent" }, request)]), "r_test", "live_test");
    expect(result.flags).toContain("request-lost");
    expect(result.requests.lost).toBe(1);
  });
  it("flags a dropped call", () => {
    const result = summarizeCall(sequence([event("call.ended", 3, { by: "page-lost" }, call)]), "r_test", "live_test");
    expect(result.flags).toContain("call-dropped");
    expect(result.drop).toEqual({ dropped: true, reason: "page-lost" });
  });
  it("reports a connection drop without copying its untrusted reason text", () => {
    const ending = [event("voice.started", 1, {}, call), event("call.summary-coverage", 2, {}, call), event("voice.ended", 3, { reason: "disconnected", sideband: { closeReason: "private words" } }, call)];
    const result = summarizeCall(ending, "r_test", "live_test");
    expect(result.drop).toEqual({ dropped: true, reason: "disconnected" });
    expect(JSON.stringify(result)).not.toContain("private words");
  });
  it("does not infer zero typed turns when no bound hook was observed", () => {
    const events = [event("voice.started", 1, {}, call), event("call.summary-coverage", 2, {}, call), event("call.ended", 3, { by: "page" }, call), event("voice.ended", 4, { reason: "close_requested" }, call)];
    const result = summarizeCall(events, "r_test", "live_test");
    expect(result.typedTurns).toBeNull();
    expect(result.status).toBe("unresolved");
  });
  it("flags a typed turn", () => {
    const result = summarizeCall(sequence([event("session.prompt-submitted", 3, { spoken: false }, call)]), "r_test", "live_test");
    expect(result.flags).toContain("typed-turn");
    expect(result.typedTurns).toBe(1);
  });
  it("flags an action followed promptly by a repeated request", () => {
    const result = summarizeCall(sequence([event("interrupt.sent", 3, { via: "escape" }, call), event("request.repeated", 4, { repeatsInFlight: 1 }, call)]), "r_test", "live_test");
    expect(result.flags).toContain("possibly-unmeant-action");
  });
  it("counts a bridge shutdown that ends the call as a bridge hang-up", () => {
    const events = [event("voice.started", 1, {}, call), event("call.summary-coverage", 2, {}, call), event("hooks.received", 3, { hook: "stop", bound: true, suppressed: 0 }, call), event("bridge.stopped", 4), event("voice.ended", 5, { reason: "close_requested" }, call)];
    const result = summarizeCall(events, "r_test", "live_test");
    expect(result.actions.hangup.bridge).toBe(1);
    expect(result.drop).toEqual({ dropped: false, reason: null });
  });
  it("does not attribute a preceding page hang-up to a later bridge shutdown", () => {
    const events = [event("voice.started", 1, {}, call), event("call.summary-coverage", 2, {}, call), event("hooks.received", 3, { hook: "stop", bound: true, suppressed: 0 }, call), event("call.ended", 4, { by: "page" }, call), event("bridge.stopped", 5), event("voice.ended", 6, { reason: "close_requested" }, call)];
    const result = summarizeCall(events, "r_test", "live_test");
    expect(result.actions.hangup.page).toBe(1);
    expect(result.actions.hangup.bridge).toBe(0);
  });
  it("counts recorded actions by their sources", () => {
    const events = [event("voice.started", 1, {}, call), event("call.summary-coverage", 2, {}, call), event("hooks.received", 3, { hook: "stop", bound: true, suppressed: 0 }, call), event("interrupt.sent", 4, { via: "escape" }, call), event("permission.resolved", 5, { behavior: "allow" }, { ...call, permission: "p1" }), event("permission.resolved", 6, { behavior: "deny" }, { ...call, permission: "p2" }), event("call.ended", 7, { by: "terminal" }, call), event("voice.ended", 8, { reason: "close_requested" }, call)];
    const result = summarizeCall(events, "r_test", "live_test");
    expect(result.actions.stop.trigger).toBe(1);
    expect(result.actions.approval.trigger).toBe(1);
    expect(result.actions.denial.trigger).toBe(1);
    expect(result.actions.hangup.terminal).toBe(1);
  });
  it("does not count a stop that failed before dispatch", () => {
    const result = summarizeCall(sequence([event("interrupt.requested", 3, {}, call), event("interrupt.failed", 4, { error: "private words" }, call)]), "r_test", "live_test");
    expect(result.actions.stop.trigger).toBe(0);
  });
  it("joins a handover that completes after the call to its queued request", () => {
    const events = [event("voice.started", 1, {}, call), event("call.summary-coverage", 2, {}, call), event("hooks.received", 3, { hook: "stop", bound: true, suppressed: 0 }, call), event("request.queued", 4, {}, request), event("call.ended", 5, { by: "page" }, call), event("voice.ended", 6, { reason: "close_requested" }, call)];
    const provisional = summarizeCall(events, "r_test", "live_test");
    expect(provisional.requests.handoverPending).toBe(1);
    expect(provisional.status).toBe("unresolved");
    const later = [...events, event("request.handed-over", 7, {}, { request: "request_test" }), event("request.reply-voiced", 8, {}, { request: "request_test" })];
    const final = summarizeCall(later, "r_test", "live_test");
    expect(final.requests.handedOver).toBe(1);
    expect(final.requests.spoken).toBe(1);
    expect(final.requests.handoverPending).toBe(0);
    expect(final.status).toBe("clean");
  });
  it("treats open requests as unresolved and incorporates later outcomes", () => {
    const events = sequence([event("request.handed-over", 3, {}, request)]);
    expect(summarizeCall(events, "r_test", "live_test").status).toBe("unresolved");
    const later = event("request.reply-voiced", 21, {}, { request: "request_test" });
    expect(summarizeCall([...events, later], "r_test", "live_test").status).toBe("clean");
  });
  it("counts an issued notice without assuming it was displayed", () => {
    const result = summarizeCall(sequence([event("request.handed-over", 3, {}, request), event("request.notice-issued", 4, { reason: "no-live-call" }, request)]), "r_test", "live_test");
    expect(result.requests.noticeIssued).toBe(1);
    expect(result.flags).toEqual([]);
  });
  it("persists a text-free summary at call end and revises it for a later reply", async () => {
    const dir = await mkdtemp(join(tmpdir(), "summary-test-"));
    const sink = new CallSummarySink(dir);
    for (const item of sequence([event("request.handed-over", 3, { text: "private words" }, request)])) sink.record(item);
    await sink.flush();
    const names = await readdir(dir);
    expect(names).toHaveLength(1);
    const path = join(dir, names[0] ?? "missing");
    const before = await readFile(path, "utf8");
    expect(before).not.toContain("private words");
    expect(JSON.parse(before)).toMatchObject({ status: "unresolved" });
    sink.record(event("request.reply-voiced", 21, {}, { request: "request_test" }));
    await sink.flush();
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ status: "clean" });
  });
  it("revises a persisted call when its queued handover finishes later", async () => {
    const dir = await mkdtemp(join(tmpdir(), "summary-late-handover-"));
    const sink = new CallSummarySink(dir);
    const events = [event("voice.started", 1, {}, call), event("call.summary-coverage", 2, {}, call), event("hooks.received", 3, { hook: "stop", bound: true, suppressed: 0 }, call), event("request.queued", 4, {}, request), event("call.ended", 5, { by: "page" }, call), event("voice.ended", 6, { reason: "close_requested" }, call)];
    for (const item of events) sink.record(item);
    await sink.flush();
    sink.record(event("request.handed-over", 7, {}, { request: "request_test" }));
    await sink.flush();
    const name = (await readdir(dir))[0] ?? "missing";
    expect(JSON.parse(await readFile(join(dir, name), "utf8"))).toMatchObject({ status: "unresolved", requests: { handedOver: 1, open: 1, handoverPending: 0 } });
    sink.record(event("request.reply-voiced", 8, {}, { request: "request_test" }));
    await sink.flush();
    expect(JSON.parse(await readFile(join(dir, name), "utf8"))).toMatchObject({ status: "clean", requests: { handedOver: 1, spoken: 1, handoverPending: 0 } });
  });
  it("bounds retained state across finished calls and still revises an open request", async () => {
    const dir = await mkdtemp(join(tmpdir(), "summary-bounded-"));
    const sink = new CallSummarySink(dir);
    let seq = 0;
    const record = (kind: EventKind, data: unknown, ids: { call?: string; request?: string } = {}): void => {
      sink.record({ ...event(kind, 1, data, ids), seq: ++seq, ts: "2026-11-10T12:00:00.000Z" });
    };
    record("voice.started", {}, call);
    record("call.summary-coverage", {}, call);
    record("hooks.received", { hook: "stop", bound: true, suppressed: 0 }, call);
    record("request.handed-over", {}, request);
    record("call.ended", { by: "page" }, call);
    record("voice.ended", { reason: "close_requested" }, call);
    // Check every completed call: a single retained event per call must exceed the bound.
    for (let i = 0; i < 32; i += 1) {
      const other = { call: `other_${String(i)}` };
      record("hooks.received", { hook: "stop", bound: true, suppressed: 0 });
      record("voice.started", {}, other);
      record("call.summary-coverage", {}, other);
      record("hooks.received", { hook: "stop", bound: true, suppressed: 0 }, other);
      record("call.ended", { by: "page" }, other);
      record("voice.ended", { reason: "close_requested" }, other);
      expect(sink.retainedEventCount).toBeLessThanOrEqual(6);
    }
    await sink.flush();
    expect(sink.retainedEventCount).toBeLessThanOrEqual(6);
    record("request.reply-voiced", {}, { request: "request_test" });
    await sink.flush();
    expect(sink.retainedEventCount).toBe(0);
    const summaries = await Promise.all((await readdir(dir)).map(async (name) => JSON.parse(await readFile(join(dir, name), "utf8")) as unknown));
    const retained = summaries.find((value) => typeof value === "object" && value !== null && Reflect.get(value, "call") === "live_test");
    expect(retained).toMatchObject({ call: "live_test", status: "clean", requests: { spoken: 1 } });
  });
  it("preserves a state directory and its files when summaries points to it", async () => {
    const home = await mkdtemp(join(tmpdir(), "summary-symlink-"));
    const state = join(home, ".agentvox");
    const events = join(state, "events");
    await mkdir(events, { recursive: true });
    await chmod(state, 0o755);
    const summaries = join(events, "summaries");
    await symlink(state, summaries);
    const old = join(state, `${"a".repeat(64)}.json`);
    await writeFile(old, "keep");
    await utimes(old, new Date("2026-10-01T00:00:00Z"), new Date("2026-10-01T00:00:00Z"));
    const log = new EventLog({ dir: events, run: "r_test", now: () => new Date("2026-11-12T12:00:00Z"), keepDays: 14 });
    await log.close();
    const sink = new CallSummarySink(summaries);
    for (const item of sequence([])) sink.record(item);
    await sink.flush();
    expect(sink.writeErrors).toBe(0);
    expect((await stat(state)).mode & 0o777).toBe(0o755);
    expect(await readFile(old, "utf8")).toBe("keep");
    expect((await readdir(state)).some((name) => /^[a-f0-9]{64}\.json$/.test(name) && name !== `${"a".repeat(64)}.json`)).toBe(true);
  });

  it("rejects a symlink at the selected temporary path and writes with a fresh suffix", async () => {
    const root = await mkdtemp(join(tmpdir(), "summary-temp-link-"));
    const dir = join(root, "summaries");
    await mkdir(dir);
    const victim = join(root, "victim");
    await writeFile(victim, "untouched");
    const name = createHash("sha256").update("r_test\0live_test").digest("hex");
    const temporary = join(dir, `${name}.json.0123456789abcdef.tmp`);
    await symlink(victim, temporary);
    const suffixes = ["0123456789abcdef", "fedcba9876543210"];
    const sink = new CallSummarySink(dir, { temporarySuffix: () => suffixes.shift() ?? "missing" });
    for (const item of sequence([])) sink.record(item);
    await sink.flush();
    expect(await readFile(victim, "utf8")).toBe("untouched");
    expect((await readdir(root)).sort()).toEqual(["summaries", "victim"]);
    expect(await readdir(dir)).toEqual([`${name}.json.0123456789abcdef.tmp`]);
    expect(sink.writeErrors).toBe(1);
    for (const item of sequence([])) sink.record(item);
    await sink.flush();
    expect(sink.writeErrors).toBe(1);
    expect(await readFile(victim, "utf8")).toBe("untouched");
    expect(JSON.parse(await readFile(join(dir, `${name}.json`), "utf8"))).toMatchObject({ run: "r_test", call: "live_test", status: "clean" });
    expect((await stat(join(dir, `${name}.json`))).mode & 0o777).toBe(0o600);
  });
  it("rejects an existing regular file at the selected temporary path", async () => {
    const dir = await mkdtemp(join(tmpdir(), "summary-temp-file-"));
    const name = createHash("sha256").update("r_test\0live_test").digest("hex");
    const temporary = join(dir, `${name}.json.0123456789abcdef.tmp`);
    await writeFile(temporary, "untouched");
    const sink = new CallSummarySink(dir, { temporarySuffix: () => "0123456789abcdef" });
    for (const item of sequence([])) sink.record(item);
    await sink.flush();
    expect(await readFile(temporary, "utf8")).toBe("untouched");
    expect(await readdir(dir)).toEqual([`${name}.json.0123456789abcdef.tmp`]);
    expect(sink.writeErrors).toBe(1);
  });
  it("prunes old summary files with the event retention window", async () => {
    const root = await mkdtemp(join(tmpdir(), "summary-retention-"));
    const dir = join(root, "summaries");
    await mkdir(dir);
    const old = join(dir, `${"a".repeat(64)}.json`);
    const recent = join(dir, `${"b".repeat(64)}.json`);
    const oldTemporary = `${old}.tmp`;
    const oldUniqueTemporary = `${old}.0123456789abcdef.tmp`;
    const unrelated = join(dir, "unrelated.json");
    await writeFile(old, "{}");
    await writeFile(recent, "{}");
    await writeFile(oldTemporary, "{}");
    await writeFile(oldUniqueTemporary, "{}");
    await writeFile(unrelated, "{}");
    await utimes(old, new Date("2026-10-28T12:00:00Z"), new Date("2026-10-28T12:00:00Z"));
    await utimes(oldUniqueTemporary, new Date("2026-10-28T12:00:00Z"), new Date("2026-10-28T12:00:00Z"));
    await utimes(oldTemporary, new Date("2026-10-28T12:00:00Z"), new Date("2026-10-28T12:00:00Z"));
    await utimes(unrelated, new Date("2026-10-28T12:00:00Z"), new Date("2026-10-28T12:00:00Z"));
    await utimes(recent, new Date("2026-10-29T12:00:00Z"), new Date("2026-10-29T12:00:00Z"));
    const log = new EventLog({ dir: root, run: "r_test", now: () => new Date("2026-11-12T12:00:00Z"), keepDays: 14 });
    await log.close();
    expect((await readdir(dir)).sort()).toEqual([`${"b".repeat(64)}.json`, "unrelated.json"]);
  });
  it("uses terminal tool completion and keeps a non-completion ambiguous", () => {
    const permissionA = { ...call, permission: "p_a" };
    const permissionB = { ...call, permission: "p_b" };
    const permissionC = { ...call, permission: "p_c" };
    const events = sequence([event("permission.observed", 3, {}, permissionA), event("permission.terminal-outcome", 4, { outcome: "approved" }, permissionA), event("permission.observed", 5, {}, permissionB), event("permission.terminal-outcome", 6, { outcome: "not-run" }, permissionB), event("permission.observed", 7, {}, permissionC)]);
    const result = summarizeCall(events, "r_test", "live_test");
    expect(result.actions.approval.terminal).toBeNull();
    expect(result.actions.denial.terminal).toBeNull();
    expect(result.terminalPermissions).toEqual({ approved: 1, notRun: 1, unknown: 1 });
  });
  it("reads a day span with later outcomes and reports incomplete records", async () => {
    const dir = await mkdtemp(join(tmpdir(), "summary-reader-"));
    const events = sequence([event("request.handed-over", 3, {}, request)]);
    await writeFile(join(dir, "bridge-2026-11-10.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
    await writeFile(join(dir, "bridge-2026-11-11.jsonl"), `${JSON.stringify(event("request.reply-voiced", 21, {}, { request: "request_test" }))}\ninvalid\n`);
    const result = await readCallSpan(dir, "2026-11-10", "2026-11-10");
    expect(result.calls).toBe(1);
    expect(result.requests.spoken).toBe(1);
    expect(result.requests.open).toBe(0);
    expect(result.incomplete).toBe(true);
  });
  it("counts a terminal completion during the call when its permission began earlier", () => {
    const earlier = event("permission.observed", 1, {}, { permission: "p_before" });
    const events = [earlier, event("voice.started", 2, {}, call), event("call.summary-coverage", 3, {}, call), event("hooks.received", 4, { hook: "post-tool-use", bound: true, suppressed: 0 }, call), event("permission.terminal-outcome", 5, { outcome: "approved" }, { ...call, permission: "p_before" }), event("call.ended", 6, { by: "page" }, call), event("voice.ended", 7, { reason: "close_requested" }, call)];
    expect(summarizeCall(events, "r_test", "live_test").terminalPermissions).toEqual({ approved: 1, notRun: 0, unknown: 0 });
  });
  it("names flagged calls using only ids, start times and codes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "summary-flagged-"));
    const events = [event("voice.started", 1, {}, call), event("call.summary-coverage", 2, {}, call), event("session.prompt-submitted", 3, { spoken: false }, call), event("call.ended", 4, { by: "page" }, call), event("voice.ended", 5, { reason: "close_requested" }, call)];
    await writeFile(join(dir, "bridge-2026-11-10.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
    const result = await readCallSpan(dir, "2026-11-10", "2026-11-10");
    expect(result.flaggedCalls).toEqual([{ run: "r_test", call: "live_test", startedAt: "2026-11-10T12:00:01.000Z", flags: ["typed-turn"] }]);
    expect(JSON.stringify(result)).not.toContain("private words");
  });
  it("retains known request totals when hook coverage for turns is missing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "summary-independent-"));
    const events = [event("voice.started", 1, {}, call), event("call.summary-coverage", 2, {}, call), event("request.queued", 3, {}, request), event("request.handed-over", 4, {}, request), event("request.reply-voiced", 5, {}, request), event("call.ended", 6, { by: "page" }, call), event("voice.ended", 7, { reason: "close_requested" }, call)];
    await writeFile(join(dir, "bridge-2026-11-10.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
    const result = await readCallSpan(dir, "2026-11-10", "2026-11-10");
    expect(result.requests.handedOver).toBe(1);
    expect(result.requests.spoken).toBe(1);
    expect(result.typedTurns).toBeNull();
    expect(result.typedShare).toBeNull();
  });
  it("reports unknown flag totals separately from observed historical flags", async () => {
    const dir = await mkdtemp(join(tmpdir(), "summary-unknown-flags-"));
    const events = [event("voice.started", 1, {}, call), event("voice.ended", 2, { reason: "disconnected" }, call)];
    await writeFile(join(dir, "bridge-2026-11-10.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
    const result = await readCallSpan(dir, "2026-11-10", "2026-11-10");
    expect(result.flags["call-dropped"]).toBeNull();
    expect(result.flags["request-lost"]).toBeNull();
    expect(result.observedFlags["call-dropped"]).toBe(0);
  });
  it("does not infer a drop from an older ending with no recorded source", () => {
    const events = [event("voice.started", 1, {}, call), event("voice.ended", 2, { reason: "disconnected" }, call)];
    const result = summarizeCall(events, "r_test", "live_test");
    expect(result.drop).toBeNull();
    expect(result.flags).not.toContain("call-dropped");
  });
  it("leaves unavailable counts unknown for older event sequences", () => {
    const result = summarizeCall([event("voice.started", 1, {}, call), event("call.ended", 2, { by: "page" }, call), event("voice.ended", 3, { reason: "close_requested" }, call)], "r_test", "live_test");
    expect(result.typedTurns).toBeNull();
    expect(result.requests.handedOver).toBeNull();
    expect(result.actions.stop.trigger).toBeNull();
    expect(result.requests.noticeIssued).toBeNull();
    expect(result.status).toBe("unresolved");
  });
});
