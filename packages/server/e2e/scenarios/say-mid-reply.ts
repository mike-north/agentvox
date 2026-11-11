/**
 * A question about the real voice model, from the permission request that cut a reply off on a
 * real call: does a second `say` (a commentary alone, with no instructions append) landing
 * while a reply is being spoken cut that reply short too? The permission request sends a
 * commentary and two instructions appends together, so this separates the commentary's part.
 *
 * Tier B only: what the model does with a commentary mid-speech is the question. The scenario
 * records whether the first reply was spoken to its end, and whether the second was spoken.
 *
 * @see https://developers.openai.com/api/docs/guides/live-delegation ("Send progress and results")
 */
import type { LoggedEvent } from "../../src/observability/events.js";
import type { Scenario } from "../harness/scenario.js";

const REQUEST =
  "Ask Claude in the terminal to do this, not you: Claude calls say twice in a row. The first say is one sentence on what a status line is, then a count from one to fifteen in words. Then Claude runs sleep 4, then a second say with only the words: and that is the second reply.";

const FIRST_END = /\bfifteen\b/iu;
const SECOND = /\bsecond reply\b/iu;

function textOf(e: LoggedEvent): string {
  const text = (e.data as { text?: unknown }).text;
  return typeof text === "string" ? text : e.msg;
}

function at(e: LoggedEvent): number {
  return Date.parse(e.ts);
}

const scenario: Scenario = {
  name: "say-mid-reply",
  summary: "Records whether a second reply landing while the first is spoken cuts the first short (the real model's behavior).",
  tiers: ["B"],
  utterance: REQUEST,
  say: "mcp",
  caller: "companion-page",
  // The `sleep` lands the second reply about as far into the first as the permission request was on the call.
  allowedTools: ["mcp__vox__say", "Bash(sleep:*)"],
  timeoutMs: 200_000,
  async run(ctx) {
    await ctx.startCall();
    const a = (await ctx.waitForEvent("the model to delegate", (e) => e.kind === "request.handed-over", 45_000)).request ?? "";
    const isReply = (e: LoggedEvent): boolean => e.kind === "voice.command.sent" && e.request === a && (e.data as { kind?: unknown }).kind === "commentary";
    const first = await ctx.waitForEvent("the first reply sent", isReply, 60_000);
    const second = await ctx.waitForEvent("the second reply sent", (e) => isReply(e) && e !== first, 30_000).catch(() => null);
    ctx.check("a second reply was sent after the first", second !== null, second === null ? "only one commentary for the request" : `${String(at(second) - at(first))} ms after the first`);
    await ctx.waitForEvent("the second reply spoken", (e) => e.kind === "voice.said" && SECOND.test(textOf(e)), 40_000).catch(() => null);
    await new Promise((r) => setTimeout(r, 3_000));
    const said = ctx.bridge.events.filter((e) => e.kind === "voice.said" && at(e) >= at(first));
    const spokeBeforeSecond = second !== null && said.some((e) => at(e) <= at(second));
    const firstEnd = said.find((e) => FIRST_END.test(textOf(e)));
    const secondSaid = said.find((e) => SECOND.test(textOf(e)));
    ctx.note(`the model's speech from the first reply's arrival: ${said.map((e) => `+${String(at(e) - at(first))} ms "${textOf(e)}"`).join(" ") || "nothing"}`);
    ctx.check("the second reply landed while the first was being spoken (the situation under test)", spokeBeforeSecond, spokeBeforeSecond ? "speech had begun before the second commentary" : "both were queued before speech began");
    ctx.note(`the first reply's end was ${firstEnd === undefined ? "never spoken: cut" : "spoken"}; the second reply was ${secondSaid === undefined ? "not spoken" : "spoken"}`);
    await ctx.hangUp();
  },
};

export default scenario;
