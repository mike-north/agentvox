/**
 * The say-notice hand-off holds an outcome briefly for the bound session's own plugin to collect
 * once, and never beyond the window, a rebind, an unbind, a run or shutdown. Expected windows and
 * limits are written from the specification.
 * @see ../../../../docs/superpowers/specs/2026-11-09-spoken-reply-notices.md
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { BridgeState } from "@agtvox/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgeStateStore } from "../../src/bridge/state-store.js";
import { SAY_NOTICE_HANDOFF_MS, SayNoticeHandoff } from "../../src/http/say-notice-handoff.js";

const IDLE: BridgeState = {
  call: { phase: "idle", media: null, placement: null },
  muted: false,
  session: null,
  agent: { requests: [], lastEnded: null },
  permission: null,
  remoteLink: null,
  features: { remoteLinks: false, voice: { missing: [] } },
};
const bound = (id: string): BridgeState => ({ ...IDLE,
  session: { id, label: "fixture", agent: { name: "claude-code", via: "hooks" }, cwd: "/repo" } as unknown as BridgeState["session"] });

let store: BridgeStateStore;
let handoff: SayNoticeHandoff;
beforeEach(() => {
  vi.useFakeTimers();
  store = new BridgeStateStore(bound("me"), "run-1");
  handoff = new SayNoticeHandoff(store);
});
afterEach(() => { handoff.close(); vi.useRealTimers(); });

describe("SayNoticeHandoff", () => {
  it("reports whether a notice was issued for the bound session", () => {
    expect(handoff.publish({ sessionId: "me", text: "A" }, "no-live-call")).toBe(true);
    expect(handoff.publish({ sessionId: "other", text: "B" }, "no-live-call")).toBe(false);
  });
  it("hands a notice to the bound session exactly once", () => {
    handoff.publish({ sessionId: "me", text: "Hello." }, "sent");
    expect(handoff.take("me")).toEqual([{ sessionId: "me", text: "Hello.", outcome: "sent" }]);
    expect(handoff.take("me")).toEqual([]);
  });
  // After one failed poll the plugin waits its idle period, then polls again; the window must reach
  // that poll or a reply made just after the failure is lost. The plugin's constants are read from
  // its source so the relation cannot drift apart unnoticed.
  it("covers the plugin's backoff after a failed poll plus one bound poll period", async () => {
    const source = await readFile(fileURLToPath(new URL("../../../../agent-plugins/agentvox/hooks/register.tsx", import.meta.url)), "utf8");
    const idle = Number(/const IDLE_POLL_MS = (\d+);/.exec(source)?.[1]);
    const bound = Number(/const BOUND_POLL_MS = (\d+);/.exec(source)?.[1]);
    expect(idle).toBeGreaterThan(0);
    expect(bound).toBeGreaterThan(0);
    expect(SAY_NOTICE_HANDOFF_MS).toBeGreaterThanOrEqual(idle + bound);
  });
  it("does not keep a process alive for an uncollected notice", () => {
    const timers = vi.spyOn(globalThis, "setTimeout");
    handoff.publish({ sessionId: "me", text: "Unref." }, "sent");
    const timer = timers.mock.results.at(-1)?.value as { hasRef(): boolean };
    expect(timer.hasRef()).toBe(false);
    timers.mockRestore();
  });
  it("keeps a notice at 5,999 ms and drops an uncollected notice at 6,000 ms", () => {
    handoff.publish({ sessionId: "me", text: "Late." }, "no-live-call");
    vi.advanceTimersByTime(5999);
    expect(handoff.take("me")).toHaveLength(1);
    handoff.publish({ sessionId: "me", text: "Later." }, "sent");
    vi.advanceTimersByTime(6000);
    expect(handoff.take("me")).toEqual([]);
  });
  it("keeps exactly the newest eight of ten notices in order", () => {
    for (let i = 0; i < 10; i += 1) handoff.publish({ sessionId: "me", text: `n${String(i)}` }, "sent");
    const texts = handoff.take("me").map((n) => n.text);
    expect(texts).toEqual(["n2", "n3", "n4", "n5", "n6", "n7", "n8", "n9"]);
  });
  it("keeps only the first 4,096 UTF-16 units of oversized text", () => {
    // The emoji uses two UTF-16 units, so a code-point limit would also keep the trailing character.
    const prefix = "x".repeat(4094) + "🙂";
    handoff.publish({ sessionId: "me", text: prefix + "y" }, "sent");
    expect(handoff.take("me")[0]?.text).toBe(prefix);
  });
  it.each([["another session", "other"], ["no session", null], ["an empty id", ""]])("never holds a notice from %s", (_label, sessionId) => {
    handoff.publish({ sessionId, text: "Not mine." }, "sent");
    expect(handoff.take("me")).toEqual([]);
    expect(handoff.take("other")).toEqual([]);
  });
  it.each(["other", ""])("gives another session (%j) nothing and does not consume the bound session's notice", (caller) => {
    handoff.publish({ sessionId: "me", text: "Mine." }, "sent");
    expect(handoff.take(caller)).toEqual([]);
    expect(handoff.take("me")).toHaveLength(1);
  });
  it("forgets everything when the bridge rebinds, even to the same session", () => {
    handoff.publish({ sessionId: "me", text: "Before." }, "sent");
    handoff.clear();
    expect(handoff.take("me")).toEqual([]);
  });
  it("forgets everything when the session is unbound or replaced", () => {
    handoff.publish({ sessionId: "me", text: "Before unbind." }, "sent");
    store.set(IDLE);
    expect(handoff.take("me")).toEqual([]);
    store.set(bound("me"));
    handoff.publish({ sessionId: "me", text: "Before replace." }, "sent");
    store.set(bound("you"));
    expect(handoff.take("me")).toEqual([]);
    expect(handoff.take("you")).toEqual([]);
  });
  it("holds nothing after shutdown", () => {
    handoff.publish({ sessionId: "me", text: "Before close." }, "sent");
    handoff.close();
    expect(handoff.take("me")).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
