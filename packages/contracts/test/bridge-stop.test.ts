/**
 * The stop answer's count of unconfirmed held replies, across versions: `vox` and the bridge it
 * stops can come from different releases, and each side rejects fields it does not know.
 *
 * @see https://github.com/mike-north/agentvox/issues/321
 */
import { describe, expect, it } from "vitest";
import { stopBridgeResponseSchema } from "../src/index.js";

const stopping = (unconfirmed: object) => ({ ok: true, outcome: "stopping", unconfirmed });

describe("stopBridgeResponseSchema", () => {
  it("accepts an older bridge's answer, which has no replies", () => {
    expect(stopBridgeResponseSchema.parse(stopping({ notice: true, refusals: 2 }))).toEqual(stopping({ notice: true, refusals: 2 }));
  });

  it("carries the number of replies the caller may not have heard", () => {
    expect(stopBridgeResponseSchema.parse(stopping({ notice: false, refusals: 0, replies: 1 }))).toEqual(stopping({ notice: false, refusals: 0, replies: 1 }));
  });

  it.each([0, -1, 1.5, "1", undefined])("rejects replies: %s, which an answer leaves out or never holds", (replies) => {
    expect(stopBridgeResponseSchema.safeParse(stopping({ notice: false, refusals: 0, replies })).success).toBe(false);
  });
});
