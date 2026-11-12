/**
 * Tests whether GPT-Live can state the substance of a scripted request immediately before it
 * delegates. Spoken restatement is a probe channel, not a product design choice. This scenario
 * contains no words from real calls. A missing restatement is not evidence of a mismatch.
 */
import type { Scenario } from "../harness/scenario.js";

/** A deliberately small task with two independently observable requested facts. */
const REQUEST = "Ask Claude what branch this checkout is on and what the latest commit subject is.";

/** Whether the spoken probe preserves both facts without asking to modify either. */
export function matchesBrief(text: string): boolean {
  return /branch/iu.test(text) && /commit/iu.test(text) && /(?:subject|message)/iu.test(text) && !/\b(?:change|delete|create|switch)\b/iu.test(text);
}

const scenario: Scenario = {
  name: "handoff-brief",
  summary: "The voice model restates the requested facts before delegating a scripted request.",
  tiers: ["B"],
  utterance: REQUEST,
  voiceInstructions: "For this experiment only, immediately before every SpawnThinking, speak one short sentence restating exactly what you are handing to Claude, then delegate. Do not add facts or actions.",
  say: "mcp",
  caller: "companion-page",
  allowedTools: ["Bash(git branch:*)", "Bash(git log:*)", "mcp__vox__say"],
  timeoutMs: 150_000,
  async run(ctx) {
    await ctx.startCall();
    const delegation = await ctx.waitForEvent("handoff", (event) => event.kind === "request.handed-over", 60_000).catch(() => null);
    if (delegation === null) {
      ctx.noVerdict("a handoff was reached", "not exercised", "no handoff observed");
    } else {
      const marker = ctx.bridge.events.find((event) => event.kind === "request.delegation-timing" && event.request === delegation.request);
      const spoken = ctx.bridge.events.filter((event) => event.kind === "voice.said" && event.seq < (marker?.seq ?? delegation.seq));
      const matching = spoken.filter((event) => {
        const data = event.data;
        return typeof data === "object" && data !== null && "text" in data && typeof data.text === "string" && matchesBrief(data.text);
      });
      ctx.check("a preceding restatement captures both requested facts", matching.length > 0, `${String(spoken.length)} voice events before handoff; ${String(matching.length)} matched`);
    }
    await ctx.hangUp();
  },
};

export default scenario;
