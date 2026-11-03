/**
 * Tests for the router's request body cap. Without one, any caller that can reach the bridge
 * (a hostile page in the user's browser included) could make it buffer an upload of any size
 * into memory, since every handler reads its body whole before parsing it. A body that declares
 * itself over the cap is refused with 413 before any handler runs; one that does not declare its
 * length is cut off as soon as it passes the cap. Bodies under the cap are untouched.
 *
 * @see https://www.rfc-editor.org/rfc/rfc9110#name-413-content-too-large
 */
import { request } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerHookRoutes } from "../../src/claude/hooks-receiver.js";
import type { ClaudeEvent } from "../../src/core/contracts.js";
import { MAX_BODY_BYTES, Router } from "../../src/http/router.js";
import { listen, type RunningServer } from "./helpers.js";

/** A cap small enough for a test to exceed without allocating megabytes. */
const CAP = 4096;
const BOUND = "sess-bound-1";

let server: RunningServer;
let events: ClaudeEvent[];
let handled: number;

beforeEach(async () => {
  events = [];
  handled = 0;
  const router = new Router({ maxBodyBytes: CAP });
  registerHookRoutes(router, {
    isBoundSession: (id) => id === BOUND,
    onEvent: (event) => {
      events.push(event);
    },
  });
  router.on("POST", "/echo", async (_req, res, ctx) => {
    handled += 1;
    const text = await ctx.text();
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(String(text.length));
  });
  server = await listen(router);
});

afterEach(async () => {
  await server.close();
});

/** A Stop hook payload padded to `bytes` bytes with a long assistant message. */
function stopPayload(bytes: number): string {
  const skeleton = JSON.stringify({ session_id: BOUND, last_assistant_message: "" });
  return JSON.stringify({ session_id: BOUND, last_assistant_message: "m".repeat(bytes - skeleton.length) });
}

/**
 * Streams `body` to `path` in chunks without a `Content-Length`, resolving to the status when the
 * server answers or to the error when it cuts the connection.
 */
function postChunked(path: string, body: string): Promise<{ status: number } | { error: NodeJS.ErrnoException }> {
  const { hostname, port } = new URL(server.baseUrl);
  return new Promise((resolve) => {
    const req = request({ hostname, port, path, method: "POST", headers: { "transfer-encoding": "chunked" } }, (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0 });
    });
    req.on("error", (error: NodeJS.ErrnoException) => {
      resolve({ error });
    });
    for (let at = 0; at < body.length; at += 1024) req.write(body.slice(at, at + 1024));
    req.end();
  });
}

describe("request body cap", () => {
  it("defaults to a cap that fits any hook payload but bounds the process", () => {
    expect(MAX_BODY_BYTES).toBe(8 * 1024 * 1024);
  });

  it("refuses a body that declares itself over the cap with 413, before the handler runs", async () => {
    const res = await fetch(`${server.baseUrl}/echo`, { method: "POST", body: "x".repeat(CAP + 1) });

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "request body too large" });
    expect(handled).toBe(0);
  });

  it("serves a body exactly at the cap", async () => {
    const res = await fetch(`${server.baseUrl}/echo`, { method: "POST", body: "x".repeat(CAP) });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe(String(CAP));
  });

  it("still acts on a hook payload under the cap", async () => {
    const res = await fetch(`${server.baseUrl}/hooks/stop`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stopPayload(CAP - 100),
    });

    expect(res.status).toBe(200);
    expect(events.map((e) => e.kind)).toEqual(["stop"]);
  });

  it("cuts off an undeclared-length body once it passes the cap, holding no more of it", async () => {
    const outcome = await postChunked("/hooks/stop", stopPayload(CAP * 4));

    // The server destroys the request: the client sees either the connection reset or no
    // acknowledgement, never a 200.
    expect("error" in outcome ? "cut off" : outcome.status).not.toBe(200);
    expect(events).toEqual([]);
  });

  it("keeps serving after cutting an oversized body off", async () => {
    await postChunked("/hooks/stop", stopPayload(CAP * 4));

    const res = await fetch(`${server.baseUrl}/hooks/stop`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stopPayload(CAP - 100),
    });

    expect(res.status).toBe(200);
    expect(events.map((e) => e.kind)).toEqual(["stop"]);
  });
});
