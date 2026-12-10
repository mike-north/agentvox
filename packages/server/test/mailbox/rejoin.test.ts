/**
 * Continuation proof, deadline and route lifetime at the mailbox boundary.
 * @see ../../../../docs/superpowers/specs/2026-12-09-phone-rejoin-design.md
 */
import { describe, expect, it } from "vitest";
import { LONG_REJOIN_WARNING, RejoinClaim, callRouteLifetime, phoneRejoinMinutes } from "../../src/mailbox/rejoin-policy.js";
import { newKey, toBase64Url } from "../../src/mailbox/crypto.js";
import { openRejoinAnswer, sealRejoinAnswer, openRejoinOffer, sealRejoinOffer } from "../../src/mailbox/rejoin-wire.js";

describe("phone rejoin", () => {
  it("uses a 256-bit proof, compares the bytes, and retires the old proof on rotation", () => {
    const claim = new RejoinClaim();
    const first = claim.proof;
    expect(Buffer.from(first, "base64url")).toHaveLength(32);
    expect(claim.matches(first)).toBe(true);
    expect(claim.matches("short")).toBe(false);
    expect(claim.matches(toBase64Url(newKey()))).toBe(false);
    claim.rotate(newKey());
    expect(claim.proof).not.toBe(first);
    expect(claim.matches(first)).toBe(false);
  });

  it("binds the offer to the call and the accepted answer to the attempt's reply key", async () => {
    const callKey = newKey();
    const replyKey = newKey();
    const offer = {
      attempt: 2, sdp: "test offer", claim: new RejoinClaim().proof,
      replyKey: toBase64Url(replyKey), reason: "reload" as const, transitions: [],
    };
    const sealed = await sealRejoinOffer(callKey, "test-id", offer);
    await expect(openRejoinOffer(newKey(), "test-id", sealed)).rejects.toThrow();
    await expect(openRejoinOffer(callKey, "test-id", sealed)).resolves.toEqual(offer);
    const accepted = await sealRejoinAnswer(replyKey, "test-id", 2, { sdp: "test answer", claim: offer.claim });
    await expect(openRejoinAnswer(replyKey, "test-id", 3, accepted)).rejects.toThrow();
    await expect(openRejoinAnswer(newKey(), "test-id", 2, accepted)).rejects.toThrow();
    await expect(openRejoinAnswer(replyKey, "test-id", 2, accepted)).resolves.toEqual({ sdp: "test answer", claim: offer.claim });
  });

  it("retains the standard lifetime, allows longer windows with headroom, and respects both signing limits", () => {
    expect(callRouteLifetime(60, null)).toBe(12 * 60 * 60_000);
    expect(callRouteLifetime(1440, null)).toBeGreaterThan(24 * 60 * 60_000);
    expect(callRouteLifetime(20_000, null)).toBe(7 * 24 * 60 * 60_000);
    expect(callRouteLifetime(60, 10 * 60_000)).toBe(10 * 60_000);
    expect(callRouteLifetime(60, -100)).toBe(0);
  });

  it("defaults to an hour and lets zero disable rejoin", () => {
    expect(phoneRejoinMinutes(undefined)).toBe(60);
    expect(phoneRejoinMinutes("0")).toBe(0);
    expect(() => phoneRejoinMinutes("-1")).toThrow("VOX_PHONE_REJOIN_MINUTES");
    expect(() => phoneRejoinMinutes("Infinity")).toThrow("VOX_PHONE_REJOIN_MINUTES");
    expect(() => phoneRejoinMinutes("")).toThrow("VOX_PHONE_REJOIN_MINUTES");
  });

  it("reserves two minutes for setup and delivery at the seven-day signing limit", () => {
    const maxMinutes = phoneRejoinMinutes("10078");
    expect(callRouteLifetime(maxMinutes, null)).toBe((maxMinutes + 2) * 60_000);
    expect(() => phoneRejoinMinutes("10079")).toThrow(/VOX_PHONE_REJOIN_MINUTES.*10078/);
  });

  it("warns about physical possession during a long rejoin window", () => {
    expect(LONG_REJOIN_WARNING).toBe("If you lose physical possession of your phone for that long, whoever holds it may be able to rejoin and talk to your agents.");
  });
});
