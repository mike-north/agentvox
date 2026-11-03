/**
 * Tests for the `http.refused` events the router emits when a request-wide policy refuses a
 * request: a non-loopback `Host`, a cross-site `Origin`, or a body over the cap answered with the
 * default 413. Each refusal leaves exactly one event naming the method, the path and what was
 * refused, so a page that keeps failing to reach the bridge can be diagnosed from the log; no
 * event carries any of the body. A route with its own oversized-body policy (the hook endpoints) reports its own
 * losses, so the router stays quiet there.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-observability-design.md (§3.4, the silent hops)
 * @see https://fetch.spec.whatwg.org/#origin-header
 * @see https://www.rfc-editor.org/rfc/rfc9110#name-413-content-too-large
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerHookRoutes } from "../../src/claude/hooks-receiver.js";
import { Router } from "../../src/http/router.js";
import type { EmitInput, EventKind } from "../../src/observability/events.js";
import { getWithHost, listen, type RunningServer } from "./helpers.js";

/** A cap small enough for a test to exceed without allocating megabytes. */
const CAP = 1024;
/** Body content that must never appear in a log line. */
const MARKER = "do-not-log-this-body";

let server: RunningServer;
let events: EmitInput<EventKind>[];

beforeEach(async () => {
  events = [];
  const router = new Router({
    maxBodyBytes: CAP,
    emit: (event) => {
      events.push(event);
    },
  });
  registerHookRoutes(router, { isBoundSession: () => true, onEvent: () => undefined, emit: () => undefined });
  router.on("POST", "/echo", async (_req, res, ctx) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(await ctx.text());
  });
  server = await listen(router);
});

afterEach(async () => {
  await server.close();
});

const oversized = (): string => MARKER.repeat(Math.ceil((CAP * 2) / MARKER.length));

describe("the router records each refused request once, without its body", () => {
  it("records a cross-site Origin with the method, path and origin", async () => {
    const res = await fetch(`${server.baseUrl}/echo`, {
      method: "POST",
      headers: { "content-type": "text/plain", origin: "https://evil.example" },
      body: MARKER,
    });
    expect(res.status).toBe(403);
    expect(events).toEqual([
      {
        level: "warn",
        src: "bridge",
        kind: "http.refused",
        msg: 'refused POST /echo: cross-site Origin "https://evil.example"',
        data: { method: "POST", path: "/echo", reason: "origin" },
      },
    ]);
  });

  it("records a non-loopback Host", async () => {
    const res = await getWithHost(server.baseUrl, "/api/health", "attacker.example");
    expect(res.status).toBe(403);
    expect(events).toEqual([
      {
        level: "warn",
        src: "bridge",
        kind: "http.refused",
        msg: 'refused GET /api/health: Host "attacker.example" is not a loopback name',
        data: { method: "GET", path: "/api/health", reason: "host" },
      },
    ]);
  });

  it("records a body over the cap with its declared size, and none of its content", async () => {
    const body = oversized();
    const res = await fetch(`${server.baseUrl}/echo`, { method: "POST", headers: { "content-type": "text/plain" }, body });
    expect(res.status).toBe(413);
    expect(events).toEqual([
      {
        level: "warn",
        src: "bridge",
        kind: "http.refused",
        msg: `refused POST /echo: body over the ${String(CAP)}-byte cap (declared "${String(Buffer.byteLength(body))}" bytes), discarded unread`,
        data: { method: "POST", path: "/echo", reason: "body-too-large" },
      },
    ]);
  });

  it("leaves an oversized hook payload to the hook endpoints' own policy", async () => {
    const res = await fetch(`${server.baseUrl}/hooks/stop`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session_id: "s", last_assistant_message: oversized() }),
    });
    expect(res.status).toBe(200);
    expect(events).toEqual([]);
  });

  it("writes nothing for a request it accepts", async () => {
    const res = await fetch(`${server.baseUrl}/echo`, { method: "POST", headers: { "content-type": "text/plain" }, body: MARKER });
    expect(res.status).toBe(200);
    expect(events).toEqual([]);
  });

  it("never quotes a refused body", async () => {
    await fetch(`${server.baseUrl}/echo`, { method: "POST", headers: { "content-type": "text/plain" }, body: oversized() });
    await fetch(`${server.baseUrl}/echo`, {
      method: "POST",
      headers: { "content-type": "text/plain", origin: "https://evil.example" },
      body: MARKER,
    });
    expect(events).toHaveLength(2);
    expect(events.filter((e) => JSON.stringify(e).includes(MARKER))).toEqual([]);
  });
});
