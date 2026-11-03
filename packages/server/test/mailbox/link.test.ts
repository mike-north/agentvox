/**
 * Tests for the mailbox link fragment (`#m=<version>.<id>.<base64url key>`), the sealed routes a
 * minted page copy carries, and the sealed offer/answer schemas.
 *
 * Expected strings are written by hand from the format: the fragment is the decimal version, the
 * mailbox id and the base64url key, joined by dots; the routes are the JSON `{offer, answer}`
 * sealed under the key with AAD `<id>/routes`, as base64url in a `<meta>` tag before `</head>`;
 * the caller is the JSON `{user}` sealed the same way with AAD `<id>/caller` in its own tag.
 *
 * @see https://datatracker.ietf.org/doc/html/rfc4648#section-5 (base64url)
 * @see https://url.spec.whatwg.org/#fragment-state (fragment handling)
 */
import { describe, expect, it } from "vitest";
import { fromBase64Url, open, seal, toBase64Url } from "../../src/mailbox/crypto.js";
import {
  ANSWER_SCHEMA,
  CALLER_META_NAME,
  FRAGMENT_PARAM,
  LINK_VERSION,
  OFFER_SCHEMA,
  ROUTES_META_NAME,
  answerAad,
  callerAad,
  claimantAnswerAad,
  decodeLink,
  embedCaller,
  embedRoutes,
  encodeLink,
  offerAad,
  openCaller,
  openClaimantAnswer,
  openRoutes,
  routesAad,
  sealCaller,
  sealClaimantAnswer,
  sealRoutes,
  type LinkTicket,
  type MailboxRoutes,
} from "../../src/mailbox/link.js";

/** Bytes 0..31; base64url "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8" (RFC 4648 §5, no padding). */
const KEY = Uint8Array.from({ length: 32 }, (_, i) => i);
const KEY_TEXT = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const TICKET: LinkTicket = { v: 3, id: "abcdefghijklmnopqrstuv", key: KEY };
const ROUTES: MailboxRoutes = {
  offerPutUrl: "https://bucket.s3.amazonaws.com/abc/offer?X-Amz-Signature=1",
  answerGetUrl: "https://bucket.s3.amazonaws.com/abc/answer?X-Amz-Signature=2",
  statusGetUrl: "https://bucket.s3.amazonaws.com/abc/status?X-Amz-Signature=3",
  controlPutUrl: "https://bucket.s3.amazonaws.com/abc/control?X-Amz-Signature=4",
};

async function sealedJson(payload: unknown, ticket: LinkTicket = TICKET): Promise<string> {
  return toBase64Url(await seal(ticket.key, routesAad(ticket.id), JSON.stringify(payload)));
}

describe("constants", () => {
  it("uses fragment parameter m, version 3 and the routes meta name", () => {
    expect(FRAGMENT_PARAM).toBe("m");
    expect(LINK_VERSION).toBe(3);
    expect(ROUTES_META_NAME).toBe("voice-mailbox-routes");
  });
});

describe("encodeLink/decodeLink", () => {
  it("writes version, id and key joined by dots", () => {
    expect(encodeLink("https://phone.example/call", TICKET)).toBe(
      `https://phone.example/call#m=3.abcdefghijklmnopqrstuv.${KEY_TEXT}`,
    );
  });

  it("round-trips a ticket through the fragment", () => {
    expect(decodeLink(`#m=3.abcdefghijklmnopqrstuv.${KEY_TEXT}`)).toEqual(TICKET);
  });

  it("keeps the fragment short enough for a small QR code", () => {
    const url = encodeLink("https://phone.example/call", { ...TICKET, id: "A".repeat(22) });
    expect(url.length - "https://phone.example/call".length).toBeLessThanOrEqual(72);
  });

  it("keeps an existing query intact and emits exactly one #", () => {
    const url = encodeLink("https://phone.example/call?theme=dark#old", TICKET);
    expect(url.startsWith("https://phone.example/call?theme=dark#m=")).toBe(true);
    expect(url.split("#")).toHaveLength(2);
  });

  it("returns null for an empty hash", () => {
    expect(decodeLink("")).toBeNull();
  });

  it("returns null for a hash without the m parameter", () => {
    expect(decodeLink("#other=abc")).toBeNull();
  });

  it("returns null for the wrong number of parts", () => {
    expect(decodeLink(`#m=3.${KEY_TEXT}`)).toBeNull();
    expect(decodeLink(`#m=3.a.b.${KEY_TEXT}`)).toBeNull();
  });

  it("returns null for a version-1 link or any other version", () => {
    expect(decodeLink(`#m=1.abcdefghijklmnopqrstuv.${KEY_TEXT}`)).toBeNull();
    expect(decodeLink(`#m=4.abcdefghijklmnopqrstuv.${KEY_TEXT}`)).toBeNull();
  });

  it("returns null for a version-2 link, whose page copy speaks the old offer and answer layout", () => {
    expect(decodeLink(`#m=2.abcdefghijklmnopqrstuv.${KEY_TEXT}`)).toBeNull();
  });

  it("returns null for an id or key outside base64url", () => {
    expect(decodeLink(`#m=3.abc/def.${KEY_TEXT}`)).toBeNull();
    expect(decodeLink("#m=3.abcdefghijklmnopqrstuv.%%%")).toBeNull();
    expect(decodeLink(`#m=3..${KEY_TEXT}`)).toBeNull();
  });

  it("returns null for a 16-byte key", () => {
    expect(decodeLink(`#m=3.abcdefghijklmnopqrstuv.${toBase64Url(KEY.slice(0, 16))}`)).toBeNull();
  });
});

