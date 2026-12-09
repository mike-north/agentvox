/**
 * Tests for the router's cross-site guard: a page on another site in the user's browser can send
 * the bridge a request without a CORS preflight (a form post, or a `fetch` whose body is
 * `text/plain`), and the browser delivers it whether or not the page may read the answer. The
 * `Origin` header such a request carries is refused at the router's entry point, before any
 * handler runs, on every surface: hook endpoints, the spoken-request routes, the tool endpoints,
 * `/api/*` and reads. Requests without an `Origin` (Claude Code's hooks, curl, the MCP server)
 * and from loopback pages pass.
 *
 * @see https://fetch.spec.whatwg.org/#cors-safelisted-request-header (what needs no preflight)
 * @see https://fetch.spec.whatwg.org/#origin-header
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerHookRoutes } from "../../src/claude/hooks-receiver.js";
import { registerApiRoutes, type SayCall } from "../../src/http/api.js";
import { registerRequestRoutes } from "../../src/http/requests-api.js";
import { Router, isBridgeOrigin } from "../../src/http/router.js";
import { listen, type RunningServer } from "./helpers.js";
import type { ClaudeEvent } from "../../src/claude/events.js";

const BOUND = "sess-bound-1";
let server: RunningServer;
let events: (ClaudeEvent | SayCall)[];

beforeEach(async () => {
  events = [];
  const router = new Router();
  const onEvent = (event: ClaudeEvent | SayCall): void => {
    events.push(event);
  };
  registerHookRoutes(router, { isBoundSession: (id) => id === BOUND, onEvent, permissionHoldMs: 50 });
  registerRequestRoutes(router, {
    claim: () => null,
    delivered: (report) => {
      if (report.sessionId !== BOUND) return false;
      onEvent({ kind: "request_received", ...report });
      return true;
    },
    dropped: (report) => {
      if (report.sessionId !== BOUND) return false;
      onEvent({ kind: "request_dropped", ...report });
      return true;
    },
  });
  registerApiRoutes(router, { ready: () => Promise.resolve({ outcome: "unknown-session" as const, message: "not under test" }),
    replyToken: () => ({ token: null, handoff: null }),
    say: (call) => {
      onEvent(call);
      return "sent";
    },
    run: "r_test01",
  });
  server = await listen(router);
});

afterEach(async () => {
  await server.close();
});

/**
 * A simple request as a hostile page would send it: a POST whose body is `text/plain`, which
 * needs no preflight, carrying JSON the bridge's handlers would parse. `origin` is the header the
 * browser attaches; null sends none, as a non-browser client does.
 */
