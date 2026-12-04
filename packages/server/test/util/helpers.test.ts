/** Pins formatting, omission, and async lifecycle contracts for shared server helpers. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Listeners } from "../../src/bridge/agent-adapter.js";
import { withDeadline } from "../../src/util/deadline.js";
import { errorMessage } from "../../src/util/error-message.js";
import { optional } from "../../src/util/optional.js";
import { isRecord } from "../../src/util/record.js";
import { SerialQueue } from "../../src/util/serial-queue.js";
import { oneLine, truncate } from "../../src/util/text.js";
import { Timers, unrefTimer } from "../../src/util/timers.js";

afterEach(() => { vi.useRealTimers(); });

describe("shared formatting and fields", () => {
  it("uses the error message and stringifies non-errors", () => {
    expect(errorMessage(new TypeError("broken"))).toBe("broken");
    expect(errorMessage(Symbol("broken"))).toBe("Symbol(broken)");
  });

  it("omits absent fields while preserving null on request and retaining falsey values", () => {
    const missing: number | undefined = undefined;
    const fields = { missing, empty: null, zero: 0, flag: false, label: "" };
    expect(optional(fields)).toStrictEqual({ empty: null, zero: 0, flag: false, label: "" });
    expect(optional(fields, true)).toStrictEqual({ zero: 0, flag: false, label: "" });
  });

  it.each([false, true])("omits absent and hidden fields without reordering a field bag (null prototype: %s)", (nullPrototype) => {
    const unit = Symbol("unit");
    const fields = {
      second: 2,
      missing: undefined,
      hidden: "ignored",
      empty: null,
      first: 1,
      ["__proto__"]: "own value",
      [unit]: "items",
    };
    if (nullPrototype) Object.setPrototypeOf(fields, null);
    Object.defineProperty(fields, "hidden", { enumerable: false, get: () => { throw new Error("hidden field read"); } });

    const result = optional(fields);
    expect(Reflect.ownKeys(result)).toEqual(["second", "empty", "first", "__proto__", unit]);
    expect(JSON.stringify(result)).toBe('{"second":2,"empty":null,"first":1,"__proto__":"own value"}');
    expect(result[unit]).toBe("items");
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(Reflect.ownKeys(optional(fields, true))).toEqual(["second", "first", "__proto__", unit]);
  });

  it("copies an ordinary bag without probing it as a built-in", () => {
    const probe = vi.spyOn(Date.prototype, "getTime");
    try {
      expect(optional({ value: 42, missing: undefined })).toStrictEqual({ value: 42 });
      expect(probe).not.toHaveBeenCalled();
    } finally {
      probe.mockRestore();
    }
  });

  it("reads enumerable own getters and symbols in field order", () => {
    const unit = Symbol("unit");
    const fields = {
      count: 2,
      get total() {
        this[unit] = "items";
        return this.count * 3;
      },
      [unit]: "pending",
    };
    expect(optional(fields)).toStrictEqual({ count: 2, total: 6, [unit]: "items" });
  });

  it("keeps exact-limit text and counts the ellipsis toward the limit", () => {
    expect(truncate("four", 4)).toBe("four");
    expect(truncate("fours", 4)).toBe("fou…");
  });

  it("flattens an envelope without removing joiners and strips format characters for summaries", () => {
    const input = "  a\r\n\u2028b\0c\u200dd\u2029  ";
    expect(oneLine(input)).toBe("a b c\u200dd");
    expect(oneLine(input, true)).toBe("a b c d");
  });

  it("accepts named fields and excludes arrays, null, and primitives", () => {
    expect(isRecord({ name: "value" })).toBe(true);
    for (const value of [[], null, 42, "text", undefined]) expect(isRecord(value)).toBe(false);
  });
});

describe("shared async lifecycles", () => {
  it("clears deadlines when work settles and preserves its value or rejection", async () => {
    vi.useFakeTimers();
    const onTimeout = vi.fn(() => new Error("expired"));
    const failure = new Error("failed");
    await expect(withDeadline(Promise.resolve(42), 10, onTimeout)).resolves.toBe(42);
    await expect(withDeadline(Promise.reject(failure), 10, onTimeout)).rejects.toBe(failure);
    expect(vi.getTimerCount()).toBe(0);
    expect(onTimeout).not.toHaveBeenCalled();
  });

  it("rejects with the caller's timeout error while work is pending", async () => {
    vi.useFakeTimers();
    const timeout = new Error("expired");
    const result = withDeadline(new Promise(() => undefined), 10, () => timeout);
    const assertion = expect(result).rejects.toBe(timeout);
    await vi.advanceTimersByTimeAsync(10);
    await assertion;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits for earlier work and continues after its failure", async () => {
    const queue = new SerialQueue();
    const failure = new Error("failed");
    let release: () => void = () => undefined;
    const gate = new Promise<never>((_, reject) => { release = () => { reject(failure); }; });
    const first = vi.fn(() => gate);
    const second = vi.fn(() => 42);
    const firstResult = queue.run(first);
    const secondResult = queue.run(second);
    await Promise.resolve();
    expect(first).toHaveBeenCalledOnce();
    expect(second).not.toHaveBeenCalled();
    release();
    await expect(firstResult).rejects.toBe(failure);
    await expect(secondResult).resolves.toBe(42);
  });

  it("ignores duplicate callbacks, including callbacks delivered after cancellation", () => {
    const scheduled: (() => void)[] = [];
    const stop = vi.fn();
    const timers = new Timers((fn) => {
      scheduled.push(fn);
      return stop;
    });
    const fired = vi.fn();
    const cancelled = vi.fn();
    const stopFirst = timers.after(1, fired);
    timers.after(2, cancelled);
    scheduled[0]?.();
    stopFirst();
    timers.cancelAll();
    scheduled[0]?.();
    scheduled[1]?.();
    expect(fired).toHaveBeenCalledOnce();
    expect(cancelled).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it("releases a scheduling handle even if the scheduler fires before returning it", () => {
    const stop = vi.fn();
    const listener = vi.fn();
    const timers = new Timers((fn) => {
      fn();
      fn();
      return stop;
    });
    timers.after(10, listener)();
    expect(stop).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledOnce();
  });

  it("can cancel native and unreferenced timers", () => {
    vi.useFakeTimers();
    const listener = vi.fn();
    new Timers().after(10, listener)();
    const schedule = vi.spyOn(globalThis, "setTimeout");
    try {
      const cancel = unrefTimer(listener, 10);
      try {
        const handle = schedule.mock.results[0]?.value as NodeJS.Timeout | undefined;
        expect(handle?.hasRef()).toBe(false);
      } finally {
        cancel();
      }
    } finally {
      schedule.mockRestore();
    }
    vi.advanceTimersByTime(10);
    expect(listener).not.toHaveBeenCalled();
  });
});

describe("adapter listeners", () => {
  it("preserves independent subscriptions and delivers through a throwing listener", () => {
    const source = new Listeners<string>();
    const listener = vi.fn();
    const unsubscribe = source.subscribe(listener);
    source.subscribe(() => { throw new Error("listener failed"); });
    source.subscribe(listener);
    source.emit("first");
    unsubscribe();
    source.emit("second");
    source.clear();
    source.emit("third");
    expect(listener.mock.calls).toEqual([["first"], ["first"], ["second"]]);
  });
});
