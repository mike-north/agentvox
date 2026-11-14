/**
 * Tests for the `/api/requests/*` routes the bound session's plugin uses to pull spoken requests
 * and report their fate, exercised over real HTTP against a {@link Router} with fake deps
 * (design: docs/superpowers/specs/2026-11-02-idle-session-delivery.md). The bodies are the agent
 * leg's claim wire data (`agent-envelopes.ts` in `@agtvox/contracts`).
 *
 * @see ../../../contracts/src/agent-envelopes.ts
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  REQUEST_CLAIM_PATH,
  REQUEST_DELIVERED_PATH,
  REQUEST_DROPPED_PATH,
  registerRequestRoutes,
} from "../../src/http/requests-api.js";
import { Router } from "../../src/http/router.js";
import { privateHome } from "../support/private-home.js";
import { listen, listenPrivately, postJson, postSocketJson, type RunningServer, type RunningSocket } from "./helpers.js";
import type { RequestDelivered, RequestDropped, SpokenRequest } from "@agtvox/contracts";

const BOUND = "sess-bound";
const OTHER = "sess-other";

interface Harness {
  readonly server: RunningServer;
  readonly socket: RunningSocket;
  /** The plugin's reports that reached the bound session's adapter, in order. */
  readonly events: (RequestDelivered | RequestDropped)[];
  /** Session ids that polled for a request, in order. */
  readonly claims: string[];
  /** What the next claim from the bound session is answered with. */
  next: SpokenRequest | null;
}

let h: Harness;

beforeEach(async () => {
  const events: (RequestDelivered | RequestDropped)[] = [];
  const claims: string[] = [];
  const router = new Router();
  const state = { next: null as SpokenRequest | null };
  registerRequestRoutes(router, {
    claim: ({ sessionId }) => {
      claims.push(sessionId);
      if (sessionId !== BOUND) return null;
      const request = state.next;
      state.next = null;
      return request;
    },
    delivered: (report) => {
      if (report.sessionId !== BOUND) return false;
      events.push(report);
      return true;
    },
    dropped: (report) => {
      if (report.sessionId !== BOUND) return false;
      events.push(report);
      return true;
    },
  });
  const server = await listen(router);
  h = {
    server,
    socket: await listenPrivately(router, privateHome(), Number(new URL(server.baseUrl).port)),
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
  await h.socket.close();
  await h.server.close();
});

describe(`POST ${REQUEST_CLAIM_PATH}`, () => {
  it("hands the bound session the next request and records the poll", async () => {
    h.next = { id: "d_1", text: "[agentvox · request d_1] Spoken request from Ada:\n\"Run the tests.\"" };
    const res = await postSocketJson(h.socket.path, REQUEST_CLAIM_PATH, { sessionId: BOUND });
    expect(res).toEqual({ status: 200, body: { request: { id: "d_1", text: expect.stringContaining("d_1") as string } } });
    expect(h.claims).toEqual([BOUND]);
  });

  it("answers null when nothing waits", async () => {
    const res = await postSocketJson(h.socket.path, REQUEST_CLAIM_PATH, { sessionId: BOUND });
    expect(res).toEqual({ status: 200, body: { request: null } });
  });

  it("answers null to a session the bridge is not bound to", async () => {
    h.next = { id: "d_1", text: "x" };
    const res = await postSocketJson(h.socket.path, REQUEST_CLAIM_PATH, { sessionId: OTHER });
    expect(res).toEqual({ status: 200, body: { request: null } });
    expect(h.next).not.toBeNull();
  });

  it("rejects a claim without a session id", async () => {
    const res = await postSocketJson(h.socket.path, REQUEST_CLAIM_PATH, {});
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
  it("reports the delivery for the bound session", async () => {
    const res = await postJson(`${h.server.baseUrl}${REQUEST_DELIVERED_PATH}`, { sessionId: BOUND, requestId: "d_1" });
    expect(res).toEqual({ status: 200, body: { ok: true } });
    expect(h.events).toEqual([{ sessionId: BOUND, requestId: "d_1" }]);
  });

  it("tolerates fields it does not know and surrounding whitespace, passing on only the report", async () => {
    const res = await postJson(`${h.server.baseUrl}${REQUEST_DELIVERED_PATH}`, {
      sessionId: ` ${BOUND} `,
      requestId: "d_1",
      plugin: "vox 0.9",
    });
    expect(res).toEqual({ status: 200, body: { ok: true } });
    expect(h.events).toEqual([{ sessionId: BOUND, requestId: "d_1" }]);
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
  it("reports the drop with the reason", async () => {
    const res = await postJson(`${h.server.baseUrl}${REQUEST_DROPPED_PATH}`, {
      sessionId: BOUND,
      requestId: "d_1",
      reason: "a Stop stands",
    });
    expect(res).toEqual({ status: 200, body: { ok: true } });
    expect(h.events).toEqual([{ sessionId: BOUND, requestId: "d_1", reason: "a Stop stands" }]);
  });

  it("accepts a drop without a reason", async () => {
    await postJson(`${h.server.baseUrl}${REQUEST_DROPPED_PATH}`, { sessionId: BOUND, requestId: "d_1" });
    expect(h.events).toEqual([{ sessionId: BOUND, requestId: "d_1", reason: "" }]);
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
    expect(h.events).toEqual([]);
  });

  it("accepts a reason of exactly 500 characters, the shared limit", async () => {
    const res = await postJson(`${h.server.baseUrl}${REQUEST_DROPPED_PATH}`, {
      sessionId: BOUND,
      requestId: "d_1",
      reason: "x".repeat(500),
    });
    expect(res.status).toBe(200);
  });
});