function simplePost(path: string, body: unknown, origin: string | null): Promise<Response> {
  return fetch(`${server.baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "text/plain", ...(origin === null ? {} : { origin }) },
    body: JSON.stringify(body),
  });
}

/** Every state-changing route, with a body its handler would otherwise act on. */
const STATE_CHANGING: readonly { path: string; body: unknown }[] = [
  { path: "/hooks/stop", body: { session_id: BOUND, last_assistant_message: "done" } },
  { path: "/hooks/post-tool-use", body: { session_id: BOUND, tool_name: "Bash", tool_input: { command: "ls" } } },
  { path: "/hooks/notification", body: { session_id: BOUND, message: "hi", notification_type: "idle_prompt" } },
  { path: "/hooks/user-prompt-submit", body: { session_id: BOUND, prompt: "[agentvox · request d1] x" } },
  { path: "/hooks/permission-request", body: { session_id: BOUND, tool_name: "Bash", tool_input: { command: "rm -rf x" } } },
  { path: "/api/requests/delivered", body: { sessionId: BOUND, requestId: "d1" } },
  { path: "/api/requests/dropped", body: { sessionId: BOUND, requestId: "d1", reason: "no" } },
  { path: "/api/tools/say", body: { text: "hello" } },
  {
    path: "/api/surface/commands",
    body: {
      surface: { host: "cli", role: "launcher", id: "l1" },
      command: { type: "command", id: "c1", name: "session.bind", args: { sessionId: "s-1" } },
    },
  },
];

describe("cross-site guard at the router entry point", () => {
  for (const { path, body } of STATE_CHANGING) {
    it(`refuses a simple POST to ${path} from another site before its handler runs`, async () => {
      const res = await simplePost(path, body, "https://evil.example");

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "cross-origin requests are not allowed" });
      expect(events).toEqual([]);
    });
  }

  it("refuses the opaque origin `null` (a sandboxed frame or a data: page)", async () => {
    const res = await simplePost("/hooks/stop", STATE_CHANGING[0]?.body, "null");

    expect(res.status).toBe(403);
    expect(events).toEqual([]);
  });

  it("refuses a cross-site GET as well, so the policy has no method-shaped hole", async () => {
    const res = await fetch(`${server.baseUrl}/api/health`, { headers: { origin: "https://evil.example" } });

    expect(res.status).toBe(403);
  });

  it("still acts on a hook posted without an Origin, as Claude Code posts it", async () => {
    const res = await simplePost("/hooks/stop", STATE_CHANGING[0]?.body, null);

    expect(res.status).toBe(200);
    expect(events.map((e) => ("kind" in e ? e.kind : "say"))).toEqual(["stop"]);
  });

  it("still acts on a hook posted by the bridge's own page (exact scheme, host and port)", async () => {
    const res = await simplePost("/hooks/stop", STATE_CHANGING[0]?.body, server.baseUrl);

    expect(res.status).toBe(200);
    expect(events.map((e) => ("kind" in e ? e.kind : "say"))).toEqual(["stop"]);
  });

  const otherPort = (): string => String(Number(new URL(server.baseUrl).port) + 1);
  const FOREIGN_LOCAL_PAGES: readonly [string, () => string][] = [
    ["a dev server on localhost:3000", () => "http://localhost:3000"],
    ["a page on 127.0.0.1 at another port", () => `http://127.0.0.1:${otherPort()}`],
    ["a localhost page at the bridge's own port number", () => `http://localhost:${new URL(server.baseUrl).port}`],
    ["an IPv6 loopback page at the bridge's own port number", () => `http://[::1]:${new URL(server.baseUrl).port}`],
    ["an https page at the bridge's own port number", () => `https://127.0.0.1:${new URL(server.baseUrl).port}`],
  ];
  for (const [label, origin] of FOREIGN_LOCAL_PAGES) {
    it(`refuses a state-changing POST from ${label}`, async () => {
      const res = await simplePost("/api/tools/say", { text: "hello" }, origin());

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "cross-origin requests are not allowed" });
      expect(events).toEqual([]);
    });
  }
});

describe("isBridgeOrigin", () => {
  it("accepts an absent header and the bridge's own origin only", () => {
    expect(isBridgeOrigin(undefined, 7331)).toBe(true);
    expect(isBridgeOrigin("http://127.0.0.1:7331", 7331)).toBe(true);
    expect(isBridgeOrigin("http://127.0.0.1:7332", 7331)).toBe(false);
    expect(isBridgeOrigin("http://127.0.0.1", 7331)).toBe(false);
    expect(isBridgeOrigin("https://127.0.0.1:7331", 7331)).toBe(false);
    expect(isBridgeOrigin("http://localhost:7331", 7331)).toBe(false);
    expect(isBridgeOrigin("http://[::1]:7331", 7331)).toBe(false);
    expect(isBridgeOrigin("http://127.0.0.1:7331/path", 7331)).toBe(false);
    expect(isBridgeOrigin("https://evil.example", 7331)).toBe(false);
    expect(isBridgeOrigin("http://localhost:7331@evil.example", 7331)).toBe(false);
    expect(isBridgeOrigin("null", 7331)).toBe(false);
    expect(isBridgeOrigin("not a url", 7331)).toBe(false);
  });

  it("omits the default port from the expected origin", () => {
    expect(isBridgeOrigin("http://127.0.0.1", 80)).toBe(true);
    expect(isBridgeOrigin("http://127.0.0.1:80", 80)).toBe(false);
  });
});
