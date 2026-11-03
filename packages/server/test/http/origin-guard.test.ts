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
import { registerApiRoutes } from "../../src/http/api.js";
import { registerRequestRoutes } from "../../src/http/requests-api.js";
import { Router, isLocalOrigin } from "../../src/http/router.js";
import { listen, type RunningServer } from "./helpers.js";
import type { ServerStatus } from "@agtvox/contracts";
import type { ClaudeEvent } from "../../src/claude/events.js";

const BOUND = "sess-bound-1";
const STATUS: ServerStatus = {
  boundSession: { label: "proj", cwd: null, sessionId: BOUND },
  sessionReachable: true,
  voiceConnected: true,
  voiceMuted: false,
  activeDelegationId: null,
  pendingPermission: null,
  hooksSeen: true,
  mailbox: null,
};

let server: RunningServer;
let events: ClaudeEvent[];
let binds: number;

beforeEach(async () => {
  events = [];
  binds = 0;
  const router = new Router();
  const onEvent = (event: ClaudeEvent): void => {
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
  registerApiRoutes(router, {
    getStatus: () => STATUS,
    say: (call) => {
      onEvent(call);
      return "sent";
    },
    bind: () => {
      binds += 1;
      return Promise.resolve(STATUS);
    },
    endVoice: () => Promise.resolve(false),
    setMuted: () => false,
    focusPage: () => Promise.resolve(false),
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
  { path: "/api/bind", body: { socketPath: "/tmp/cc-socks/1.sock" } },
];

describe("cross-site guard at the router entry point", () => {
  for (const { path, body } of STATE_CHANGING) {
    it(`refuses a simple POST to ${path} from another site before its handler runs`, async () => {
      const res = await simplePost(path, body, "https://evil.example");

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "cross-origin requests are not allowed" });
      expect(events).toEqual([]);
      expect(binds).toBe(0);
    });
  }

  it("refuses the opaque origin `null` (a sandboxed frame or a data: page)", async () => {
    const res = await simplePost("/hooks/stop", STATE_CHANGING[0]?.body, "null");

    expect(res.status).toBe(403);
    expect(events).toEqual([]);
  });

  it("refuses a cross-site GET as well, so the policy has no method-shaped hole", async () => {
    const res = await fetch(`${server.baseUrl}/api/state`, { headers: { origin: "https://evil.example" } });

    expect(res.status).toBe(403);
  });

  it("still acts on a hook posted without an Origin, as Claude Code posts it", async () => {
    const res = await simplePost("/hooks/stop", STATE_CHANGING[0]?.body, null);

    expect(res.status).toBe(200);
    expect(events.map((e) => e.kind)).toEqual(["stop"]);
  });

  for (const origin of ["http://localhost:7331", "http://127.0.0.1:7331", "http://[::1]:7331"]) {
    it(`still acts on a hook posted by a loopback page at ${origin}`, async () => {
      const res = await simplePost("/hooks/stop", STATE_CHANGING[0]?.body, origin);

      expect(res.status).toBe(200);
      expect(events.map((e) => e.kind)).toEqual(["stop"]);
    });
  }
});

describe("isLocalOrigin", () => {
  it("accepts an absent header and loopback pages, and refuses everything else", () => {
    expect(isLocalOrigin(undefined)).toBe(true);
    expect(isLocalOrigin("http://localhost:7331")).toBe(true);
    expect(isLocalOrigin("http://127.0.0.1")).toBe(true);
    expect(isLocalOrigin("http://[::1]:7331")).toBe(true);
    expect(isLocalOrigin("https://evil.example")).toBe(false);
    expect(isLocalOrigin("http://localhost.evil.example")).toBe(false);
    expect(isLocalOrigin("http://localhost:7331@evil.example")).toBe(false);
    expect(isLocalOrigin("null")).toBe(false);
    expect(isLocalOrigin("not a url")).toBe(false);
  });
});
