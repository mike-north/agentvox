/** Session-code → bridge mapping, including expiry and ownership rules. */
import { describe, expect, it } from "vitest";
import { SessionRegistry } from "../src/registry.js";

function make(ttlMs = 1000) {
  let now = 0;
  const registry = new SessionRegistry<string>({ ttlMs, now: () => now });
  return { registry, advance: (ms: number) => (now += ms) };
}

describe("SessionRegistry", () => {
  it("registers a well-formed code and finds it by any user spelling", () => {
    const { registry } = make();
    const result = registry.register("abcd-efgh", "bridge-1");
    expect(result.ok).toBe(true);
    expect(registry.lookup("ABCDEFGH")?.link).toBe("bridge-1");
    expect(registry.lookup("abcd efgh")?.link).toBe("bridge-1");
  });

  it("rejects malformed codes", () => {
    const { registry } = make();
    expect(registry.register("short", "b")).toEqual({ ok: false, reason: "invalid-code" });
    expect(registry.lookup("short")).toBeNull();
  });

  it("refuses to hand a live code to a second bridge", () => {
    const { registry } = make();
    registry.register("ABCDEFGH", "first");
    expect(registry.register("ABCDEFGH", "second")).toEqual({ ok: false, reason: "code-in-use" });
    expect(registry.lookup("ABCDEFGH")?.link).toBe("first");
  });

  it("expires registrations after the ttl, even if nobody unregistered", () => {
    const { registry, advance } = make(1000);
    const result = registry.register("ABCDEFGH", "b");
    expect(result.ok && result.registration.expiresAt).toBe(1000);
    advance(999);
    expect(registry.lookup("ABCDEFGH")).not.toBeNull();
    advance(1);
    expect(registry.lookup("ABCDEFGH")).toBeNull();
    expect(registry.size).toBe(0);
  });

  it("lets a new bridge reuse a code once the old registration expired", () => {
    const { registry, advance } = make(1000);
    registry.register("ABCDEFGH", "old");
    advance(1000);
    expect(registry.register("ABCDEFGH", "new").ok).toBe(true);
    expect(registry.lookup("ABCDEFGH")?.link).toBe("new");
  });

  it("only the owning link can unregister a code", () => {
    const { registry } = make();
    registry.register("ABCDEFGH", "owner");
    expect(registry.unregister("ABCDEFGH", "intruder")).toBe(false);
    expect(registry.lookup("ABCDEFGH")).not.toBeNull();
    expect(registry.unregister("ABCDEFGH", "owner")).toBe(true);
    expect(registry.lookup("ABCDEFGH")).toBeNull();
  });

  it("sweep evicts expired entries and returns their links", () => {
    const { registry, advance } = make(1000);
    registry.register("ABCDEFGH", "a");
    advance(500);
    registry.register("JKLMNPQR", "b");
    advance(500);
    expect(registry.sweep()).toEqual(["a"]);
    expect(registry.size).toBe(1);
  });
});
