/**
 * Tests for the bridge's private socket address, which the bridge and every terminal caller share.
 *
 * @see ../../../docs/superpowers/specs/2026-11-09-local-trust.md (Part 1, "Files and permissions")
 */
import { describe, expect, it } from "vitest";
import { BRIDGE_RUN_DIR, bridgeSocketPath } from "../src/index.js";

describe("bridgeSocketPath", () => {
  it("names <home>/.agentvox/run/<port>.sock", () => {
    expect(bridgeSocketPath("/Users/ada", 7331)).toBe("/Users/ada/.agentvox/run/7331.sock");
    expect(BRIDGE_RUN_DIR).toBe(".agentvox/run");
  });

  it("names the socket after the port, so another port is another bridge", () => {
    expect(bridgeSocketPath("/home/ada", 7483)).toBe("/home/ada/.agentvox/run/7483.sock");
  });

  it("drops a trailing slash on the home directory", () => {
    expect(bridgeSocketPath("/home/ada/", 7331)).toBe("/home/ada/.agentvox/run/7331.sock");
  });

  it("refuses anything that is not a TCP port, so the port cannot reshape the path", () => {
    for (const port of [0, -1, 65536, 7331.5, Number.NaN]) {
      expect(() => bridgeSocketPath("/home/ada", port)).toThrow(RangeError);
    }
  });

  it("accepts the ends of the port range", () => {
    expect(bridgeSocketPath("/h", 1)).toBe("/h/.agentvox/run/1.sock");
    expect(bridgeSocketPath("/h", 65535)).toBe("/h/.agentvox/run/65535.sock");
  });
});
