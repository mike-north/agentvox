/**
 * Authenticated encryption shared by the laptop bridge (Node) and the companion page (browser).
 *
 * Everything the S3 mailbox stores is sealed with AES-256-GCM under a key that never leaves the two
 * endpoints, so the storage layer only ever sees opaque bytes. The module is deliberately isomorphic:
 * it touches only `globalThis.crypto`, `TextEncoder`/`TextDecoder`, `btoa`/`atob` and `Uint8Array`
 * (no `node:` imports, no `Buffer`) so one source file type-checks and runs in both environments.
 */

/** AES-GCM nonce length; 96 bits is the size NIST SP 800-38D recommends for GCM. */
export const NONCE_BYTES = 12;

/** Required key length: AES-256. WebCrypto would also accept 128/192-bit keys, which we refuse. */
export const KEY_BYTES = 32;

/** Length of the GCM authentication tag WebCrypto appends to the ciphertext (128 bits). */
const TAG_BYTES = 16;

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]*$/;

/** Encodes bytes as unpadded base64url (RFC 4648 section 5), safe in URLs and object keys. */
export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Decodes unpadded base64url; throws on any character outside the alphabet or an impossible length. */
export function fromBase64Url(text: string): Uint8Array {
  if (!BASE64URL_PATTERN.test(text) || text.length % 4 === 1) {
    throw new Error("Invalid base64url input");
  }
  const base64 = text.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(text.length / 4) * 4, "=");
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Generates a fresh random AES-256 key (`KEY_BYTES` bytes) for sealing one pairing's messages. */
export function newKey(): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(KEY_BYTES));
}

/** Generates an unguessable mailbox identifier: 16 random bytes as 22 base64url characters. */
export function newMailboxId(): string {
  return toBase64Url(globalThis.crypto.getRandomValues(new Uint8Array(16)));
}

function assertKeyLength(key: Uint8Array): void {
  if (key.length !== KEY_BYTES) {
    throw new Error(`Sealing key must be ${String(KEY_BYTES)} bytes, got ${String(key.length)}`);
  }
}

/** Imported AES key handle; derived from `importKey` because Node's globals do not declare `CryptoKey`. */
type AesKey = Awaited<ReturnType<typeof globalThis.crypto.subtle.importKey>>;

async function importKey(key: Uint8Array, usage: "encrypt" | "decrypt"): Promise<AesKey> {
  assertKeyLength(key);
  return globalThis.crypto.subtle.importKey("raw", key.slice(), "AES-GCM", false, [usage]);
}

/**
 * Seals `plaintext` under `key`, binding it to `aad` (additional authenticated data, e.g. the
 * mailbox path) so a sealed body cannot be replayed under a different role or location.
 * Returns `nonce || ciphertext || tag`.
 */
export async function seal(key: Uint8Array, aad: string, plaintext: string): Promise<Uint8Array> {
  const cryptoKey = await importKey(key, "encrypt");
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const encrypted = await globalThis.crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(aad) },
    cryptoKey,
    new TextEncoder().encode(plaintext),
  );
  const body = new Uint8Array(NONCE_BYTES + encrypted.byteLength);
  body.set(iv, 0);
  body.set(new Uint8Array(encrypted), NONCE_BYTES);
  return body;
}

/**
 * Opens a body produced by {@link seal}. Throws if the key or `aad` differs from sealing time, the
 * body was altered, or it is too short to contain a nonce and tag.
 */
export async function open(key: Uint8Array, aad: string, body: Uint8Array): Promise<string> {
  const cryptoKey = await importKey(key, "decrypt");
  if (body.length < NONCE_BYTES + TAG_BYTES) {
    throw new Error("Sealed body is too short");
  }
  const decrypted = await globalThis.crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: body.slice(0, NONCE_BYTES),
      additionalData: new TextEncoder().encode(aad),
    },
    cryptoKey,
    body.slice(NONCE_BYTES),
  );
  return new TextDecoder().decode(decrypted);
}
