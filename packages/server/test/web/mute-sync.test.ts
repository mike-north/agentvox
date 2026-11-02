/**
 * Tests for how the page's microphone mute follows the call's mute state reported by the bridge:
 * a terminal change is applied, a page's own change is not undone by a status that left the
 * bridge before the change reached it, and a lost report stops outranking the bridge after
 * {@link MUTE_SETTLE_MS}.
 */
import { describe, expect, it } from "vitest";
import { MUTE_SETTLE_MS, MuteSync } from "../../src/web/mute-sync.js";

const T0 = 1_700_000_000_000;

describe("MuteSync", () => {
  it("applies a mute pressed at the terminal", () => {
    const sync = new MuteSync();
    expect(sync.remote(true, false, T0)).toBe(true);
    expect(sync.remote(false, true, T0)).toBe(false);
  });

  it("changes nothing when the bridge already agrees with the page", () => {
    const sync = new MuteSync();
    expect(sync.remote(false, false, T0)).toBeNull();
    expect(sync.remote(true, true, T0)).toBeNull();
  });

  it("keeps a mute pressed on the page against a status that still says unmuted", () => {
    const sync = new MuteSync();
    sync.local(true, T0);
    expect(sync.remote(false, true, T0 + 100)).toBeNull();
    expect(sync.remote(false, true, T0 + MUTE_SETTLE_MS - 1)).toBeNull();
  });

  it("follows the bridge again once it has agreed with the page's change", () => {
    const sync = new MuteSync();
    sync.local(true, T0);
    expect(sync.remote(true, true, T0 + 500)).toBeNull();
    // A later unmute at the terminal is applied at once.
    expect(sync.remote(false, true, T0 + 600)).toBe(false);
  });

  it("lets the bridge's word stand once a lost report has settled", () => {
    const sync = new MuteSync();
    sync.local(true, T0);
    expect(sync.remote(false, true, T0 + MUTE_SETTLE_MS)).toBe(false);
  });

  it("forgets a pending change when a new call starts", () => {
    const sync = new MuteSync();
    sync.local(true, T0);
    sync.reset();
    expect(sync.remote(false, true, T0 + 1)).toBe(false);
  });
});
