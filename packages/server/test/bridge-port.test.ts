/**
 * Tests for how a `vox` client reads `VOX_PORT`: only a value made entirely of decimal digits from
 * 1 to 65535 names a port; anything else is the default, so a value cannot carry a host, a path or
 * a sign into the URL the client calls. `bin/vox` and the plugin's `start-bridge.sh` apply the same
 * rule in bash.
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_PORT } from "../src/config.js";
import { bridgePortFromEnv } from "../src/bridge-port.js";

const port = (value: string | undefined): number =>
  bridgePortFromEnv(value === undefined ? {} : { VOX_PORT: value });

describe("bridgePortFromEnv", () => {
  it("uses a port written as digits", () => {
    expect(port("8080")).toBe(8080);
    expect(port("1")).toBe(1);
    expect(port("65535")).toBe(65535);
  });

  it("reads leading zeros as decimal", () => {
    expect(port("08080")).toBe(8080);
    expect(port("007331")).toBe(7331);
    // The shell entry points drop leading zeros before their length check, so these name the same
    // ports on every surface.
    expect(port("008080")).toBe(8080);
    expect(port("000001")).toBe(1);
    expect(port("0000000080")).toBe(80);
  });

  it("falls back to the default when unset or empty", () => {
    expect(port(undefined)).toBe(DEFAULT_PORT);
    expect(port("")).toBe(DEFAULT_PORT);
  });

  it("falls back to the default outside 1 to 65535", () => {
    for (const value of ["0", "00", "65536", "99999", "100000000000000000000"])
      expect(port(value)).toBe(DEFAULT_PORT);
  });

  // Regression: parseInt read the leading digits and ignored the rest, so a value could carry a
  // host or a path into the URL, or a sign or space that the shell scripts reject.
  it.each([
    "7331@localhost:9/x",
    "+8080",
    " 8080",
    "8080 ",
    "8080abc",
    "-1",
    "80.5",
    "0x1f90",
    "1e3",
    "８０８０",
  ])("falls back to the default for %j", (value) => {
    expect(port(value)).toBe(DEFAULT_PORT);
  });
});
