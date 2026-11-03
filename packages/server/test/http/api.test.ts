/**
 * Tests for the `/api/*` routes, exercised over real HTTP against a {@link Router} with fake deps.
 *
 * The page's own routes (`/api/session`, `/api/conversation/end`, `/api/mailbox/link`) are
 * retired: the page sends those commands over the surface socket, so they answer 404 here.
 */
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SAY_EMPTY_MESSAGE, sayTooLongMessage, type SayOutcome, type ServerStatus } from "@agtvox/contracts";
import { registerApiRoutes, type ApiDeps, type BindRequest } from "../../src/http/api.js";
import { Router } from "../../src/http/router.js";
import { listen, postJson, type RunningServer } from "./helpers.js";
import type { ClaudeEvent } from "../../src/claude/events.js";

const STATUS: ServerStatus = {
  boundSession: { label: "demo", cwd: "/work/demo", sessionId: "s-1" },
  sessionReachable: true,
  voiceConnected: true,
  voiceMuted: false,
  activeDelegationId: "d_1",
  pendingPermission: null,
  hooksSeen: true,
  mailbox: null,
};

interface Harness {
  readonly server: RunningServer;
  readonly events: ClaudeEvent[];
  readonly binds: BindRequest[];
  readonly voiceEnds: (string | null)[];
  readonly mutes: boolean[];
  readonly focuses: number[];
  readonly overrides: {
    bind?: ApiDeps["bind"];
    /** What the server reports it did with a `say` call; `sent` when unset. */
    sayOutcome?: SayOutcome;
  };
}

let h: Harness;

beforeEach(async () => {
  const events: ClaudeEvent[] = [];
  const binds: BindRequest[] = [];
  const voiceEnds: (string | null)[] = [];
  const mutes: boolean[] = [];
  const focuses: number[] = [];
  const overrides: Harness["overrides"] = {};
  const router = new Router();
  registerApiRoutes(router, {
    getStatus: () => STATUS,
    say: (e) => {
      events.push(e);
      return overrides.sayOutcome ?? "sent";
    },
    bind: (req) => {
      binds.push(req);
      return overrides.bind ? overrides.bind(req) : Promise.resolve(STATUS);
    },
    endVoice: (clientId) => {
      voiceEnds.push(clientId);
      return Promise.resolve(voiceEnds.length === 1);
    },
    setMuted: (muted) => {
      mutes.push(muted);
      return true;
    },
    focusPage: () => {
      focuses.push(1);
      return Promise.resolve(true);
    },
  });
  h = {
    server: await listen(router),
    events,
    binds,
    voiceEnds,
    mutes,
    focuses,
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

describe("GET /api/state", () => {
  it("returns the current server status", async () => {
    const res = await fetch(url("/api/state"));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(STATUS);
  });
});

describe("POST /api/voice/end", () => {
  it("hangs up through the server and reports whether a call was live", async () => {
    const first = await postJson(url("/api/voice/end"), {});
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ ok: true, wasLive: true });
    const second = await postJson(url("/api/voice/end"), {});
    expect(second.body).toEqual({ ok: true, wasLive: false });
    expect(h.voiceEnds).toEqual([null, null]);
  });

  it("passes a page's client id through and tolerates an empty body from the terminal", async () => {
    const page = await postJson(url("/api/voice/end"), { clientId: "tab-1" });
    expect(page.status).toBe(200);
    const bare = await fetch(url("/api/voice/end"), { method: "POST" });
    expect(bare.status).toBe(200);
    expect(h.voiceEnds).toEqual(["tab-1", null]);
  });

  it("rejects an empty client id", async () => {
    const res = await postJson(url("/api/voice/end"), { clientId: "" });
    expect(res.status).toBe(400);
    expect(h.voiceEnds).toEqual([]);
  });

  it("refuses cross-site origins", async () => {
    const evil = await postJson(url("/api/voice/end"), {}, { origin: "https://evil.example" });
    expect(evil.status).toBe(403);
  });
});

describe("POST /api/voice/mute", () => {
  it("relays a boolean mute request and rejects a malformed body", async () => {
    const res = await postJson(url("/api/voice/mute"), { muted: true });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, wasLive: true });
    expect(h.mutes).toEqual([true]);
    const bad = await postJson(url("/api/voice/mute"), { muted: "yes" });
    expect(bad.status).toBe(400);
    expect(h.mutes).toEqual([true]);
  });
});

describe("POST /api/page/focus", () => {
  it("asks the host to raise the page's tab and reports the outcome", async () => {
    const res = await fetch(url("/api/page/focus"), { method: "POST" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, focused: true });
    expect(h.focuses).toHaveLength(1);
  });

  it("refuses cross-site origins", async () => {
    const evil = await postJson(url("/api/page/focus"), {}, { origin: "https://evil.example" });
    expect(evil.status).toBe(403);
    expect(h.focuses).toHaveLength(0);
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

describe("POST /api/bind", () => {
  it("binds with normalized values and returns the new status", async () => {
    const res = await postJson(url("/api/bind"), {
      socketPath: "/tmp/cc-socks/1.sock",
      token: "",
      sessionId: "s-9",
      cwd: "/work/demo",
    });

    expect(res).toEqual({ status: 200, body: STATUS });
    expect(h.binds).toEqual([{ socketPath: "/tmp/cc-socks/1.sock", token: null, sessionId: "s-9", cwd: "/work/demo" }]);
  });

  it("defaults omitted optional fields to null", async () => {
    await postJson(url("/api/bind"), { socketPath: "/tmp/cc-socks/1.sock" });

    expect(h.binds).toEqual([{ socketPath: "/tmp/cc-socks/1.sock", token: null, sessionId: null, cwd: null }]);
  });

  it("rejects a missing socketPath", async () => {
    const res = await postJson(url("/api/bind"), { token: "t" });

    expect(res.status).toBe(400);
    expect(h.binds).toEqual([]);
  });

  it("answers 422 when binding fails", async () => {
    h.overrides.bind = () => Promise.reject(new Error("socket not found"));

    const res = await postJson(url("/api/bind"), { socketPath: "/nope" });

    expect(res.status).toBe(422);
    expect(res.body).toEqual({ error: "could not bind to the session: socket not found" });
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
