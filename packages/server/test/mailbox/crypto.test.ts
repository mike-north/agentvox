/**
 * Tests for the AES-GCM sealing shared by the laptop bridge and the browser page.
 *
 * @see https://www.w3.org/TR/WebCryptoAPI/#aes-gcm
 * @see https://csrc.nist.gov/pubs/sp/800/38/d/final (NIST SP 800-38D: 96-bit nonce, 128-bit tag)
 */
import { describe, expect, it } from "vitest";
import {
  KEY_BYTES,
  NONCE_BYTES,
  fromBase64Url,
  newKey,
  newMailboxId,
  open,
  seal,
  toBase64Url,
} from "../../src/mailbox/crypto.js";

const TAG_BYTES = 16; // NIST SP 800-38D: 128-bit authentication tag
const PLAINTEXT = '{"sdp":"v=0\r\n"}'; // ASCII, so UTF-8 length equals string length

describe("seal/open", () => {
  it("round-trips text under the same key and aad", async () => {
    const key = newKey();
    const body = await seal(key, "abc/offer", PLAINTEXT);
    expect(body.length).toBe(NONCE_BYTES + PLAINTEXT.length + TAG_BYTES);
    expect(await open(key, "abc/offer", body)).toBe(PLAINTEXT);
  });

  it("uses a fresh nonce per seal", async () => {
    const key = newKey();
    const a = await seal(key, "abc/offer", PLAINTEXT);
    const b = await seal(key, "abc/offer", PLAINTEXT);
    expect(a.slice(0, NONCE_BYTES)).not.toEqual(b.slice(0, NONCE_BYTES));
  });

  it("rejects a different aad (offer replayed as answer)", async () => {
    const key = newKey();
    const body = await seal(key, "abc/offer", PLAINTEXT);
    await expect(open(key, "abc/answer", body)).rejects.toThrow();
  });

  it("rejects a different key", async () => {
    const body = await seal(newKey(), "abc/offer", PLAINTEXT);
    await expect(open(newKey(), "abc/offer", body)).rejects.toThrow();
  });

  it("rejects a flipped byte", async () => {
    const key = newKey();
    const body = await seal(key, "abc/offer", PLAINTEXT);
    const tampered = body.slice();
    tampered[NONCE_BYTES + 3] = (tampered[NONCE_BYTES + 3] ?? 0) ^ 0x01;
    await expect(open(key, "abc/offer", tampered)).rejects.toThrow();
  });

  it("rejects a body too short to hold a nonce and tag", async () => {
    await expect(open(newKey(), "abc/offer", new Uint8Array(NONCE_BYTES))).rejects.toThrow();
  });

  it("rejects a key of the wrong length (WebCrypto would accept 128-bit keys)", async () => {
    const short = new Uint8Array(16);
    await expect(seal(short, "abc/offer", PLAINTEXT)).rejects.toThrow();
    const body = await seal(newKey(), "abc/offer", PLAINTEXT);
    await expect(open(short, "abc/offer", body)).rejects.toThrow();
  });
});

describe("keys and ids", () => {
  it("newKey is KEY_BYTES of fresh randomness", () => {
    expect(newKey().length).toBe(KEY_BYTES);
    expect(newKey()).not.toEqual(newKey());
  });

  it("newMailboxId is 22 chars of base64url", () => {
    expect(newMailboxId()).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });
});

describe("base64url", () => {
  it("has no padding and uses the URL alphabet (RFC 4648 section 5)", () => {
    expect(toBase64Url(new Uint8Array([251, 255]))).toBe("-_8");
  });

  it("round-trips arbitrary lengths", () => {
    for (let n = 0; n < 8; n++) {
      const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 37 + 200) % 256);
      expect(fromBase64Url(toBase64Url(bytes))).toEqual(bytes);
    }
  });

  it("rejects characters outside the base64url alphabet", () => {
    expect(() => fromBase64Url("ab+/")).toThrow();
    expect(() => fromBase64Url("ab=c")).toThrow();
    expect(() => fromBase64Url("a b")).toThrow();
  });

  it("rejects an impossible length", () => {
    expect(() => fromBase64Url("abcde")).toThrow();
  });
});
