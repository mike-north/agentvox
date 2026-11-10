/**
 * Tests for the bounded mailbox store: every call settles on its own or rejects with
 * StoreTimeoutError once its bound passes, aborting the signal it handed the store so the request
 * is dropped, and a call that settles in time passes through untouched with no timer left behind.
 *
 * Fake timers, over the in-memory fake store or stubs that never settle.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StoreTimeoutError, boundedStore } from "../../src/mailbox/bounded-store.js";
import type { MailboxStore } from "../../src/mailbox/s3-store.js";
import { fakeStore } from "./fake-store.js";

const BOUND_MS = 5000;

/** A promise that never settles: a request the bucket accepted and never answered. */
function never<T>(): Promise<T> {
  return new Promise<T>(() => undefined);
}

/** A store each of whose calls never settles, recording the signals it was handed. */
function stalledStore(): { store: MailboxStore; signals: AbortSignal[] } {
  const signals: AbortSignal[] = [];
  const store: MailboxStore = {
    putObject: (_key, _body, _type, signal) => {
      if (signal) signals.push(signal);
      return never();
    },
    getObject: (_key, _max, signal) => {
      if (signal) signals.push(signal);
      return never();
    },
    presign: () => never(),
    credentialExpiry: () => never(),
  };
  return { store, signals };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("boundedStore", () => {
  it("passes results through and leaves no timer once a call settles in time", async () => {
    const { store } = fakeStore();
    const bounded = boundedStore(store, BOUND_MS);
    await bounded.putObject("calls/a/status", Uint8Array.of(1, 2), "application/octet-stream");
    expect(await bounded.getObject("calls/a/status", 8)).toEqual(Uint8Array.of(1, 2));
    expect(await bounded.getObject("calls/a/missing", 8)).toBeNull();
    expect(await bounded.presign("GET", "calls/a/status", 1000)).toContain("calls/a/status");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("passes a failure that arrives in time through unchanged", async () => {
    const denied = new Error("AccessDenied");
    const { store } = fakeStore();
    const bounded = boundedStore({ ...store, putObject: () => Promise.reject(denied) }, BOUND_MS);
    await expect(bounded.putObject("k", Uint8Array.of(1), "t")).rejects.toBe(denied);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects a call that throws before returning a promise", async () => {
    const { store } = fakeStore();
    const bounded = boundedStore(
      {
        ...store,
        getObject: () => {
          throw new Error("no client");
        },
      },
      BOUND_MS,
    );
    await expect(bounded.getObject("k", 1)).rejects.toThrow("no client");
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["the bucket did not answer a write", (s: MailboxStore) => s.putObject("k", Uint8Array.of(1), "t")],
    ["the bucket did not answer a read", (s: MailboxStore) => s.getObject("k", 1)],
    ["signing a bucket URL did not finish", (s: MailboxStore) => s.presign("PUT", "k", 1000, "t")],
    ["checking the AWS credential did not finish", (s: MailboxStore) => s.credentialExpiry()],
  ] as const)("rejects once the bound passes, and not before, saying %s", async (unfinished, call) => {
    const bounded = boundedStore(stalledStore().store, BOUND_MS);
    let outcome: unknown = "pending";
    const settled = (call(bounded) as Promise<unknown>).catch((err: unknown) => {
      outcome = err;
    });
    await vi.advanceTimersByTimeAsync(BOUND_MS - 1);
    expect(outcome).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    await settled;
    expect(outcome).toBeInstanceOf(StoreTimeoutError);
    expect((outcome as Error).message).toBe(`${unfinished} within 5 s`);
  });

  it("aborts the signal of a read or write it gives up on, with the timeout as the reason", async () => {
    const { store, signals } = stalledStore();
    const bounded = boundedStore(store, BOUND_MS);
    const writing = bounded.putObject("k", Uint8Array.of(1), "t").catch(() => undefined);
    const reading = bounded.getObject("k", 1).catch(() => undefined);
    expect(signals).toHaveLength(2);
    expect(signals.some((s) => s.aborted)).toBe(false);
    await vi.advanceTimersByTimeAsync(BOUND_MS);
    await Promise.all([writing, reading]);
    expect(signals.every((s) => s.aborted && s.reason instanceof StoreTimeoutError)).toBe(true);
  });

  it("does not abort the signal of a call that settled in time", async () => {
    const seen: AbortSignal[] = [];
    const { store } = fakeStore();
    const bounded = boundedStore(
      {
        ...store,
        putObject: (key, body, type, signal) => {
          if (signal) seen.push(signal);
          return store.putObject(key, body, type);
        },
      },
      BOUND_MS,
    );
    await bounded.putObject("k", Uint8Array.of(1), "t");
    await vi.advanceTimersByTimeAsync(BOUND_MS * 2);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.aborted).toBe(false);
  });
});
