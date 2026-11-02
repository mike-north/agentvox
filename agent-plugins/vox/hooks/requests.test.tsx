/**
 * The spoken-request claim loop: while the bridge is bound to this session, the module asks for
 * the next spoken request every second, submits it as the user's own turn, and tells the bridge
 * whether it entered. It does not ask while the bridge is bound elsewhere or down. Each request
 * is submitted once, and a claim waiting on a running turn does not stop the polling.
 *
 * Routes and bodies: packages/server src/http/requests-api.ts. Design:
 * docs/superpowers/specs/2026-11-02-idle-session-delivery.md.
 */
import type { On } from "claude-code";
import { expect, mock, test } from "claude-code/testing";

const SESSION_ID = "sess-here";
const BRIDGE = "http://127.0.0.1:7331";

const ENVELOPE = [
  "[agentvox · request d_7] Spoken request from Ada:",
  '"Run the tests."',
  "Reply for voice with the `say` tool, or the `vox say` shell command if the tool is missing (≤2 sentences); anything long or visual goes in the terminal.",
].join("\n");

/** The bridge's `/api/state` answer, bound to `boundTo` with a call up. */
function bridgeState(boundTo: string): string {
  return JSON.stringify({
    boundSession: { label: "agentvox", cwd: "/repo", sessionId: boundTo },
    voiceConnected: true,
    voiceMuted: false,
    activeDelegationId: null,
    pendingPermission: null,
    hooksSeen: true,
    mailbox: null,
  });
}

interface Posted {
  url: string;
  body: unknown;
}

interface Bridge {
  /** Every POST the module made to the bridge, in order. */
  readonly posted: Posted[];
  /** Requests the next claims are answered with, oldest first; empty answers `null`. */
  readonly queue: { id: string; text: string }[];
  /** Which session the bridge is bound to; null takes the bridge down. */
  boundTo: string | null;
}

/** Stands in for the bridge, the engine's state store and the session's id. */
function seed(on: On): Bridge {
  const bridge: Bridge = { posted: [], queue: [], boundTo: SESSION_ID };
  const kept = new Map<string, { value: unknown; version: number }>();
  on("state.get", (_, e) => ({ value: kept.get(e.key) ?? { value: null, version: 0 } }));
  on("state.set", (_, e) => {
    const version = (kept.get(e.key)?.version ?? 0) + 1;
    kept.set(e.key, { value: e.value, version });
    return { value: { isSet: true as const, version } };
  });
  on("session.start", () => ({ cwd: "/repo" }));
  on("session.id", () => ({ value: SESSION_ID }));
  on("http.fetch", (_, e) => {
    if (bridge.boundTo === null) throw new Error("connect ECONNREFUSED 127.0.0.1:7331");
    if (e.url === `${BRIDGE}/api/state`) {
      return { value: { status: 200, ok: true, headers: {}, text: bridgeState(bridge.boundTo) } };
    }
    const body: unknown = e.init?.body === undefined ? null : JSON.parse(String(e.init.body));
    bridge.posted.push({ url: e.url, body });
    if (e.url === `${BRIDGE}/api/requests/claim`) {
      const request = bridge.queue.shift() ?? null;
      return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ request }) } };
    }
    return { value: { status: 200, ok: true, headers: {}, text: '{"ok":true}' } };
  });
  return bridge;
}

function urls(bridge: Bridge): string[] {
  return bridge.posted.map((p) => p.url.replace(BRIDGE, ""));
}

test("a claimed request is submitted as the user's turn and reported delivered", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const bridge = seed(on);
  const submitted: unknown[] = [];
  on("prompt.submit", (_, e) => {
    submitted.push({ text: e.text, origin: e.origin });
    return { text: e.text };
  });
  bridge.queue.push({ id: "d_7", text: ENVELOPE });

  await $.session.start({ cwd: "/repo", surface: "desktop", isInteractive: true });
  await clock.advance(1000);

  // Submitted bare, as the person's own words: the plugin origin with asUser set.
  expect(submitted).toEqual([{ text: ENVELOPE, origin: { kind: "plugin", name: "vox", asUser: true } }]);
  expect(bridge.posted).toContainEqual({
    url: `${BRIDGE}/api/requests/delivered`,
    body: { sessionId: SESSION_ID, requestId: "d_7" },
  });
  expect(urls(bridge).filter((u) => u === "/api/requests/dropped")).toEqual([]);
});

test("a request the engine refuses is reported dropped with the engine's reason", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const bridge = seed(on);
  on("prompt.submit", () => ({ drop: "a Stop hook blocked the prompt" }));
  bridge.queue.push({ id: "d_8", text: ENVELOPE });

  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.advance(1000);

  expect(bridge.posted).toContainEqual({
    url: `${BRIDGE}/api/requests/dropped`,
    body: { sessionId: SESSION_ID, requestId: "d_8", reason: "a Stop hook blocked the prompt" },
  });
  expect(urls(bridge).filter((u) => u === "/api/requests/delivered")).toEqual([]);
});

test("a dropped request's reason is cut to the bridge's limit", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const bridge = seed(on);
  on("prompt.submit", () => ({ drop: "x".repeat(800) }));
  bridge.queue.push({ id: "d_9", text: ENVELOPE });

  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.advance(1000);

  const dropped = bridge.posted.find((p) => p.url.endsWith("/api/requests/dropped"));
  expect((dropped?.body as { reason: string } | undefined)?.reason.length).toBe(500);
});

test("no claims are made while the bridge is bound to another session", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const bridge = seed(on);
  bridge.boundTo = "sess-elsewhere";
  const submitted: unknown[] = [];
  on("prompt.submit", (_, e) => {
    submitted.push(e.text);
    return { text: e.text };
  });

  await $.session.start({ cwd: "/repo", surface: "desktop", isInteractive: true });
  await clock.advance(5000);

  expect(urls(bridge)).toEqual([]);
  expect(submitted).toEqual([]);
});

test("a request waiting on a running turn does not stop the claims, and each is submitted once", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const bridge = seed(on);
  const submitted: string[] = [];
  // The engine holds a mid-turn prompt until the turn ends: this one never resolves in the test.
  on("prompt.submit", (_, e) => {
    submitted.push(e.text);
    return new Promise(() => undefined);
  });
  bridge.queue.push({ id: "d_10", text: ENVELOPE });

  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.advance(1000);
  await clock.advance(1000);
  await clock.advance(1000);

  expect(submitted).toEqual([ENVELOPE]);
  expect(urls(bridge).filter((u) => u === "/api/requests/claim").length).toBeGreaterThanOrEqual(3);
  expect(urls(bridge).filter((u) => u !== "/api/requests/claim")).toEqual([]);
});

test("a bridge that went down is not asked for requests", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const bridge = seed(on);
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  bridge.boundTo = null;
  await clock.advance(3000); // the state poll sees the bridge gone
  const before = bridge.posted.length;

  await clock.advance(3000);

  expect(bridge.posted.length).toBe(before);
});
