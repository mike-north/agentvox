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
 * itself is chosen by the caller (`STORE_CALL_TIMEOUT_MS` and `PAGE_UPLOAD_TIMEOUT_MS` in `mailbox.ts`).
 */
import type { MailboxStore } from "./s3-store.js";

/**
 * A store call that did not settle within its bound; the request was abandoned, not answered.
 * `unfinished` says what did not happen ("the bucket did not answer a write").
 */
export class StoreTimeoutError extends Error {
  constructor(unfinished: string, timeoutMs: number) {
    super(`${unfinished} within ${String(timeoutMs / 1000)} s`);
    this.name = "StoreTimeoutError";
  }
}

/**
 * Wraps `store` so every call settles within `timeoutMs`. On the bound the call rejects with
 * {@link StoreTimeoutError} and the signal handed to a read or write aborts with that error. A
 * result or failure that arrives in time passes through unchanged.
 */
export function boundedStore(store: MailboxStore, timeoutMs: number): MailboxStore {
  function bounded<T>(unfinished: string, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const error = new StoreTimeoutError(unfinished, timeoutMs);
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
    putObject: (key, body, contentType) =>
      bounded("the bucket did not answer a write", (signal) => store.putObject(key, body, contentType, signal)),
    getObject: (key, maxBytes) => bounded("the bucket did not answer a read", (signal) => store.getObject(key, maxBytes, signal)),
    presign: (method, key, ttlMs, contentType) =>
      bounded("signing a bucket URL did not finish", () => store.presign(method, key, ttlMs, contentType)),
    credentialExpiry: () => bounded("checking the AWS credential did not finish", () => store.credentialExpiry()),
  };
}
