/** Exercises the local disconnect cue and visible alert with real browser media. */
import { deviceTrapScript, LOSE_MICROPHONE_EXPRESSION, lostMicrophoneChecks, READ_REPORT_FRAMES_EXPRESSION, reportedLostValues, type LossMoment } from "../harness/lost-microphone.js";
import type { Scenario, ScenarioContext } from "../harness/scenario.js";

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** How long the run keeps watching after the loss, so a repeat report or cue would show. */
const QUIET_AFTER_LOSS_MS = 4_000;

/** A scenario in which the microphone is lost at `moment`. */
export function lostMicrophoneScenario(name: string, moment: LossMoment, summary: string): Scenario {
  return {
    name,
    summary,
    tiers: ["A"],
    utterance: "Hello, can you hear me?",
    say: "mcp",
    caller: "companion-page",
    allowedTools: ["mcp__vox__say"],
    timeoutMs: 120_000,
    async run(ctx: ScenarioContext) {
      const standIn = ctx.standIn;
      if (standIn === null) throw new Error(`${name} runs in Tier A only`);
      await ctx.chrome.waitUntil("the Start call button", "!document.getElementById('start').hidden");
      await ctx.chrome.page.evaluate(deviceTrapScript(moment));
      await ctx.startCall();
      if (moment === "mid-call") {
        await standIn.waitForSpeech(50, 30_000);
        await ctx.chrome.page.evaluate(LOSE_MICROPHONE_EXPRESSION);
      }
      await ctx.chrome.waitUntil("the visible microphone alert", "!document.getElementById('microphone-alert')?.hidden").catch(() => undefined);
      await pause(QUIET_AFTER_LOSS_MS);
      const sent = reportedLostValues(await ctx.chrome.page.evaluate(READ_REPORT_FRAMES_EXPRESSION));
      const visible = await ctx.chrome.page.evaluate("document.getElementById('microphone-alert')?.checkVisibility() === true") === true;
      const observed = await ctx.chrome.page.evaluate("window.__cueFrequencies ?? []");
      const tones = Array.isArray(observed) ? observed.filter((value: unknown): value is number => typeof value === "number") : [];
      for (const check of lostMicrophoneChecks({ events: ctx.bridge.events, commands: standIn.record.commands, visible, tones, sent })) {
        ctx.check(check.name, check.ok, check.evidence);
      }
      await ctx.hangUp();
    },
  };
}

export default [
  lostMicrophoneScenario("lost-microphone", "mid-call", "A microphone lost mid-call, with no other input, is reported once and the page warns once with a visual alert and a tone."),
  lostMicrophoneScenario("lost-microphone-at-start", "at-start", "A microphone already lost when the call goes live is reported once and the page warns once with a visual alert and a tone."),
];
