/**
 * Claimed delivery outcomes across the real adapter/router seam. The host and clock are fakes;
 * claims, reoffers, finalization and late receipts use production state machines.
 * @see https://github.com/mike-north/agentvox/issues/128
 */
import { unboundAgent } from "../support/adapter-delivery.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { VoiceCommand } from "@agtvox/contracts";
import { ClaudeCodeAdapter } from "../../src/claude/adapter.js";
import { DelegationRouter } from "../../src/core/delegation-router.js";
import type { EmitInput, EventKind } from "../../src/observability/events.js";

/** A private, deterministic host identity; no real session or socket is consulted. */
const session = { sessionId: "fixture-old", socketPath: "/fixture/123.sock", token: null, cwd: "/fixture", label: "fixture", interrupt: { kind: "none" as const } };

/** An isolated live call with real delivery state and an injected presence source. */
async function harness(options: { withoutDiscovery?: boolean } = {}) {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  const voice: VoiceCommand[] = [];
  const events: EmitInput<EventKind>[] = [];
  let presence: (reachable: boolean) => void = () => undefined;
  const adapter = new ClaudeCodeAdapter({ session, moduleReported: true, userName: () => null,
    watchPresence: (_path, changed) => { presence = changed; return () => undefined; },
    ...(options.withoutDiscovery === true ? {} : { relocate: () => Promise.resolve(null) }),
    emit: (event) => { events.push(event); },
  });
  const router = new DelegationRouter({ ...unboundAgent, agent: () => adapter,
    sendVoice: (command) => { voice.push(command); return true; },
    hangUp: () => Promise.resolve(), ui: () => undefined,
    speechSettle: { quietMs: 0, capMs: 0 }, logTranscript: false,
    emit: (event) => { events.push(event); },
  });
  adapter.events.subscribe((event) => { router.onAgentEvent(event); });
  router.onVoiceStarted(Date.now(), null);
  router.onInputTranscript({ type: "session.input_transcript.delta", event_id: "fixture-input", delta: "fixture request", start_ms: 100, end_ms: 500 });
  await router.onDelegation({ type: "session.delegation.created", event_id: "fixture-event", delegation: { id: "fixture-request", target: "client", type: "delegation" }, offset_ms: 600 });
  expect(adapter.claim(session.sessionId)?.id).toBe("fixture-request");
  return { adapter, router, voice, events, presence };
}

afterEach(() => { vi.useRealTimers(); });

describe("claimed delivery lifecycle", () => {
  it("gives a proven-safe reoffer its own bound and never tells it failed before that", async () => {
    const h = await harness();
    try {
      await vi.advanceTimersByTimeAsync(590_000);
      h.router.onSessionCleared();
      h.adapter.followClearedSession({ ...session, sessionId: "fixture-new" });
      expect(h.adapter.sessionChanged({ sessionId: session.sessionId, requestId: "fixture-request", reason: "session-changed" })).toBe(true);
      expect(h.adapter.claim("fixture-new")?.id).toBe("fixture-request");
      await vi.advanceTimersByTimeAsync(590_000);
      expect(h.router.requestsInFlight()).toHaveLength(1);
      expect(h.voice.filter((v) => v.kind === "commentary")).toEqual([]);
      expect(h.events.filter((e) => e.kind === "request.reoffered")).toHaveLength(1);
      h.adapter.delivered({ sessionId: "fixture-new", requestId: "fixture-request" });
      h.adapter.acceptHookEvent({ kind: "stop", sessionId: "fixture-new", lastAssistantMessage: "fixture answer", stopHookActive: false });
      expect(h.router.lastEndedRequest()).toEqual({ id: "fixture-request", delivery: "answered" });
    } finally { h.router.close(); h.adapter.close(); }
  });

  it("cannot reoffer a request after the bound told its outcome", async () => {
    const h = await harness();
    try {
      await vi.advanceTimersByTimeAsync(600_000);
      expect(h.voice.filter((v) => v.kind === "commentary")).toHaveLength(1);
      expect(h.router.lastEndedRequest()).toBeNull();
      h.adapter.followClearedSession({ ...session, sessionId: "fixture-new" });
      expect(h.adapter.sessionChanged({ sessionId: session.sessionId, requestId: "fixture-request", reason: "session-changed" })).toBe(false);
      expect(h.adapter.claim("fixture-new")).toBeNull();
      expect(h.events.filter((e) => e.kind === "request.reoffered")).toEqual([]);
    } finally { h.router.close(); h.adapter.close(); }
  });

  it("tells session loss immediately when a retired session has no discovery path", async () => {
    const h = await harness({ withoutDiscovery: true });
    try {
      await vi.advanceTimersByTimeAsync(1_000);
      h.adapter.retireSession();
      h.presence(false);
      expect(h.adapter.describe().session.reachable).toBe(false);
      expect(h.router.requestsInFlight()).toEqual([]);
      expect(h.events.find((e) => e.kind === "request.undelivered")).toMatchObject({ data: { reason: "session-gone", sinceHandoverMs: 1_000 } });
      expect(h.voice.filter((v) => v.kind === "commentary")).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(h.voice.filter((v) => v.kind === "commentary")).toHaveLength(1);
    } finally { h.router.close(); h.adapter.close(); }
  });

  it.each(["ended", "discarded"])("tells the outcome without waiting for the bound when %s", async (signal) => {
    const h = await harness();
    try {
      await vi.advanceTimersByTimeAsync(1_000);
      if (signal === "ended") { h.adapter.retireSession(); h.presence(false); await vi.advanceTimersByTimeAsync(0); }
      else h.adapter.dropped({ sessionId: session.sessionId, requestId: "fixture-request", reason: "queue discarded" });
      expect(h.router.requestsInFlight()).toEqual([]);
      const outcomes = h.voice.filter((v) => v.kind === "commentary");
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]?.content).toMatch(/never started/i);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(h.voice.filter((v) => v.kind === "commentary")).toHaveLength(1);
    } finally { h.router.close(); h.adapter.close(); }
  });
});
