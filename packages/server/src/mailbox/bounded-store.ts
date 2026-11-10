/**
 * A mailbox store whose every call settles within a bound.
 *
 * A bucket request that is accepted and never answered would otherwise hold whatever waits on it
 * for as long as the bridge runs: the poll's one offer read, the status write an end-of-call
 * erasure is queued behind, a mint. {@link boundedStore} wraps any {@link MailboxStore} so each
 * call either settles on its own or rejects with {@link StoreTimeoutError} once the bound passes,
 * and it aborts the call's signal so the store can drop the request rather than leave it open.
 *
 * It owns only the bound. What a timed-out call means (log it, retry on the next poll or
 * heartbeat) stays with the caller, which already treats every store failure that way. The bound
 * itself is chosen by the caller (see `STORE_CALL_TIMEOUT_MS` in `mailbox.ts`).
 */
import type { MailboxStore } from "./s3-store.js";

/** A store call that did not settle within its bound; the request was abandoned, not answered. */
export class StoreTimeoutError extends Error {
  constructor(operation: string, timeoutMs: number) {
    super(`the bucket did not answer ${operation} within ${String(timeoutMs / 1000)} s`);
    this.name = "StoreTimeoutError";
  }
}

/**
 * Wraps `store` so every call settles within `timeoutMs`. On the bound the call rejects with
 * {@link StoreTimeoutError} and the signal handed to a read or write aborts with that error. A
 * result or failure that arrives in time passes through unchanged.
 */
export function boundedStore(store: MailboxStore, timeoutMs: number): MailboxStore {
  function bounded<T>(operation: string, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const error = new StoreTimeoutError(operation, timeoutMs);
        controller.abort(error);
        reject(error);
      }, timeoutMs);
      let settling: Promise<T>;
      try {
        settling = call(controller.signal);
      } catch (err) {
        settling = Promise.reject(err instanceof Error ? err : new Error(String(err)));
      }
      // The timer is cleared before the caller resumes, so a settled call leaves none behind.
      settling.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (err: unknown) => {
          clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        },
      );
    });
  }
  return {
    putObject: (key, body, contentType) => bounded("a write", (signal) => store.putObject(key, body, contentType, signal)),
    getObject: (key, maxBytes) => bounded("a read", (signal) => store.getObject(key, maxBytes, signal)),
    presign: (method, key, ttlMs, contentType) => bounded("a signing request", () => store.presign(method, key, ttlMs, contentType)),
    credentialExpiry: () => bounded("a credential check", () => store.credentialExpiry()),
  };
}
