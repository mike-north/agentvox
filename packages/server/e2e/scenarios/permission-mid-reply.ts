/**
 * Bug: a permission request landing mid-reply cut the reply off, and the rest was never spoken.
 * On a real call Claude's `say` (an explanation, then a count) was being spoken when Claude
 * Code asked to run a command; the bridge sent the voice model the permission question at once,
 * the model stopped mid-sentence to ask it, the user answered, and the count never came. The
 * opening sentences carried enough of the reply's words that the bridge took it as heard.
 *
 * The requirement, in both tiers: once the permission is answered, the user has heard the reply to
 * its end. The permission is answered in the terminal, as it was on that call. In Tier A, also:
 * the end comes before Claude's follow-up reply, and a reply heard whole is not offered again.
 *
 * Tier A plays the model as that call showed it (`harness/reply-speech.ts`: a permission question
 * arriving mid-speech takes the floor) and records what the bridge sent when
 * (`harness/permission-reply.ts`). Tier B runs the real model and records whether the reply was
 * cut and whether its end was ever spoken. `permission-after-pause` is the same call with the
 * model pausing part-way, so the question does cut the reply and it must come back.
 *
 * @see https://developers.openai.com/api/docs/guides/live-delegation ("Send progress and results")
 * @see https://developers.openai.com/api/docs/guides/live-conversations
 */
import type { LoggedEvent } from "../../src/observability/events.js";
import { answerInTerminal, at, LAST_WORD, permissionMidReply, timeline } from "../harness/permission-reply.js";
import type { Scenario, ScenarioContext } from "../harness/scenario.js";

/**
 * What the user asks for: one reply long enough for a permission request to land in it, the
 * command that asks for the permission, and a second reply after it. The second is asked for by
 * name: told "a single say", Claude may report the command in the terminal only.
 */
export const REQUEST =
  "Ask Claude in the terminal to do this: in one say, give one sentence on what a permission prompt is, then count from one to fifteen in words. Right after that say, run sleep 4, then run the shell command touch permission-check.txt, and then send a second say telling me it is done.";

function textOf(e: LoggedEvent): string {
  const text = (e.data as { text?: unknown }).text;
  return typeof text === "string" ? text : e.msg;
}

/** Tier B: the real model speaks the reply while the permission request arrives. */
async function live(ctx: ScenarioContext): Promise<void> {
  const a = (await ctx.waitForEvent("the model to delegate", (e) => e.kind === "request.handed-over", 45_000)).request ?? "";
  const sent = await ctx.waitForEvent("the reply sent to the model", (e) => e.kind === "voice.command.sent" && e.request === a && (e.data as { kind?: unknown }).kind === "commentary", 60_000);
  const held = await ctx.waitForEvent("the permission request", (e) => e.kind === "permission.held", 45_000);
  const saidBefore = ctx.bridge.events.filter((e) => e.kind === "voice.said" && at(e) >= at(sent) && at(e) <= at(held)).map(textOf);
  ctx.note(`spoken between the reply's arrival and the permission request: ${saidBefore.map((t) => `"${t}"`).join(" ") || "nothing"}`);
  // The question goes to the model; give it time to ask, as the user had on the call.
  const asked = await ctx.waitForEvent("the permission question sent", (e) => e.kind === "voice.command.sent" && e.msg.includes("Claude wants to"), 30_000).catch(() => null);
  if (asked !== null) await ctx.waitForEvent("the model asking", (e) => e.kind === "voice.said" && at(e) > at(asked), 15_000).catch(() => null);
  await answerInTerminal(ctx);
  const end = await ctx.waitForEvent("the reply's end spoken", (e) => e.kind === "voice.said" && at(e) >= at(sent) && LAST_WORD.test(textOf(e)), 30_000).catch(() => null);
  const said = ctx.bridge.events.filter((e) => e.kind === "voice.said" && at(e) >= at(sent)).map((e) => `+${String(at(e) - at(sent))} ms "${textOf(e)}"`);
  ctx.note(`the model's speech from the reply's arrival: ${said.join(" ") || "nothing"}`);
  const cut = saidBefore.length > 0 && !saidBefore.some((t) => LAST_WORD.test(t)) && (end === null || at(end) > at(held));
  ctx.note(`the reply was ${cut ? "cut by the permission request" : "not cut"}; its end was ${end === null ? "never spoken" : `spoken ${at(end) > at(held) ? "after" : "before"} the permission request`}`);
  ctx.check("the user heard the reply to its end", end !== null, end === null ? "no voice.said with the count's last word within 30 s of the answer" : `"${textOf(end)}" at ${end.ts}`);
  ctx.note(`what the bridge sent when: ${timeline(ctx, at(sent))}`);
}

const scenario: Scenario = {
  name: "permission-mid-reply",
  summary: "A permission request that arrives while a reply is being spoken does not cost the user the rest of the reply.",
  tiers: ["A", "B"],
  utterance: REQUEST,
  say: "mcp",
  caller: "companion-page",
  // `touch` is left out, so Claude Code asks for it while the reply is spoken. The `sleep` puts the
  // request about as far into the reply as on the call (4 s), past its first sentence.
  allowedTools: ["mcp__vox__say", "Bash(sleep:*)"],
  timeoutMs: 240_000,
  async run(ctx) {
    await ctx.startCall();
    if (ctx.standIn !== null) await permissionMidReply(ctx, REQUEST, { expectCut: false });
    else await live(ctx);
    await ctx.hangUp();
  },
};

export default scenario;
