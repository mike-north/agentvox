/**
 * In-memory {@link MailboxStore} for tests: objects live in a `Map`, and presigned URLs are
 * deterministic strings that encode the request so tests can assert on them.
 */
import type { MailboxStore } from "../../src/mailbox/s3-store.js";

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
}

/** Builds a {@link FakeStore}; `presign` returns `https://fake.s3/${key}?m=${method}&ttl=${String(ttlMs)}`. */
export function fakeStore(options: FakeStoreOptions = {}): FakeStore {
  const objects = new Map<string, Uint8Array>();
  const presigned: string[] = [];
  const store: MailboxStore = {
    putObject(key, body) {
      objects.set(key, body);
      return Promise.resolve();
    },
    getObject(key) {
      return Promise.resolve(objects.get(key) ?? null);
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
  return { store, objects, presigned };
}
