/**
 * A call's microphone is lost mid-call, with no other input to move to: the page reports it to the
 * bridge once, the bridge gives the voice model one commentary carrying the note, and the model's
 * line is the shared phrase.
 *
 * Unit tests cover the report, the router and the note; none covers the companion page's wiring in
 * `main.ts` that creates the call's report and feeds it the follower's problems. This scenario does,
 * in a real page: the fake capture track ends after the call is live and the browser lists no input,
 * so the loss can only be told by that wiring. The stand-in answers the note with the line the note
 * asks for, the way the real model's instructions say; the judgement is `lostMicrophoneChecks`.
 *
 * Tier A only: the question is the bridge and page wiring, not the real model's wording.
 *
 * @see https://w3c.github.io/mediacapture-main/#event-mediastreamtrack-ended
 */
import { deviceTrapScript, LOSE_MICROPHONE_EXPRESSION, lostMicrophoneChecks, loadMicrophoneNotePhrases, lossNotes, READ_REPORT_FRAMES_EXPRESSION, reportedLostValues, spokenLineIn, type LossMoment } from "../harness/lost-microphone.js";
import type { Scenario, ScenarioContext } from "../harness/scenario.js";

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** How long the run keeps watching after the note, so a repeat report or note would show. */
const QUIET_AFTER_NOTE_MS = 4_000;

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
      const phrases = await loadMicrophoneNotePhrases(ctx.checkout);
      await ctx.chrome.waitUntil("the Start call button", "!document.getElementById('start').hidden");
      await ctx.chrome.page.evaluate(deviceTrapScript(moment));
      await ctx.startCall();
      if (moment === "mid-call") {
        await standIn.waitForSpeech(50, 30_000);
        await ctx.chrome.page.evaluate(LOSE_MICROPHONE_EXPRESSION);
      }
      const note = await standIn
        .waitFor("the lost-microphone note", () => lossNotes(standIn.record.commands, phrases)[0], 20_000)
        .catch(() => null);
      const line = note === null ? null : spokenLineIn(note.content ?? "");
      if (line !== null) standIn.voiceSays(line);
      await pause(QUIET_AFTER_NOTE_MS);
      const sent = reportedLostValues(await ctx.chrome.page.evaluate(READ_REPORT_FRAMES_EXPRESSION));
      for (const c of lostMicrophoneChecks({ events: ctx.bridge.events, commands: standIn.record.commands, phrases, spoken: line, sent })) ctx.check(c.name, c.ok, c.evidence);
      await ctx.hangUp();
    },
  };
}

export default [
  lostMicrophoneScenario("lost-microphone", "mid-call", "A microphone lost mid-call, with no other input, is reported once and the voice model is told once, saying the shared line."),
  lostMicrophoneScenario("lost-microphone-at-start", "at-start", "A microphone already lost when the call goes live is reported once and the voice model is told once, saying the shared line."),
];
