/**
 * Tests for the voice data contract: the commands the bridge sends the GPT-Live session over its
 * sideband connection.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations
 */
import { describe, expect, expectTypeOf, it } from "vitest";
import type { z } from "zod";
import { voiceCommandSchema, type VoiceCommand } from "../src/index.js";

describe("voiceCommandSchema", () => {
  it("describes exactly the VoiceCommand type", () => {
    expectTypeOf<z.output<typeof voiceCommandSchema>>().toExtend<VoiceCommand>();
    expectTypeOf<VoiceCommand>().toExtend<z.output<typeof voiceCommandSchema>>();
  });

  it.each(["thinking", "commentary", "instructions"] as const)("accepts a %s command, with or without a delegation", (kind) => {
    expect(voiceCommandSchema.parse({ kind, content: "c", delegationId: "d-1" })).toEqual({ kind, content: "c", delegationId: "d-1" });
    expect(voiceCommandSchema.parse({ kind, content: "c", delegationId: null })).toEqual({ kind, content: "c", delegationId: null });
  });

  it("rejects an unknown kind, and a command that does not say whether it belongs to a delegation", () => {
    expect(voiceCommandSchema.safeParse({ kind: "speak", content: "c", delegationId: null }).success).toBe(false);
    expect(voiceCommandSchema.safeParse({ kind: "thinking", content: "c" }).success).toBe(false);
  });
});