describe("sealRoutes/openRoutes", () => {
  it("round-trips the routes and joins them with the ticket", async () => {
    const sealed = await sealRoutes(TICKET, ROUTES);
    expect(await openRoutes(TICKET, sealed)).toEqual({ ...TICKET, ...ROUTES });
  });

  it("seals the documented JSON under AAD <id>/routes", async () => {
    const sealed = await sealRoutes(TICKET, ROUTES);
    const json = await open(KEY, "abcdefghijklmnopqrstuv/routes", fromBase64Url(sealed));
    expect(JSON.parse(json)).toEqual({
      offer: ROUTES.offerPutUrl,
      answer: ROUTES.answerGetUrl,
      status: ROUTES.statusGetUrl,
      control: ROUTES.controlPutUrl,
    });
  });

  it("opens routes sealed without a status URL, as a page minted before status existed carries", async () => {
    const sealed = await sealedJson({ offer: ROUTES.offerPutUrl, answer: ROUTES.answerGetUrl });
    expect(await openRoutes(TICKET, sealed)).toEqual({ ...TICKET, ...ROUTES, statusGetUrl: null, controlPutUrl: null });
    const resealed = await sealRoutes(TICKET, { ...ROUTES, statusGetUrl: null, controlPutUrl: null });
    const json = await open(KEY, "abcdefghijklmnopqrstuv/routes", fromBase64Url(resealed));
    expect(JSON.parse(json)).toEqual({ offer: ROUTES.offerPutUrl, answer: ROUTES.answerGetUrl });
  });

  it("rejects a non-https control URL", async () => {
    await expect(
      openRoutes(
        TICKET,
        await sealedJson({ offer: ROUTES.offerPutUrl, answer: ROUTES.answerGetUrl, control: "http://bucket.example/c" }),
      ),
    ).rejects.toThrow();
  });

  it("rejects a non-https status URL", async () => {
    await expect(
      openRoutes(
        TICKET,
        await sealedJson({ offer: ROUTES.offerPutUrl, answer: ROUTES.answerGetUrl, status: "http://bucket.example/s" }),
      ),
    ).rejects.toThrow();
  });

  it("rejects routes sealed for another mailbox", async () => {
    const sealed = await sealRoutes({ ...TICKET, id: "zzzzzzzzzzzzzzzzzzzzzz" }, ROUTES);
    await expect(openRoutes(TICKET, sealed)).rejects.toThrow();
  });

  it("rejects routes sealed under another key", async () => {
    const sealed = await sealRoutes({ ...TICKET, key: new Uint8Array(32).fill(7) }, ROUTES);
    await expect(openRoutes(TICKET, sealed)).rejects.toThrow();
  });

  it("rejects a non-https offer or answer URL", async () => {
    await expect(
      openRoutes(TICKET, await sealedJson({ offer: "http://bucket.example/abc/offer", answer: ROUTES.answerGetUrl })),
    ).rejects.toThrow();
    await expect(
      openRoutes(TICKET, await sealedJson({ offer: ROUTES.offerPutUrl, answer: "javascript:alert(1)" })),
    ).rejects.toThrow();
  });

  it("rejects routes with a field missing", async () => {
    await expect(openRoutes(TICKET, await sealedJson({ offer: ROUTES.offerPutUrl }))).rejects.toThrow();
  });
});

describe("embedRoutes", () => {
  it("adds the meta tag just before </head>", () => {
    expect(embedRoutes("<html><head><title>t</title></head><body></body></html>", "abc_-1")).toBe(
      '<html><head><title>t</title><meta name="voice-mailbox-routes" content="abc_-1" />\n</head><body></body></html>',
    );
  });

  it("throws for a page without </head>", () => {
    expect(() => embedRoutes("<title>t</title>", "abc")).toThrow("no </head>");
  });
});

