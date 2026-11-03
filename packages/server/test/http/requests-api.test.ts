/**
 * Tests for the `/api/requests/*` routes the bound session's plugin uses to pull spoken requests
 * and report their fate, exercised over real HTTP against a {@link Router} with fake deps
 * (design: docs/superpowers/specs/2026-11-02-idle-session-delivery.md).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  REQUEST_CLAIM_PATH,
  REQUEST_DELIVERED_PATH,
  REQUEST_DROPPED_PATH,
  registerRequestRoutes,
} from "../../src/http/requests-api.js";
import { Router } from "../../src/http/router.js";
import { listen, postJson, type RunningServer } from "./helpers.js";
import type { ClaudeEvent } from "../../src/claude/events.js";
import type { SpokenRequest } from "@agtvox/contracts";

const BOUND = "sess-bound";
const OTHER = "sess-other";

interface Harness {
  readonly server: RunningServer;
  readonly events: ClaudeEvent[];
  /** Session ids that polled for a request, in order. */
  readonly claims: string[];
  /** What the next claim from the bound session is answered with. */
  next: SpokenRequest | null;
}

let h: Harness;

beforeEach(async () => {
  const events: ClaudeEvent[] = [];
  const claims: string[] = [];
  const router = new Router();
  const state = { next: null as SpokenRequest | null };
  registerRequestRoutes(router, {
    isBoundSession: (id) => id === BOUND,
    claimRequest: (id) => {
      claims.push(id);
      if (id !== BOUND) return null;
      const request = state.next;
      state.next = null;
      return request;
    },
    onEvent: (e) => events.push(e),
  });
  h = {
    server: await listen(router),
    events,
    claims,
    get next() {
      return state.next;
    },
    set next(value) {
      state.next = value;
    },
  };
});

afterEach(async () => {
  await h.server.close();
});

describe(`POST ${REQUEST_CLAIM_PATH}`, () => {
  it("hands the bound session the next request and records the poll", async () => {
    h.next = { id: "d_1", text: "[agentvox · request d_1] Spoken request from Ada:\n\"Run the tests.\"" };
    const res = await postJson(`${h.server.baseUrl}${REQUEST_CLAIM_PATH}`, { sessionId: BOUND });
    expect(res).toEqual({ status: 200, body: { request: { id: "d_1", text: expect.stringContaining("d_1") as string } } });
    expect(h.claims).toEqual([BOUND]);
  });

  it("answers null when nothing waits", async () => {
    const res = await postJson(`${h.server.baseUrl}${REQUEST_CLAIM_PATH}`, { sessionId: BOUND });
    expect(res).toEqual({ status: 200, body: { request: null } });
  });

  it("answers null to a session the bridge is not bound to", async () => {
    h.next = { id: "d_1", text: "x" };
    const res = await postJson(`${h.server.baseUrl}${REQUEST_CLAIM_PATH}`, { sessionId: OTHER });
    expect(res).toEqual({ status: 200, body: { request: null } });
    expect(h.next).not.toBeNull();
  });

  it("rejects a claim without a session id", async () => {
    const res = await postJson(`${h.server.baseUrl}${REQUEST_CLAIM_PATH}`, {});
    expect(res.status).toBe(400);
    expect(h.claims).toEqual([]);
  });

  it("rejects a cross-origin browser claim", async () => {
    const res = await postJson(`${h.server.baseUrl}${REQUEST_CLAIM_PATH}`, { sessionId: BOUND }, { origin: "https://evil.example" });
    expect(res.status).toBe(403);
    expect(h.claims).toEqual([]);
  });
});

describe(`POST ${REQUEST_DELIVERED_PATH}`, () => {
  it("emits request_received for the bound session", async () => {
    const res = await postJson(`${h.server.baseUrl}${REQUEST_DELIVERED_PATH}`, { sessionId: BOUND, requestId: "d_1" });
    expect(res).toEqual({ status: 200, body: { ok: true } });
    expect(h.events).toEqual([{ kind: "request_received", sessionId: BOUND, requestId: "d_1" }]);
  });

  it("refuses a report from a session the bridge is not bound to", async () => {
    const res = await postJson(`${h.server.baseUrl}${REQUEST_DELIVERED_PATH}`, { sessionId: OTHER, requestId: "d_1" });
    expect(res.status).toBe(409);
    expect(h.events).toEqual([]);
  });

  it("rejects a report without a request id", async () => {
    const res = await postJson(`${h.server.baseUrl}${REQUEST_DELIVERED_PATH}`, { sessionId: BOUND });
    expect(res.status).toBe(400);
    expect(h.events).toEqual([]);
  });
});

describe(`POST ${REQUEST_DROPPED_PATH}`, () => {
  it("emits request_dropped with the reason", async () => {
    const res = await postJson(`${h.server.baseUrl}${REQUEST_DROPPED_PATH}`, {
      sessionId: BOUND,
      requestId: "d_1",
      reason: "a Stop stands",
    });
    expect(res).toEqual({ status: 200, body: { ok: true } });
    expect(h.events).toEqual([{ kind: "request_dropped", sessionId: BOUND, requestId: "d_1", reason: "a Stop stands" }]);
  });

  it("accepts a drop without a reason", async () => {
    await postJson(`${h.server.baseUrl}${REQUEST_DROPPED_PATH}`, { sessionId: BOUND, requestId: "d_1" });
    expect(h.events).toEqual([{ kind: "request_dropped", sessionId: BOUND, requestId: "d_1", reason: "" }]);
  });

  it("refuses a drop from a session the bridge is not bound to", async () => {
    const res = await postJson(`${h.server.baseUrl}${REQUEST_DROPPED_PATH}`, { sessionId: OTHER, requestId: "d_1", reason: "x" });
    expect(res.status).toBe(409);
    expect(h.events).toEqual([]);
  });

  it("rejects a reason beyond 500 characters", async () => {
    const res = await postJson(`${h.server.baseUrl}${REQUEST_DROPPED_PATH}`, {
      sessionId: BOUND,
      requestId: "d_1",
      reason: "x".repeat(501),
    });
    expect(res.status).toBe(400);
  });
});
