/**
 * Bug: the last word of an utterance landed at the start of the next request.
 *
 * GPT-Live can create a delegation inside the user's final word ("…per call | basis?"): the
 * delegation's `offset_ms` falls before that word's fragment starts, and the fragment, which
 * describes audio not yet spoken when the delegation was created, arrives after the delegation
 * event. Transcript "delivery can be uneven" (Live conversations guide), so a second shape follows:
 * a fragment that starts before the cut but arrives after it. The stand-in scripts both, in that
 * event order, and the scenario checks the words land in their own request and none is lost.
 *
 * Tier A only: the stand-in places the delegation and the fragments. Whether and how often the
 * real model delegates inside a word is measured by the request telemetry
 * (`request.settled`, `request.late-speech`) on real calls.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations
 * @see https://developers.openai.com/api/docs/guides/live-delegation
 */
import type { LoggedEvent } from "../../src/observability/events.js";
import { describeLags, finalWordLags } from "../harness/run-checks.js";
import type { Scenario, ScenarioContext } from "../harness/scenario.js";

/** The user's words of a handed-over request, as the event's message quotes them (≤ 80 chars). */
function quoted(event: LoggedEvent): string {
  return /"(.*)"; waiting/u.exec(event.msg)?.[1] ?? "";
}

async function handedOver(ctx: ScenarioContext, id: string): Promise<string> {
  return quoted(await ctx.waitForEvent(`request ${id} handed over`, (e) => e.kind === "request.handed-over" && e.request === id));
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const scenario: Scenario = {
  name: "late-final-word",
  summary: "A request's final word arrives after the delegation, and a word arrives after its cut: each lands in its own request and none is lost.",
  tiers: ["A"],
  utterance: "Is that a one-time thing, or per call basis?",
  say: "mcp",
  caller: "companion-page",
  allowedTools: ["mcp__vox__say"],
  timeoutMs: 150_000,
  async run(ctx) {
    const standIn = ctx.standIn;
    if (standIn === null) throw new Error("late-final-word runs in Tier A only");
    await ctx.startCall();
    await standIn.waitForSpeech(50, 30_000);

    // First request: the model delegates 100 ms before the final word starts.
    const t0 = standIn.nowMs();
    standIn.userFragment("Is that a one-time thing,", t0 - 2600, t0 - 1500);
    standIn.userFragment(" or per call", t0 - 1400, t0 - 200);
    const first = standIn.delegate(t0 - 100);
    await pause(350);
    standIn.userFragment(" basis?", t0 - 50, t0 + 300);
    await pause(300);
    standIn.voiceFragment("I'll check.", t0 + 700, t0 + 1300);
    const firstWords = await handedOver(ctx, first);
    ctx.check("the first request ends with its final word", firstWords.endsWith("per call basis?"), `${first}: "${firstWords}"`);

    // Second request: a fragment that starts before the cut arrives after it.
    await pause(4000);
    const t1 = standIn.nowMs();
    standIn.userFragment("And keep it", t1 - 1500, t1 - 900);
    const second = standIn.delegate(t1 - 100);
    await pause(2500); // past any settle the bridge does for this delegation
    standIn.userFragment(" short.", t1 - 800, t1 - 300);
    const secondWords = await handedOver(ctx, second);
    ctx.check("the second request does not start with the first one's last word", !secondWords.startsWith("basis"), `${second}: "${secondWords}"`);

    // Third request: new words, so whatever the second missed must surface by now.
    await pause(2000);
    const t2 = standIn.nowMs();
    standIn.userFragment("Thanks.", t2 - 800, t2 - 300);
    const third = standIn.delegate(t2 - 100);
    const thirdWords = await handedOver(ctx, third);
    const all = [firstWords, secondWords, thirdWords].join(" ");
    ctx.check("no word the user said was dropped from every request", all.includes("short."), `requests: "${firstWords}" | "${secondWords}" | "${thirdWords}"`);
    ctx.note(describeLags(finalWordLags(ctx.bridge.events)));
    const late = ctx.bridge.events.filter((e) => e.kind === "request.late-speech");
    ctx.note(`late speech: ${late.map((e) => `${e.request ?? "?"} ${JSON.stringify(e.data)}`).join("; ") || "none"}`);
    const settled = ctx.bridge.events.filter((e) => e.kind === "request.settled");
    ctx.note(`settled: ${settled.map((e) => `${e.request ?? "?"} ${JSON.stringify(e.data)}`).join("; ") || "none"}`);
    await ctx.hangUp();
  },
};

export default scenario;
