/**
 * The reply token's lifetime and check: one token per call, any number of uses, refused when
 * missing, malformed, wrong or retired.
 * @see ../../../../docs/superpowers/specs/2026-11-09-reply-token.md ("Semantics", "Envelope format")
 */
import { describe, expect, it } from "vitest";
import { REPLY_TOKEN_PATTERN } from "@agtvox/contracts";
import { mintReplyToken, ReplyTokens } from "../../src/bridge/reply-token.js";

describe("mintReplyToken", () => {
  it("spells vrt_ and 32 base64url characters (24 random bytes)", () => {
    for (let i = 0; i < 50; i++) expect(mintReplyToken()).toMatch(/^vrt_[A-Za-z0-9_-]{32}$/u);
  });

  it("matches the shared token pattern and differs every time", () => {
    const tokens = new Set(Array.from({ length: 200 }, () => mintReplyToken()));
    expect(tokens.size).toBe(200);
    for (const token of tokens) expect(REPLY_TOKEN_PATTERN.test(token)).toBe(true);
  });
});

describe("ReplyTokens", () => {
  it("has no token, and accepts none, before a call", () => {
    const tokens = new ReplyTokens();
    expect(tokens.current).toBeNull();
    expect(tokens.accepts(mintReplyToken())).toBe(false);
  });

  it("accepts the live call's token any number of times", () => {
    const tokens = new ReplyTokens();
    const token = tokens.begin();
    expect(tokens.current).toBe(token);
    for (let i = 0; i < 5; i++) expect(tokens.accepts(token)).toBe(true);
  });

  it("refuses a missing, malformed or wrong token while a call is live", () => {
    const tokens = new ReplyTokens();
    const token = tokens.begin();
    expect(tokens.accepts(undefined)).toBe(false);
    expect(tokens.accepts(null)).toBe(false);
    expect(tokens.accepts("")).toBe(false);
    expect(tokens.accepts(token.slice(0, -1))).toBe(false);
    expect(tokens.accepts(`${token}x`)).toBe(false);
    expect(tokens.accepts(` ${token}`)).toBe(false);
    expect(tokens.accepts(mintReplyToken())).toBe(false);
  });

  it("refuses the old token once retired, and a replaced call's token after a new call", () => {
    const tokens = new ReplyTokens();
    const first = tokens.begin();
    tokens.retire();
    expect(tokens.current).toBeNull();
    expect(tokens.accepts(first)).toBe(false);
    const second = tokens.begin();
    expect(second).not.toBe(first);
    expect(tokens.accepts(first)).toBe(false);
    expect(tokens.accepts(second)).toBe(true);
  });
});