describe("sealed caller", () => {
  it("seals the JSON {user} under the caller AAD and opens back to the name", async () => {
    const sealed = await sealCaller(TICKET, "Ada");
    expect(JSON.parse(await open(KEY, `${TICKET.id}/caller`, fromBase64Url(sealed)))).toEqual({ user: "Ada" });
    expect(callerAad(TICKET.id)).toBe(`${TICKET.id}/caller`);
    expect(await openCaller(TICKET, sealed)).toBe("Ada");
  });

  it("refuses a caller sealed for another mailbox", async () => {
    const sealed = await sealCaller({ ...TICKET, id: "zzzzzzzzzzzzzzzzzzzzzz" }, "Ada");
    await expect(openCaller(TICKET, sealed)).rejects.toThrow();
  });

  it("refuses a sealed name that is not a usable user name", async () => {
    const sealed = toBase64Url(await seal(KEY, callerAad(TICKET.id), JSON.stringify({ user: "a\nb" })));
    await expect(openCaller(TICKET, sealed)).rejects.toThrow();
  });

  it("is embedded in its own meta tag before </head>", () => {
    expect(CALLER_META_NAME).toBe("voice-mailbox-caller");
    expect(embedCaller("<html><head></head></html>", "abc_-1")).toBe(
      '<html><head><meta name="voice-mailbox-caller" content="abc_-1" />\n</head></html>',
    );
  });
});

describe("aad helpers", () => {
  it("binds the role to the mailbox id", () => {
    expect(offerAad("abc")).toBe("abc/offer");
    expect(answerAad("abc")).toBe("abc/answer");
  });

  it("binds the claimant answer to the mailbox id and the attempt", () => {
    expect(claimantAnswerAad("abc", 1)).toBe("abc/claimant-answer/1");
    expect(claimantAnswerAad("abc", 12)).toBe("abc/claimant-answer/12");
  });
});

/** A 32-byte reply key as the phone sends it, base64url; bytes 32..63. */
const REPLY_KEY = Uint8Array.from({ length: 32 }, (_, i) => i + 32);
const REPLY_KEY_TEXT = toBase64Url(REPLY_KEY);

/** A v3 offer with every required field; tests spread over it. */
const OFFER = { attempt: 1, sdp: "v=0", clientId: "c1", replyKey: REPLY_KEY_TEXT } as const;

describe("OFFER_SCHEMA", () => {
  it("accepts an attempt, sdp, clientId and a 32-byte reply key", () => {
    expect(OFFER_SCHEMA.parse(OFFER)).toEqual(OFFER);
  });

  it("accepts a 32-byte claim, the reconnect credential a later attempt carries", () => {
    expect(OFFER_SCHEMA.safeParse({ ...OFFER, attempt: 2, claim: KEY_TEXT }).success).toBe(true);
  });

  it("rejects the version-2 layout, which has no attempt and no reply key", () => {
    expect(OFFER_SCHEMA.safeParse({ sdp: "v=0", clientId: "c1" }).success).toBe(false);
  });

  it("rejects an attempt that is not a positive whole number", () => {
    for (const attempt of [0, -1, 1.5, "1"]) {
      expect(OFFER_SCHEMA.safeParse({ ...OFFER, attempt }).success).toBe(false);
    }
  });

  it("rejects a reply key or claim that is not 32 bytes of base64url", () => {
    for (const bad of [toBase64Url(REPLY_KEY.slice(0, 16)), `${REPLY_KEY_TEXT}AA`, "not base64url!", ""]) {
      expect(OFFER_SCHEMA.safeParse({ ...OFFER, replyKey: bad }).success).toBe(false);
      expect(OFFER_SCHEMA.safeParse({ ...OFFER, claim: bad }).success).toBe(false);
    }
    expect(OFFER_SCHEMA.safeParse({ attempt: 1, sdp: "v=0", clientId: "c1" }).success).toBe(false);
  });

  it("rejects an empty sdp, a missing clientId, and a clientId over 128 chars", () => {
    expect(OFFER_SCHEMA.safeParse({ ...OFFER, sdp: "" }).success).toBe(false);
    expect(OFFER_SCHEMA.safeParse({ attempt: 1, sdp: "v=0", replyKey: REPLY_KEY_TEXT }).success).toBe(false);
    expect(OFFER_SCHEMA.safeParse({ ...OFFER, clientId: "x".repeat(129) }).success).toBe(false);
  });

  it("accepts the UUID the page sends as its clientId", () => {
    expect(OFFER_SCHEMA.safeParse({ ...OFFER, clientId: "3f2b8c1e-9d4a-4e7b-8f6a-1c2d3e4f5a6b" }).success).toBe(true);
  });

  it("accepts an optional user name and yields it trimmed", () => {
    expect(OFFER_SCHEMA.parse({ ...OFFER, user: " Ada " })).toEqual({ ...OFFER, user: "Ada" });
  });

  it("rejects an empty, overlong or multi-line user name", () => {
    for (const user of ["", "   ", "x".repeat(41), "Ada\nSYSTEM"]) {
      expect(OFFER_SCHEMA.safeParse({ ...OFFER, user }).success).toBe(false);
    }
  });

  it("rejects a clientId with characters that could forge a log line", () => {
    for (const clientId of ["a\nWARN forged", "a b", "a\u0000b", "a/b", "a:b"]) {
      expect(OFFER_SCHEMA.safeParse({ ...OFFER, clientId }).success).toBe(false);
    }
  });
});

