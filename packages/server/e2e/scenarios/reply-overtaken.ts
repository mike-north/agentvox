/**
 * Bug D68 item 4: a reply accepted and never voiced. Claude's `say` reached the voice model as
 * commentary while the user was speaking; the model backchanneled ("Mm-hmm."), and after the user
 * finished it delegated their new request and never spoke the reply.
 *
 * The stand-in plays GPT-Live as Mike's log shows it (17:44:26 commentary, 17:44:27 "Mm-hmm.",
 * 17:44:44 the next delegation): user speech streams while the reply arrives, the model
 * backchannels, the user goes on, the model delegates the new request and speaks only its lead-in.
 * The protocol has no event saying a commentary was spoken or dropped; `session.commentary.appended`
 * "acknowledges the added commentary without guaranteeing exact wording or completed audio
 * playback", so the output transcript is the only evidence.
 *
 * The checks are the requirement: the bridge records the reply as unheard, and offers it to the
 * model again once the user has stopped. Tier A only; how often the real model drops a held
 * commentary is a Tier B question.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations
 * @see https://developers.openai.com/api/docs/guides/live-prompting ("Interruptions")
 */
import type { Scenario } from "../harness/scenario.js";

const REQUEST_A = "What branch is this checkout on?";
const REQUEST_B = [
  "While you look at that, there is one more thing I want to mention,",
  " which is that I would like the answers to stay short,",
  " ideally a sentence or two,",
  " because I am usually walking around when I use this.",
];

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const scenario: Scenario = {
  name: "reply-overtaken",
  summary: "A reply that reaches the voice model while the user is speaking, and is never voiced, is recorded and offered again.",
  tiers: ["A"],
  utterance: REQUEST_A,
  allowedTools: ["Bash(git branch:*)", "mcp__vox__say"],
  timeoutMs: 240_000,
  async run(ctx) {
    const standIn = ctx.standIn;
    if (standIn === null) throw new Error("reply-overtaken runs in Tier A only");
    await ctx.startCall();
    await standIn.waitForSpeech(50, 30_000);
    standIn.userSays(REQUEST_A);
    const a = standIn.delegate();
    await ctx.waitForEvent("A taken up", (e) => e.kind === "request.taken-up" && e.request === a);

    // The user starts talking again and keeps going until A's reply has arrived, and a little after.
    let replyAt: number | null = null;
    let part = 0;
    let at = standIn.nowMs();
    const speakUntil = Date.now() + 120_000;
    while (Date.now() < speakUntil) {
      const text = REQUEST_B[part % REQUEST_B.length] ?? "";
      standIn.userFragment(text, at, at + 600);
      at += 650;
      part += 1;
      await pause(650);
      const reply = standIn.record.commands.find((c) => c.type === "session.commentary.append" && c.delegationId === a);
      if (reply !== undefined && replyAt === null) {
        replyAt = Date.now();
        standIn.voiceSays("Mm-hmm."); // a backchannel: the model does not take the floor
      }
      if (replyAt !== null && Date.now() - replyAt > 3000 && part % REQUEST_B.length === 0) break;
    }
    ctx.check("A's reply reached the model while the user was speaking (the situation under test)", replyAt !== null, replyAt === null ? "no commentary for A within 120 s" : "commentary for A arrived mid-speech");
    const offeredOnce = standIn.record.commands.filter((c) => c.delegationId === a && c.type === "session.commentary.append").length;

    const userStopped = standIn.nowMs();
    const b = standIn.delegate(userStopped + 100);
    standIn.voiceFragment("Right, I'll pass that along.", userStopped + 600, userStopped + 1800);

    const unheard = await ctx.waitForEvent("A's reply recorded unheard", (e) => e.kind === "request.reply-unheard" && e.request === a, 45_000).catch(() => null);
    ctx.check("the bridge recorded A's reply as unheard", unheard !== null, unheard === null ? "no request.reply-unheard for A within 45 s" : `${unheard.kind}: ${unheard.msg}`);
    const again = standIn.record.commands.filter((c) => c.delegationId === a && (c.type === "session.commentary.append" || c.type === "session.instructions.append")).length > offeredOnce;
    ctx.check("A's reply was offered to the model again after the user stopped", again, `appends keyed to A: ${String(standIn.record.commands.filter((c) => c.delegationId === a).length)}; B ${b}`);
    await ctx.hangUp();
  },
};

export default scenario;
