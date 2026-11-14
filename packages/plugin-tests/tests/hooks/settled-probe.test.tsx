/** The scratch probe accepts the host interface used by the plugin. */
import type { EngineInterface } from "claude-code";
import { expect, test } from "claude-code/testing";
import { startSettledProbe } from "./settled-probe";

/** Assignment keeps the probe's host boundary compatible with the engine declaration. */
const acceptsEngine: (host: EngineInterface, queueDir: string) => unknown = startSettledProbe;

test("exports a probe that accepts the host interface", () => {
  expect(typeof acceptsEngine).toBe("function");
});
