/**
 * Page-side transport selection: a page opened from a remote link (fragment `#m=…`) talks only to
 * the mailbox, every other load talks same-origin to the local bridge. The route constants the
 * web side mirrors (it cannot import the Node-typed `http/api.ts`) are pinned to the bridge's.
 * The local page's offer names the call's user from its `?user=` (see `core/user-name.ts`).
 *
 * @see ../../../../docs/superpowers/specs/2026-11-01-mailbox-remote-design.md
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as api from "../../src/http/api.js";
import { encodeLink } from "../../src/mailbox/link.js";
import {
  CONVERSATION_END_PATH,
  MAILBOX_LINK_PATH,
  PAGE_FOCUS_PATH,
  VOICE_END_PATH,
  VOICE_MUTE_PATH,
  localTransport,
  resolveTransport,
} from "../../src/web/transport.js";

const VALID_HASH = `#${
  encodeLink("https://bucket.example/calls/abc/index.html", {
    v: 2,
    id: "mailbox-1",
    key: new Uint8Array(32).fill(7),
  }).split("#")[1] ?? ""
}`;

/** A page without any sealed `<meta>` tags: every page the local bridge serves. */
const NO_SEALS = { routes: null, caller: null } as const;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("mirrored route constants", () => {
  it("match the bridge's routes", () => {
    expect(VOICE_END_PATH).toBe(api.VOICE_END_PATH);
    expect(VOICE_MUTE_PATH).toBe(api.VOICE_MUTE_PATH);
    expect(PAGE_FOCUS_PATH).toBe(api.PAGE_FOCUS_PATH);
    expect(CONVERSATION_END_PATH).toBe(api.CONVERSATION_END_PATH);
    expect(MAILBOX_LINK_PATH).toBe(api.MAILBOX_LINK_PATH);
  });
});

describe("localTransport", () => {
  it("talks same-origin and names this page on the event stream", () => {
    const t = localTransport("tab-1");
    expect(t.mode).toBe("local");
    expect(t.clientId).toBe("tab-1");
    expect(t.eventsUrl).toBe("/api/events?client=tab-1");
    expect(t.watchBridge).toBeNull();
    expect(t.fetch).not.toBeNull();
  });

  it("exchanges the SDP by posting it with the client id to /api/session", async () => {
    const seen: { url: string; method: string | undefined; body: unknown }[] = [];
    const signals: (AbortSignal | null | undefined)[] = [];
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      signals.push(init?.signal);
      seen.push({ url, method: init?.method, body: typeof init?.body === "string" ? JSON.parse(init.body) : null });
      return Promise.resolve(Response.json({ sdp: "answer-sdp", sessionId: "sess-1" }));
    });
    const signal = new AbortController().signal;
    const answer = await localTransport("tab-1").exchange("offer-sdp", "tab-1", signal);
    expect(answer).toEqual({ sdp: "answer-sdp" });
    // Hanging up while connecting aborts the request rather than leaving it to settle later.
    expect(signals).toEqual([signal]);
    expect(seen).toEqual([{ url: "/api/session", method: "POST", body: { sdp: "offer-sdp", clientId: "tab-1" } }]);
  });

  it("names the call's user in the session request when the page has one", async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal("fetch", (_url: string, init?: RequestInit) => {
      bodies.push(typeof init?.body === "string" ? JSON.parse(init.body) : null);
      return Promise.resolve(Response.json({ sdp: "answer-sdp", sessionId: "sess-1" }));
    });
    const t = localTransport("tab-1", "Ada");
    expect(t.userName).toBe("Ada");
    await t.exchange("offer-sdp", "tab-1", new AbortController().signal);
    expect(bodies).toEqual([{ sdp: "offer-sdp", clientId: "tab-1", user: "Ada" }]);
  });

  it("reports this page's mute by posting it to the bridge's mute route", async () => {
    const seen: { url: string; method: string | undefined; body: unknown }[] = [];
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      seen.push({ url, method: init?.method, body: typeof init?.body === "string" ? JSON.parse(init.body) : null });
      return Promise.resolve(Response.json({ ok: true }));
    });
    localTransport("tab-1").reportMute?.(true);
    await vi.waitFor(() => {
      expect(seen).toEqual([{ url: "/api/voice/mute", method: "POST", body: { muted: true } }]);
    });
  });

  it("swallows a failed mute report: the bridge's status corrects the page later", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
    expect(() => localTransport("tab-1").reportMute?.(false)).not.toThrow();
    await new Promise((resolve) => setImmediate(resolve));
  });

  it("surfaces the bridge's error message when the session request fails", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(Response.json({ error: "Voice is busy" }, { status: 409 })));
    await expect(localTransport("tab-1").exchange("offer-sdp", "tab-1", new AbortController().signal)).rejects.toThrow("Voice is busy");
  });
});

describe("resolveTransport", () => {
  it("is local without a remote-link fragment", () => {
    expect(resolveTransport("", NO_SEALS, null).mode).toBe("local");
    expect(resolveTransport("#other", NO_SEALS, null).mode).toBe("local");
  });

  it("gives the local page the user its URL names", () => {
    expect(resolveTransport("", NO_SEALS, "Ada").userName).toBe("Ada");
    expect(resolveTransport("", NO_SEALS, null).userName).toBeNull();
  });

  it("ignores the URL's user on a remote link's page, whose name travels sealed in its offer", () => {
    expect(resolveTransport(VALID_HASH, { routes: "sealed-routes", caller: null }, "Ada").userName).toBeNull();
  });

  it("is mailbox for a valid remote-link fragment, with no bridge to fetch from", () => {
    const t = resolveTransport(VALID_HASH, { routes: "sealed-routes", caller: null }, null);
    expect(t.mode).toBe("mailbox");
    expect(t.fetch).toBeNull();
    expect(t.eventsUrl).toBeNull();
    expect(t.clientId.length).toBeGreaterThan(0);
  });

  it("falls back to local for a malformed remote-link fragment", () => {
    expect(resolveTransport("#m=not-a-link", { routes: "sealed-routes", caller: null }, null).mode).toBe("local");
  });
});
