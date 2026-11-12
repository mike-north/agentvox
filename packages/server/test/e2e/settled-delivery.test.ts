/** Synthetic assertions for the delivery probe's framing and scratch-plugin boundary. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import scenarios from "../../e2e/scenarios/settled-delivery.js";
import { actSignal, contextRow, elapsedDelivery, patchScratchPlugin, tokensPerMinute } from "../../e2e/harness/settled-delivery.js";

describe("settled exchange delivery", () => {
  it("does not log transcript text in either comparison arm", () => {
    expect(scenarios.every((scenario) => scenario.logTranscript === false)).toBe(true);
  });
  it("measures delivery from a speech-end event and rejects reversed clocks", () => {
    expect(elapsedDelivery({ kind: "speech-end", at: 100 }, { kind: "delivered", at: 275 })).toBe(175);
    expect(() => elapsedDelivery({ kind: "speech-end", at: 100 }, { kind: "delivered", at: 99 })).toThrow();
  });
  it("converts counted input tokens using only observed speech duration", () => {
    expect(tokensPerMinute(30, 20_000)).toBe(90);
    expect(() => tokensPerMinute(30, 0)).toThrow();
  });
  it("frames transcript lines as context and withholds any request to act", () => {
    const row = contextRow(2, ['The user: "Check the branch."', 'Voice agent: "I can help."']);
    expect(row).toContain("[agentvox · context 2]");
    expect(row).toContain('The user: "Check the branch."');
    expect(row).toContain('Voice agent: "I can help."');
    expect(row).toMatch(/do not act/i);
  });
  it("keeps the request identity and reply instructions while removing quoted speech from the act signal", () => {
    const original = '[agentvox · request r1] Spoken request from the user:\n"Check the branch."\nReply for voice with say.\nReply token for this call: example.';
    const signal = actSignal(original, 2);
    expect(signal).toContain("context sequence 2");
    expect(signal).toContain('[agentvox · request r1]');
    expect(signal).toContain('Reply for voice with say.');
    expect(signal).toContain('Reply token for this call: example.');
    expect(signal).not.toContain('Check the branch.');
    expect(signal).toMatch(/act/i);
  });
  it("adds the scratch-only row reader and replaces the request sent to the session", () => {
    const source = readFileSync(new URL("../../../../agent-plugins/vox/hooks/register.tsx", import.meta.url), "utf8");
    const patched = patchScratchPlugin(source, "/tmp/synthetic");
    expect(patched).toContain('"/tmp/synthetic" + "/row-"');
    expect(patched).toContain('$.session.append(');
    expect(patched).toContain('context sequence');
    expect(patched.indexOf("probeNext += 1;")).toBeLessThan(patched.indexOf('await $.process.run(["touch"'));
    expect(patched).toContain('$.model.complete(');
    expect(patched).toContain('cache_read_input_tokens');
    expect(patched).not.toContain('$.prompt.submit({ text: request.text, asUser: true })');
  });
  it("refuses to patch an unknown plugin shape", () => {
    expect(() => patchScratchPlugin('unexpected', '/tmp/synthetic')).toThrow();
  });
});
