/**
 * A permission request that arrives while a reply is being spoken, with the model pausing
 * part-way through the reply long enough for the bridge to take the pause for the reply's end.
 * The question then cuts the reply off, and the backstop must bring it back: the reply is offered
 * again, whole, once, and the user hears its end before Claude's follow-up reply ("Done…"), not
 * the follow-up in its place.
 *
 * Tier A only: the stand-in pauses on cue (`harness/reply-speech.ts`), which the real model cannot
 * be made to do. The call is `permission-mid-reply`'s, answered in the terminal.
 *
 * @see https://developers.openai.com/api/docs/guides/live-delegation ("Send progress and results")
 */
import { permissionMidReply } from "../harness/permission-reply.js";
import type { Scenario } from "../harness/scenario.js";
import { REQUEST } from "./permission-mid-reply.js";

const scenario: Scenario = {
  name: "permission-after-pause",
  summary: "A reply the permission question cuts off at a pause is heard whole before Claude's follow-up reply.",
  tiers: ["A"],
  utterance: REQUEST,
  say: "mcp",
  caller: "companion-page",
  allowedTools: ["mcp__vox__say", "Bash(sleep:*)"],
  timeoutMs: 240_000,
  async run(ctx) {
    await ctx.startCall();
    // A pause of 3 s after the opening sentence, well past the bridge's 1.5 s reply pause.
    await permissionMidReply(ctx, REQUEST, { expectCut: true, speaker: { pauseInFirstReply: { afterWords: 22, ms: 3_000 } } });
    await ctx.hangUp();
  },
};

export default scenario;
