/**
 * Tests for the router's request body cap. Without one, any caller that can reach the bridge
 * (a hostile page in the user's browser included) could make it buffer an upload of any size
 * into memory, since every handler reads its body whole before parsing it. A body over the cap,
 * whether it declares its length or is found out while arriving, is discarded without being
 * kept, and what the client hears depends on the route: 413 everywhere, except the hook
 * endpoints, which acknowledge it with `{}` because a hook answered with an error would alarm or
 * block the Claude Code session (AGENTS.md: "hook endpoints never answer an unexpected payload
 * with an error"). Bodies under the cap are untouched.
 *
 * @see https://www.rfc-editor.org/rfc/rfc9110#name-413-content-too-large
 * @see https://code.claude.com/docs/en/hooks
 */
import { request } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerHookRoutes } from "../../src/claude/hooks-receiver.js";
import { MAX_BODY_BYTES, Router } from "../../src/http/router.js";
import { listen, type RunningServer } from "./helpers.js";
import type { ClaudeEvent } from "../../src/claude/events.js";
import type { EmitInput, EventKind } from "../../src/observability/events.js";

/** A cap small enough for a test to exceed without allocating megabytes. */
const CAP = 4096;
const BOUND = "sess-bound-1";
const HOOK_PATHS = [
  "/hooks/user-prompt-submit",
  "/hooks/stop",
  "/hooks/post-tool-use",
  "/hooks/notification",
  "/hooks/permission-request",
];

let server: RunningServer;
let events: ClaudeEvent[];
let logged: EmitInput<EventKind>[];
let handled: number;
let largestBodySeen: number;

beforeEach(async () => {
  events = [];
  logged = [];
  handled = 0;
  largestBodySeen = 0;
  const router = new Router({ maxBodyBytes: CAP });
  registerHookRoutes(router, {
    isBoundSession: (id) => id === BOUND,
    onEvent: (event) => {
      events.push(event);
    },
    emit: (event) => {
      logged.push(event);
    },
  });
  router.on("POST", "/echo", async (_req, res, ctx) => {
    handled += 1;
    const text = await ctx.text();
    largestBodySeen = Math.max(largestBodySeen, text.length);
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
 * Streams `body` to `path` in chunks without a `Content-Length`, resolving to the status and
 * body when the server answers or to the error when it cuts the connection.
 */
function postChunked(
  path: string,
  body: string,
): Promise<{ status: number; text: string } | { error: NodeJS.ErrnoException }> {
  const { hostname, port } = new URL(server.baseUrl);
  return new Promise((resolve) => {
    const req = request({ hostname, port, path, method: "POST", headers: { "transfer-encoding": "chunked" } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") });
      });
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

  it("serves a body exactly at the cap", async () => {
    const res = await fetch(`${server.baseUrl}/echo`, { method: "POST", body: "x".repeat(CAP) });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe(String(CAP));
  });

  describe("on every route but the hooks", () => {
    it("refuses a body that declares itself over the cap with 413, before the handler runs", async () => {
      const res = await fetch(`${server.baseUrl}/echo`, { method: "POST", body: "x".repeat(CAP + 1) });

      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ error: "request body too large" });
      expect(handled).toBe(0);
    });

    it("refuses an undeclared-length body with 413 once it passes the cap, without running the handler", async () => {
      const outcome = await postChunked("/echo", "x".repeat(CAP * 4));

      expect(outcome).toEqual({ status: 413, text: JSON.stringify({ error: "request body too large" }) });
      expect(handled).toBe(0);
    });

    it("refuses an oversized body on an unknown route too", async () => {
      const res = await fetch(`${server.baseUrl}/nowhere`, { method: "POST", body: "x".repeat(CAP + 1) });

      expect(res.status).toBe(413);
    });
  });

  describe("on the hook routes", () => {
    it("still acts on a hook payload under the cap", async () => {
      const res = await fetch(`${server.baseUrl}/hooks/stop`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: stopPayload(CAP - 100),
      });

      expect(res.status).toBe(200);
      expect(events.map((e) => e.kind)).toEqual(["stop"]);
    });

    it.each(HOOK_PATHS)("acknowledges a body that declares itself over the cap with 200 {} on %s", async (path) => {
      const res = await fetch(`${server.baseUrl}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: stopPayload(CAP + 1),
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({});
      expect(events).toEqual([]);
    });

    it("acknowledges an undeclared-length body with 200 {} once it passes the cap, on an intact connection", async () => {
      const outcome = await postChunked("/hooks/stop", stopPayload(CAP * 4));

      expect(outcome).toEqual({ status: 200, text: "{}" });
      expect(events).toEqual([]);
    });

    it("records the first discarded hook payload and no later one", async () => {
      for (const path of ["/hooks/stop", "/hooks/post-tool-use", "/hooks/stop"]) {
        await fetch(`${server.baseUrl}${path}`, { method: "POST", body: stopPayload(CAP + 1) });
      }

      expect(logged).toEqual([
        {
          level: "warn",
          src: "hooks",
          kind: "hooks.payload-dropped",
          msg: "a hook payload over the request body cap was discarded unread; later ones are discarded silently",
          data: {},
        },
      ]);
    });
  });

  it("keeps serving, and still parses a full body, after discarding an oversized one", async () => {
    await postChunked("/hooks/stop", stopPayload(CAP * 4));
    await postChunked("/echo", "x".repeat(CAP * 4));

    const res = await fetch(`${server.baseUrl}/hooks/stop`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stopPayload(CAP - 100),
    });
    const echo = await fetch(`${server.baseUrl}/echo`, { method: "POST", body: "x".repeat(CAP) });

    expect(res.status).toBe(200);
    expect(events.map((e) => e.kind)).toEqual(["stop"]);
    expect(await echo.text()).toBe(String(CAP));
    expect(largestBodySeen).toBe(CAP);
  });
});
