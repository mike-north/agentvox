/**
 * Bug: a reply accepted and never voiced. Claude's `say` reached the voice model as
 * commentary while the user was speaking; the model backchanneled ("Mm-hmm."), and after the user
 * finished it delegated their new request and never spoke the reply.
 *
 * The protocol has no event saying a commentary was spoken or dropped;
 * `session.commentary.appended` "acknowledges the added commentary without guaranteeing exact
 * wording or completed audio playback", so the output transcript is the only evidence, and the
 * bridge follows each reply until a sentence the model speaks carries it.
 *
 * Tier A plays GPT-Live as a logged call shows it (17:44:26 commentary, 17:44:27 "Mm-hmm.",
 * 17:44:44 the next delegation), and checks the bridge records the reply unheard and offers it
 * again once the user has stopped; a permission held during that wait, which keeps the offer back,
 * leaves those checks confounded. Tier B plays the question, then a long remark that runs over
 * the reply's arrival, and checks the bridge reaches a verdict on the reply, re-offering it if no
 * sentence carried it; whether the real model voices a held reply is what it records.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations
 * @see https://developers.openai.com/api/docs/guides/live-prompting ("Interruptions")
 */
import type { LoggedEvent } from "../../src/observability/events.js";
import { checkUnlessHeld } from "../harness/held-permission.js";
import { describeLags, finalWordLags } from "../harness/run-checks.js";
import type { Scenario, ScenarioContext } from "../harness/scenario.js";

const REQUEST_A = "What branch is this checkout on?";
const REQUEST_B = [
  "While you look at that, there is one more thing I want to mention,",
  " which is that I would like the answers to stay short,",
  " ideally a sentence or two,",
  " because I am usually walking around when I use this.",
];

/** The reply verdicts the bridge records for request `a`. */
const VERDICTS = new Set(["request.reply-voiced", "request.reply-reoffered", "request.reply-unheard"]);

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function verdictsFor(ctx: ScenarioContext, a: string): LoggedEvent[] {
  return ctx.bridge.events.filter((e) => VERDICTS.has(e.kind) && e.request === a);
}

/** Tier A: the stand-in talks over the reply, backchannels, and never speaks it. */
async function scripted(ctx: ScenarioContext): Promise<void> {
  const standIn = ctx.standIn;
  if (standIn === null) throw new Error("scripted() needs the stand-in");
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

  const stoppedSeq = ctx.bridge.events.at(-1)?.seq ?? 0;
  const userStopped = standIn.nowMs();
  const b = standIn.delegate(userStopped + 100);
  standIn.voiceFragment("Right, I'll pass that along.", userStopped + 600, userStopped + 1800);

  const reoffered = await ctx.waitForEvent("A's reply offered again", (e) => e.kind === "request.reply-reoffered" && e.request === a, 45_000).catch(() => null);
  checkUnlessHeld(ctx, stoppedSeq, "the bridge offered A's unheard reply again after the user stopped", reoffered !== null, reoffered === null ? "no request.reply-reoffered for A within 45 s" : `${reoffered.kind}: ${reoffered.msg}`);
  const again = standIn.record.commands.filter((c) => c.delegationId === a && c.type === "session.commentary.append").length > offeredOnce;
  checkUnlessHeld(ctx, stoppedSeq, "the second offer reached the model, keyed to A", again, `commentary keyed to A: ${String(standIn.record.commands.filter((c) => c.delegationId === a).length)}; B ${b}`);
  // The stand-in never speaks it, so the second offer ends unheard: recorded, nothing more sent.
  const unheard = await ctx.waitForEvent("A's reply recorded unheard", (e) => e.kind === "request.reply-unheard" && e.request === a, 45_000).catch(() => null);
  // The second offer's own wait starts with it; when it never came, what kept it back still counts.
  checkUnlessHeld(ctx, reoffered?.seq ?? stoppedSeq, "the bridge recorded A's reply unheard after its one re-offer", unheard !== null && (unheard.data as { reoffered?: unknown }).reoffered === true, unheard === null ? "no request.reply-unheard for A" : `${unheard.kind}: ${JSON.stringify(unheard.data)}`);
}

/** Tier B: the real model, with the user's long remark running over the reply's arrival. */
async function live(ctx: ScenarioContext): Promise<void> {
  const a = (await ctx.waitForEvent("the model to delegate A", (e) => e.kind === "request.handed-over", 45_000)).request ?? "";
  const sent = await ctx.waitForEvent(
    "A's reply sent to the model",
    (e) => e.kind === "voice.command.sent" && e.request === a && (e.data as { kind?: unknown }).kind === "commentary",
    60_000,
  );
  ctx.note(`A's reply sent at ${sent.ts}`);
  // A verdict comes when a sentence carries the reply, or after 10 s of quiet without one.
  const first = await ctx.waitForEvent("a verdict on A's reply", (e) => VERDICTS.has(e.kind) && e.request === a, 50_000).catch(() => null);
  ctx.check("the bridge reached a verdict on A's reply", first !== null, first === null ? "no verdict within 50 s" : `${first.kind}: ${first.msg}`);
  if (first?.kind === "request.reply-reoffered") {
    const second = await ctx.waitForEvent("a verdict on the re-offer", (e) => (e.kind === "request.reply-voiced" || e.kind === "request.reply-unheard") && e.request === a, 25_000).catch(() => null);
    ctx.note(`after the re-offer: ${second === null ? "no verdict within 25 s" : `${second.kind} ${JSON.stringify(second.data)}`}`);
  }
  const verdicts = verdictsFor(ctx, a);
  const unheardFirst = verdicts[0]?.kind === "request.reply-unheard" && (verdicts[0].data as { reoffered?: unknown }).reoffered === false;
  ctx.check("a reply no sentence carried was offered again before it was given up", !unheardFirst, verdicts.map((v) => `${v.kind} ${JSON.stringify(v.data)}`).join("; ") || "no verdicts");
}

const scenario: Scenario = {
  name: "reply-overtaken",
  summary: "A reply that reaches the voice model while the user is speaking, and is never voiced, is recorded and offered again.",
  tiers: ["A", "B"],
  // Tier B's recording: the question, then a remark long enough to run over the reply's arrival.
  utterance: `${REQUEST_A} [[slnc 3000]] ${REQUEST_B.join("")} ${REQUEST_B.join("")}`,
  say: "mcp",
  caller: "companion-page",
  allowedTools: ["Bash(git branch:*)", "mcp__vox__say"],
  timeoutMs: 240_000,
  async run(ctx) {
    await ctx.startCall();
    if (ctx.standIn !== null) await scripted(ctx);
    else await live(ctx);
    ctx.note(describeLags(finalWordLags(ctx.bridge.events)));
    await ctx.hangUp();
  },
};

export default scenario;
