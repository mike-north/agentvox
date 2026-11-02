/**
 * Page-side relay transport: code resolution, header/query placement, and the protocol
 * constants pinned to the relay package so the two halves cannot drift.
 */
import {
  EVENTS_PATH as RELAY_EVENTS_PATH,
  RELAY_INFO_PATH as RELAY_INFO,
  SESSION_CODE_HEADER as RELAY_HEADER,
  normalizeSessionCode as relayNormalize,
} from "@voice-claude/relay";
import { describe, expect, it } from "vitest";
import {
  EVENTS_PATH,
  RELAY_INFO_PATH,
  SESSION_CODE_HEADER,
  localTransport,
  normalizeSessionCode,
  relayTransport,
  rememberedSessionCode,
  servedByRelay,
} from "../../src/web/relay-transport.js";

class FakeStorage implements Pick<Storage, "getItem"> {
  constructor(private readonly items: Record<string, string>) {}
  getItem(key: string): string | null {
    return this.items[key] ?? null;
  }
}

describe("relay transport constants", () => {
  it("match the relay package's protocol", () => {
    expect(SESSION_CODE_HEADER).toBe(RELAY_HEADER);
    expect(RELAY_INFO_PATH).toBe(RELAY_INFO);
    expect(EVENTS_PATH).toBe(RELAY_EVENTS_PATH);
  });

  it("normalizes codes exactly like the relay", () => {
    for (const input of ["abcd-efgh", " ABCD EFGH ", "ABCDEFG0", "short", "ABCDEFGHJ", "abcdefgh"]) {
      expect(normalizeSessionCode(input)).toBe(relayNormalize(input));
    }
  });
});

describe("rememberedSessionCode", () => {
  it("prefers a valid code in the URL over storage", () => {
    expect(rememberedSessionCode("?code=abcd-efgh", new FakeStorage({ "voice-claude.session-code": "JKLMNPQR" }))).toBe(
      "ABCDEFGH",
    );
  });

  it("falls back to storage when the URL code is missing or malformed", () => {
    const storage = new FakeStorage({ "voice-claude.session-code": "JKLMNPQR" });
    expect(rememberedSessionCode("", storage)).toBe("JKLMNPQR");
    expect(rememberedSessionCode("?code=bad", storage)).toBe("JKLMNPQR");
  });

  it("returns null with nothing usable anywhere", () => {
    expect(rememberedSessionCode("?code=bad", new FakeStorage({}))).toBeNull();
    expect(rememberedSessionCode("", null)).toBeNull();
  });
});

describe("transports", () => {
  it("local transport talks same-origin without a code", () => {
    const t = localTransport("tab-1");
    expect(t.mode).toBe("local");
    expect(t.code).toBeNull();
    expect(t.clientId).toBe("tab-1");
    expect(t.eventsUrl).toBe("/api/events?client=tab-1");
  });

  it("relay transport puts the code in the events query and the request header", async () => {
    const seen: { url: string; header: string | null }[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (url: string | URL | Request, init?: RequestInit) => {
      const target = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      seen.push({ url: target, header: new Headers(init?.headers).get(SESSION_CODE_HEADER) });
      return Promise.resolve(new Response("{}", { status: 200 }));
    };
    try {
      const t = relayTransport("ABCDEFGH", "tab-1");
      expect(t.eventsUrl).toBe("/api/events?code=ABCDEFGH&client=tab-1");
      await t.fetch("/api/session", { method: "POST", headers: { "content-type": "application/json" } });
      expect(seen).toEqual([{ url: "/api/session", header: "ABCDEFGH" }]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("servedByRelay", () => {
  const respond =
    (status: number, body: string): typeof fetch =>
    () =>
      Promise.resolve(new Response(body, { status }));

  it("is true only when the probe answers relay: true", async () => {
    expect(await servedByRelay(respond(200, '{"relay":true}'))).toBe(true);
    expect(await servedByRelay(respond(200, '{"relay":false}'))).toBe(false);
    expect(await servedByRelay(respond(404, "not found"))).toBe(false);
    expect(await servedByRelay(respond(200, "<html>"))).toBe(false);
  });

  it("treats network failure as local", async () => {
    expect(await servedByRelay(() => Promise.reject(new Error("offline")))).toBe(false);
  });
});
