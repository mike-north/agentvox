/**
 * Tests for the `/api/*` routes, exercised over real HTTP against a {@link Router} with fake deps.
 *
 * The page's own routes (`/api/session`, `/api/conversation/end`, `/api/mailbox/link`) and the
 * terminal's old state and control routes (`/api/state`, `/api/voice/mute`, `/api/voice/end`,
 * `/api/page/focus`, `/api/bind`) are retired: surfaces use the surface contract (the socket, the
 * snapshot and `/api/surface/commands`), so they answer 404 here.
 */
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SAY_EMPTY_MESSAGE, sayTooLongMessage, type SayOutcome } from "@agtvox/contracts";
import { registerApiRoutes } from "../../src/http/api.js";
import { Router } from "../../src/http/router.js";
import { listen, postJson, type RunningServer } from "./helpers.js";
import type { ClaudeEvent } from "../../src/claude/events.js";

interface Harness {
  readonly server: RunningServer;
  readonly events: ClaudeEvent[];
  readonly overrides: {
    /** What the server reports it did with a `say` call; `sent` when unset. */
    sayOutcome?: SayOutcome;
  };
}

let h: Harness;

beforeEach(async () => {
  const events: ClaudeEvent[] = [];
  const overrides: Harness["overrides"] = {};
  const router = new Router();
  registerApiRoutes(router, {
    say: (e) => {
      events.push(e);
      return overrides.sayOutcome ?? "sent";
    },
  });
  h = {
    server: await listen(router),
    events,
    overrides,
  };
});

afterEach(async () => {
  await h.server.close();
});

const url = (path: string): string => `${h.server.baseUrl}${path}`;

describe("GET /api/health", () => {
  it("reports ok and the version from package.json (never a hardcoded literal)", async () => {
    const res = await fetch(url("/api/health"));
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, version: pkg.version });
  });
});

/**
 * The terminal's old state and control routes are gone: the band and the launcher use the surface
 * contract, so a stale caller gets a plain 404 rather than a route that half-works.
 */
describe("retired terminal state and control routes", () => {
  const RETIRED: readonly (readonly [string, string])[] = [
    ["GET", "/api/state"],
    ["POST", "/api/voice/mute"],
    ["POST", "/api/voice/end"],
    ["POST", "/api/page/focus"],
    ["POST", "/api/bind"],
  ];

  it.each(RETIRED)("no longer serves %s %s", async (method, path) => {
    const res = await fetch(url(path), {
      method,
      ...(method === "POST" ? { headers: { "content-type": "application/json" }, body: "{}" } : {}),
    });
    expect(res.status).toBe(404);
  });
});

describe("retired page routes (the page uses the bridge's WebSocket)", () => {
  for (const path of ["/api/session", "/api/conversation/end", "/api/mailbox/link"]) {
    it(`no longer serves POST ${path}`, async () => {
      const res = await fetch(url(path), { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect(res.status).toBe(404);
    });
  }
});

describe("removed relay surface", () => {
  it("no longer serves the relay probe", async () => {
    const res = await fetch(url("/api/relay"));
    expect(res.status).toBe(404);
  });
});

describe("POST /api/tools/say", () => {
  it("emits a say event carrying the session id", async () => {
    const res = await postJson(url("/api/tools/say"), { text: "All done.", sessionId: "s-1" });

    expect(res).toEqual({ status: 200, body: { ok: true, outcome: "sent" } });
    expect(h.events).toEqual([{ kind: "say", sessionId: "s-1", text: "All done." }]);
  });

  it("B2: answers a call the server did not speak with that outcome, as a success", async () => {
    h.overrides.sayOutcome = "not-bound-session";

    const res = await postJson(url("/api/tools/say"), { text: "All done.", sessionId: "s-other" });

    expect(res).toEqual({ status: 200, body: { ok: true, outcome: "not-bound-session" } });
  });

  it("uses a null session id when none is given", async () => {
    await postJson(url("/api/tools/say"), { text: "Hi." });

    expect(h.events).toEqual([{ kind: "say", sessionId: null, text: "Hi." }]);
  });

  it("accepts exactly 400 characters and rejects 401", async () => {
    const ok = await postJson(url("/api/tools/say"), { text: "a".repeat(400) });
    const tooLong = await postJson(url("/api/tools/say"), { text: "a".repeat(401) });

    expect(ok.status).toBe(200);
    expect(tooLong.status).toBe(400);
    expect(h.events).toHaveLength(1);
  });

  // Bug: the refusal was raw zod text, worded unlike `vox say`'s; every surface now shares one.
  it("refuses over-long text with the shared wording, counting the trimmed text", async () => {
    const res = await postJson(url("/api/tools/say"), { text: `  ${"a".repeat(401)}  ` });

    expect(res).toEqual({ status: 400, body: { error: `text: ${sayTooLongMessage(401)}` } });
  });

  it("refuses whitespace-only text with the shared wording", async () => {
    const res = await postJson(url("/api/tools/say"), { text: "   " });

    expect(res).toEqual({ status: 400, body: { error: `text: ${SAY_EMPTY_MESSAGE}` } });
  });

  it.each([{}, { text: "" }, { text: "   " }, { text: 3 }])("rejects missing or empty text: %j", async (body) => {
    const res = await postJson(url("/api/tools/say"), body);

    expect(res.status).toBe(400);
    expect(h.events).toEqual([]);
  });
});

describe("tool endpoints with form-encoded bodies (the vox shell command)", () => {
  /** POSTs a form body as `curl --data-urlencode` does and returns status plus parsed body. */
  async function postForm(path: string, fields: Record<string, string>, headers: Record<string, string> = {}) {
    const res = await fetch(url(path), {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
      body: new URLSearchParams(fields).toString(),
    });
    const body: unknown = await res.json();
    return { status: res.status, body };
  }

  it("emits a say event from form fields, decoding reserved characters", async () => {
    const text = 'Done: 2 + 2 = 4 & "quoted" 100% ✓';
    const res = await postForm("/api/tools/say", { text, sessionId: "s-1" });

    expect(res).toEqual({ status: 200, body: { ok: true, outcome: "sent" } });
    expect(h.events).toEqual([{ kind: "say", sessionId: "s-1", text }]);
  });

  it("validates form fields with the same rules as JSON", async () => {
    const res = await postForm("/api/tools/say", { text: "a".repeat(401) });

    expect(res.status).toBe(400);
    expect(h.events).toEqual([]);
  });

  it("rejects a form post from a non-local browser origin, which needs no CORS preflight", async () => {
    const res = await postForm("/api/tools/say", { text: "hi" }, { origin: "https://evil.example" });

    expect(res.status).toBe(403);
    expect(h.events).toEqual([]);
  });
});

describe("POST /api/tools/present (retired with the whiteboard)", () => {
  it("is not served, so a stale caller learns the tool is gone instead of drawing nothing", async () => {
    const res = await fetch(url("/api/tools/present"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "T", summary: "S", markdown: "# Hi" }),
    });

    expect(res.status).toBe(404);
    expect(h.events).toEqual([]);
  });
});
