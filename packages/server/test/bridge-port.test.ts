/**
 * Tests for how a `vox` client reads `VOX_PORT`: only an unset variable is the default port (an empty one is refused), a value of
 * only decimal digits from 1 to 65535 names that port, and anything else is refused with a message
 * that says what is wrong, never silently replaced by the default (which may be a live call).
 * The cases are the shared table that the shell entry points are tested against too.
 */
import { describe, expect, it } from "vitest";
import { bridgePortFromEnv, InvalidPortError, parseBridgePort } from "../src/bridge-port.js";
import { INVALID_PORT_CASES, PORT_REFUSALS, VALID_PORT_CASES } from "./vox-port-cases.js";

const env = (value: string | undefined): NodeJS.ProcessEnv => (value === undefined ? {} : { VOX_PORT: value });

describe("parseBridgePort", () => {
  it.each(VALID_PORT_CASES)("reads $value as port $port", ({ value, port }) => {
    expect(parseBridgePort(value)).toEqual({ ok: true, port });
  });

  // Regression: a set but invalid value used to fall back to the default port, so a reply meant
  // for another bridge could be sent into the default one, which may be carrying a live call.
  it.each(INVALID_PORT_CASES)("refuses $value ($problem)", ({ value, problem }) => {
    expect(parseBridgePort(value)).toEqual({ ok: false, message: PORT_REFUSALS[problem] });
  });
});

describe("bridgePortFromEnv", () => {
  it.each(VALID_PORT_CASES)("returns port $port for $value", ({ value, port }) => {
    expect(bridgePortFromEnv(env(value))).toBe(port);
  });

  it.each(INVALID_PORT_CASES)("throws the refusal for $value", ({ value, problem }) => {
    expect(() => bridgePortFromEnv(env(value))).toThrow(new InvalidPortError(PORT_REFUSALS[problem]));
  });
});