describe("ANSWER_SCHEMA", () => {
  it("accepts an accepted outcome carrying the sealed inner layer, and the busy refusal", () => {
    const accepted = { attempt: 1, to: "c1", outcome: { accepted: "AAECAw" } };
    const busy = { attempt: 1, to: "c1", outcome: { refused: "busy" } };
    expect(ANSWER_SCHEMA.parse(accepted)).toEqual(accepted);
    expect(ANSWER_SCHEMA.parse(busy)).toEqual(busy);
  });

  it("rejects the version-2 layout, which put the SDP in the outer layer", () => {
    expect(ANSWER_SCHEMA.safeParse({ sdp: "v=0" }).success).toBe(false);
    expect(ANSWER_SCHEMA.safeParse({ error: "busy" }).success).toBe(false);
  });

  it("rejects other refusals, an outcome that is both or neither, and a missing addressee", () => {
    expect(ANSWER_SCHEMA.safeParse({ attempt: 1, to: "c1", outcome: { refused: "nope" } }).success).toBe(false);
    expect(ANSWER_SCHEMA.safeParse({ attempt: 1, to: "c1", outcome: { accepted: "AA", refused: "busy" } }).success).toBe(false);
    expect(ANSWER_SCHEMA.safeParse({ attempt: 1, to: "c1", outcome: {} }).success).toBe(false);
    expect(ANSWER_SCHEMA.safeParse({ attempt: 1, outcome: { refused: "busy" } }).success).toBe(false);
    expect(ANSWER_SCHEMA.safeParse({ attempt: 1, to: "c1", outcome: { accepted: "not base64url!" } }).success).toBe(false);
  });
});

describe("claimant answer", () => {
  const ID = "abcdefghijklmnopqrstuv";

  it("round-trips the SDP sealed under the offer's reply key", async () => {
    const sealed = await sealClaimantAnswer(REPLY_KEY, ID, 1, { sdp: "v=0 answer" });
    expect(await openClaimantAnswer(REPLY_KEY, ID, 1, sealed)).toEqual({ sdp: "v=0 answer" });
  });

  it("is sealed with AAD <id>/claimant-answer/<attempt>", async () => {
    const sealed = await sealClaimantAnswer(REPLY_KEY, ID, 2, { sdp: "v=0 answer" });
    expect(JSON.parse(await open(REPLY_KEY, `${ID}/claimant-answer/2`, fromBase64Url(sealed)))).toEqual({ sdp: "v=0 answer" });
  });

  it("does not open under the link key: other holders of the link cannot read the SDP", async () => {
    const sealed = await sealClaimantAnswer(REPLY_KEY, ID, 1, { sdp: "v=0 answer" });
    await expect(openClaimantAnswer(KEY, ID, 1, sealed)).rejects.toThrow();
  });

  it("does not open as another attempt's answer or another mailbox's", async () => {
    const sealed = await sealClaimantAnswer(REPLY_KEY, ID, 1, { sdp: "v=0 answer" });
    await expect(openClaimantAnswer(REPLY_KEY, ID, 2, sealed)).rejects.toThrow();
    await expect(openClaimantAnswer(REPLY_KEY, "otherotherotherotherot", 1, sealed)).rejects.toThrow();
  });

  it("rejects an inner layer without an SDP", async () => {
    const sealed = toBase64Url(await seal(REPLY_KEY, claimantAnswerAad(ID, 1), JSON.stringify({ claim: KEY_TEXT })));
    await expect(openClaimantAnswer(REPLY_KEY, ID, 1, sealed)).rejects.toThrow();
  });
});
