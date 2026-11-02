/**
 * Tests for the mailbox link fragment (`#m=<base64url JSON>`) and the sealed offer/answer schemas.
 *
 * Expected strings are written by hand from the format: the fragment is base64url of the UTF-8 JSON
 * `{v, id, key (base64url), offer, answer}`.
 *
 * @see https://datatracker.ietf.org/doc/html/rfc4648#section-5 (base64url)
 * @see https://url.spec.whatwg.org/#fragment-state (fragment handling)
 */
import { describe, expect, it } from "vitest";
import { fromBase64Url, toBase64Url } from "../../src/mailbox/crypto.js";
import {
  ANSWER_SCHEMA,
  FRAGMENT_PARAM,
  LINK_VERSION,
  OFFER_SCHEMA,
  answerAad,
  decodeLink,
  encodeLink,
  offerAad,
  type MailboxLink,
} from "../../src/mailbox/link.js";

const KEY = Uint8Array.from({ length: 32 }, (_, i) => i);
const LINK: MailboxLink = {
  v: 1,
  id: "abcdefghijklmnopqrstuv",
  key: KEY,
  offerPutUrl: "https://bucket.s3.amazonaws.com/abc/offer?X-Amz-Signature=1",
  answerGetUrl: "https://bucket.s3.amazonaws.com/abc/answer?X-Amz-Signature=2",
};

function hashFor(payload: unknown): string {
  return `#m=${toBase64Url(new TextEncoder().encode(JSON.stringify(payload)))}`;
}

function payloadFor(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    id: LINK.id,
    key: toBase64Url(KEY),
    offer: LINK.offerPutUrl,
    answer: LINK.answerGetUrl,
    ...overrides,
  };
}

describe("constants", () => {
  it("uses fragment parameter m and version 1", () => {
    expect(FRAGMENT_PARAM).toBe("m");
    expect(LINK_VERSION).toBe(1);
  });
});

describe("encodeLink/decodeLink", () => {
  it("round-trips a link through the fragment", () => {
    const url = encodeLink("https://phone.example/call", LINK);
    const hash = url.slice(url.indexOf("#"));
    expect(decodeLink(hash)).toEqual(LINK);
  });

  it("emits the documented JSON shape inside the fragment", () => {
    const url = encodeLink("https://phone.example/call", LINK);
    const encoded = url.slice(url.indexOf("#m=") + 3);
    const json = JSON.parse(new TextDecoder().decode(fromBase64Url(encoded))) as unknown;
    expect(json).toEqual(payloadFor());
  });

  it("keeps an existing query intact and emits exactly one #", () => {
    const url = encodeLink("https://phone.example/call?theme=dark", LINK);
    expect(url.startsWith("https://phone.example/call?theme=dark#m=")).toBe(true);
    expect(url.split("#")).toHaveLength(2);
  });

  it("returns null for an empty hash", () => {
    expect(decodeLink("")).toBeNull();
  });

  it("returns null for a hash without the m parameter", () => {
    expect(decodeLink("#other=abc")).toBeNull();
  });

  it("returns null for a non-JSON payload", () => {
    expect(decodeLink("#m=notjson")).toBeNull();
  });

  it("returns null for characters outside base64url", () => {
    expect(decodeLink("#m=%%%")).toBeNull();
  });

  it("returns null for a wrong version", () => {
    expect(decodeLink(hashFor(payloadFor({ v: 2 })))).toBeNull();
  });

  it("returns null for a 16-byte key", () => {
    expect(decodeLink(hashFor(payloadFor({ key: toBase64Url(KEY.slice(0, 16)) })))).toBeNull();
  });

  it("returns null for an undecodable key", () => {
    expect(decodeLink(hashFor(payloadFor({ key: "!!" })))).toBeNull();
  });

  it("returns null for a non-https offer URL", () => {
    expect(decodeLink(hashFor(payloadFor({ offer: "http://bucket.example/abc/offer" })))).toBeNull();
  });

  it("returns null for a non-https answer URL", () => {
    expect(decodeLink(hashFor(payloadFor({ answer: "javascript:alert(1)" })))).toBeNull();
  });

  it("returns null when a field is missing", () => {
    const payload = payloadFor();
    delete payload.id;
    expect(decodeLink(hashFor(payload))).toBeNull();
  });
});

describe("aad helpers", () => {
  it("binds the role to the mailbox id", () => {
    expect(offerAad("abc")).toBe("abc/offer");
    expect(answerAad("abc")).toBe("abc/answer");
  });
});

describe("OFFER_SCHEMA", () => {
  it("accepts sdp with a clientId", () => {
    expect(OFFER_SCHEMA.safeParse({ sdp: "v=0", clientId: "c1" }).success).toBe(true);
  });

  it("rejects an empty sdp, a missing clientId, and a clientId over 128 chars", () => {
    expect(OFFER_SCHEMA.safeParse({ sdp: "", clientId: "c1" }).success).toBe(false);
    expect(OFFER_SCHEMA.safeParse({ sdp: "v=0" }).success).toBe(false);
    expect(OFFER_SCHEMA.safeParse({ sdp: "v=0", clientId: "x".repeat(129) }).success).toBe(false);
  });

  it("accepts the UUID the page sends as its clientId", () => {
    expect(OFFER_SCHEMA.safeParse({ sdp: "v=0", clientId: "3f2b8c1e-9d4a-4e7b-8f6a-1c2d3e4f5a6b" }).success).toBe(true);
  });

  it("rejects a clientId with characters that could forge a log line", () => {
    for (const clientId of ["a\nWARN forged", "a b", "a\u0000b", "a/b", "a:b"]) {
      expect(OFFER_SCHEMA.safeParse({ sdp: "v=0", clientId }).success).toBe(false);
    }
  });
});

describe("ANSWER_SCHEMA", () => {
  it("accepts an sdp answer and the busy refusal", () => {
    expect(ANSWER_SCHEMA.safeParse({ sdp: "v=0" }).success).toBe(true);
    expect(ANSWER_SCHEMA.safeParse({ error: "busy" }).success).toBe(true);
  });

  it("rejects other errors and empty sdp", () => {
    expect(ANSWER_SCHEMA.safeParse({ error: "nope" }).success).toBe(false);
    expect(ANSWER_SCHEMA.safeParse({ sdp: "" }).success).toBe(false);
  });
});
