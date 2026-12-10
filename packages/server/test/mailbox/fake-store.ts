/**
 * In-memory {@link MailboxStore} for tests: objects live in a `Map`, and presigned URLs are
 * deterministic strings that encode the request so tests can assert on them. Like the real store,
 * `getObject` refuses an object over the caller's byte cap with `ObjectTooLargeError`.
 */
import { ObjectTooLargeError, type MailboxStore } from "../../src/mailbox/s3-store.js";

/** Options that tailor the fake's behaviour. */
export interface FakeStoreOptions {
  /** Expiry the fake reports from `credentialExpiry()`; omitted means credentials do not expire. */
  readonly credentialExpiry?: Date | (() => Date | null);
  /** When true the fake behaves like a versioned bucket: every write gets a version id and old versions stay readable. */
  readonly versioned?: boolean;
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
  /** Every version of every key written through `putObject` when the fake is versioned, by version id. */
  readonly versions: Map<string, Uint8Array>;
}

/** Builds a {@link FakeStore}; `presign` returns `https://fake.s3/${key}?m=${method}&ttl=${String(ttlMs)}`. */
export function fakeStore(options: FakeStoreOptions = {}): FakeStore {
  const objects = new Map<string, Uint8Array>();
  const presigned: string[] = [];
  const writes: { key: string; body: Uint8Array }[] = [];
  const versions = new Map<string, Uint8Array>();
  const store: MailboxStore = {
    putObject(key, body) {
      objects.set(key, body);
      writes.push({ key, body });
      if (options.versioned !== true) return Promise.resolve(null);
      const versionId = `v${String(versions.size + 1)}`;
      versions.set(versionId, body);
      return Promise.resolve(versionId);
    },
    getObject(key, maxBytes) {
      const body = objects.get(key) ?? null;
      if (body !== null && body.byteLength > maxBytes) return Promise.reject(new ObjectTooLargeError(key, maxBytes));
      return Promise.resolve(body);
    },
    presign(method, key, ttlMs, _contentType, versionId) {
      const url = `https://fake.s3/${key}?m=${method}&ttl=${String(ttlMs)}${versionId === undefined ? "" : `&versionId=${versionId}`}`;
      presigned.push(url);
      return Promise.resolve(url);
    },
    credentialExpiry() {
      const expiry = options.credentialExpiry;
      return Promise.resolve(typeof expiry === "function" ? expiry() : expiry ?? null);
    },
  };
  return { store, objects, presigned, writes, versions };
}
