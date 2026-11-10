/**
 * In-memory {@link MailboxStore} for tests: objects live in a `Map`, and presigned URLs are
 * deterministic strings that encode the request so tests can assert on them. Like the real store,
 * `getObject` refuses an object over the caller's byte cap with `ObjectTooLargeError`.
 */
import { ObjectTooLargeError, type MailboxStore } from "../../src/mailbox/s3-store.js";

/** Options that tailor the fake's behaviour. */
export interface FakeStoreOptions {
  /** Expiry the fake reports from `credentialExpiry()`; omitted means credentials do not expire. */
  readonly credentialExpiry?: Date;
}

/** A fake store plus handles to inspect what was stored and presigned. */
export interface FakeStore {
  /** The store under test's collaborator. */
  readonly store: MailboxStore;
  /** Backing object map, keyed by object key. */
  readonly objects: Map<string, Uint8Array>;
  /** Every URL returned by `presign`, in call order. */
  readonly presigned: string[];
  /**
   * Every body written, in order, by the bridge (`putObject`) or a fake phone (`storeFetch`), so a
   * test can read what a slot held before it was overwritten.
   */
  readonly writes: { readonly key: string; readonly body: Uint8Array }[];
}

/** Builds a {@link FakeStore}; `presign` returns `https://fake.s3/${key}?m=${method}&ttl=${String(ttlMs)}`. */
export function fakeStore(options: FakeStoreOptions = {}): FakeStore {
  const objects = new Map<string, Uint8Array>();
  const presigned: string[] = [];
  const writes: { key: string; body: Uint8Array }[] = [];
  const store: MailboxStore = {
    putObject(key, body) {
      objects.set(key, body);
      writes.push({ key, body });
      return Promise.resolve();
    },
    getObject(key, maxBytes) {
      const body = objects.get(key) ?? null;
      if (body !== null && body.byteLength > maxBytes) return Promise.reject(new ObjectTooLargeError(key, maxBytes));
      return Promise.resolve(body);
    },
    presign(method, key, ttlMs) {
      const url = `https://fake.s3/${key}?m=${method}&ttl=${String(ttlMs)}`;
      presigned.push(url);
      return Promise.resolve(url);
    },
    credentialExpiry() {
      return Promise.resolve(options.credentialExpiry ?? null);
    },
  };
  return { store, objects, presigned, writes };
}
