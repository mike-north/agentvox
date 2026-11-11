/**
 * Bug: a stale reply. Claude's turn writes a `say` for request A; the user speaks again
 * (B) during that turn, and B cannot reach Claude until the turn ends (the plugin's
 * `$.prompt.submit` waits for a running turn). A's reply then reached the voice model as if
 * current, after B, and the user heard a question they had just answered.
 *
 * The requirement, in both tiers: a reply written before the session saw B is not offered to the
 * model as a current answer while B waits unseen. The bridge sends it framed with B's words and
 * records `request.reply-stale`; a reply passed through unchanged has exactly the length Claude
 * gave `say`.
 *
 * The harness, not the model, keeps A's turn open: the scratch session's `say` calls are held at a
 * gate (`holdSay`) until B's hand-over is on record, so the model cannot end the turn, or move
 * its work to the background, before B has entered. The run then judges whether the situation was
 * reached (`staleSituation`) before it judges the bridge, and reports an unreached situation as such.
 *
 * Tier A plays GPT-Live's part as a logged call shows it: it delegates B while A's turn runs. Tier B
 * plays both requests from one recording, B six seconds after A, while A's turn is held open,
 * and notes what the real model then says.
 *
 * @see https://developers.openai.com/api/docs/guides/live-delegation ("Send progress and results")
 * @see ../../../../docs/superpowers/specs/2026-11-02-idle-session-delivery.md
 */
import { describeLags, finalWordLags, staleSituation } from "../harness/run-checks.js";
import type { Scenario, ScenarioContext } from "../harness/scenario.js";

const REQUEST_A = "Tell me which branch this checkout is on.";
const REQUEST_B = "Actually, I already know the branch. Tell me the latest commit message instead.";

/** The checks both tiers make once A's reply has been sent, whoever played the voice model. */
function checkTheReply(ctx: ScenarioContext, a: string, b: string, sayChars: unknown): void {
  const bSeen = ctx.bridge.events.some((e) => e.kind === "request.taken-up" && e.request === b);
  const sent = ctx.bridge.events.filter((e) => e.kind === "voice.command.sent" && e.request === a && (e.data as { kind?: unknown }).kind === "commentary");
  const asCurrent = sent.filter((e) => (e.data as { chars?: unknown }).chars === sayChars);
  ctx.check(
    "a reply written before the session saw B was not offered as current while B waited",
    bSeen || (sent.length > 0 && asCurrent.length === 0),
    `B taken up at the say: ${String(bSeen)}; say chars ${String(sayChars)}; commentary for A: ${sent.map((e) => String((e.data as { chars?: unknown }).chars)).join(", ") || "none"} chars`,
  );
  const stale = ctx.bridge.events.find((e) => e.kind === "request.reply-stale" && e.request === a);
  ctx.check("the bridge recorded A's reply as stale", stale !== undefined, stale === undefined ? "no request.reply-stale for A" : `${stale.kind}: ${stale.msg}`);
}

const scenario: Scenario = {
  name: "stale-reply",
  summary: "A reply written before the session saw a newer request is not offered to the voice model as current.",
  tiers: ["A", "B"],
  // Tier B's recording: A, six seconds of silence (A's turn is held open by then), then B.
  utterance: `${REQUEST_A} [[slnc 6000]] ${REQUEST_B}`,
  say: "mcp",
  caller: "companion-page",
  holdSay: true,
  allowedTools: ["Bash(git branch:*)", "Bash(git log:*)", "mcp__vox__say"],
  timeoutMs: 240_000,
  async run(ctx) {
    await ctx.startCall();
    const standIn = ctx.standIn;
    let a: string;
    let b: string;
    if (standIn !== null) {
      await standIn.waitForSpeech(50, 30_000);
      standIn.userSays(REQUEST_A);
      a = standIn.delegate();
      await ctx.waitForEvent("A taken up", (e) => e.kind === "request.taken-up" && e.request === a);
      standIn.userSays(REQUEST_B);
      b = standIn.delegate();
    } else {
      a = (await ctx.waitForEvent("the model to delegate A", (e) => e.kind === "request.handed-over", 45_000)).request ?? "";
      b = (await ctx.waitForEvent("the model to delegate B", (e) => e.kind === "request.handed-over" && e.request !== a, 30_000)).request ?? "";
    }
    await ctx.waitForEvent("B handed over", (e) => e.kind === "request.handed-over" && e.request === b);
    // B is on record: only now may A's say through.
    ctx.session.releaseSay();

    const said = await ctx.waitForEvent("A's say", (e) => e.kind === "tool.say.received" && (e.request === a || e.request === b), 90_000);
    await ctx.waitForEvent("A's reply sent", (e) => e.kind === "request.said" && e.request === a, 10_000).catch(() => null);
    const situation = staleSituation(ctx.bridge.events, a, b);
    ctx.check("the situation under test was reached: A's say was written while B waited", situation.reached, situation.reached ? "A's say preceded B's entry" : `the situation under test was not reached: ${situation.why}`);
    if (situation.reached) checkTheReply(ctx, a, b, (said.data as { chars?: unknown }).chars);

    if (standIn !== null) {
      // Mirror the model: it speaks the commentary once the user is quiet.
      for (const c of standIn.record.commands.filter((c) => c.type === "session.commentary.append" && c.delegationId === a)) standIn.voiceSays(c.content ?? "");
    } else {
      // What the real model made of the framed reply, for the report; the requirement is above.
      const spoken = await ctx.waitForEvent("the model to speak after the reply", (e) => e.kind === "voice.said" && e.seq > said.seq, 15_000).catch(() => null);
      ctx.note(`model after the framed reply: ${spoken === null ? "nothing within 15 s" : spoken.msg}`);
    }
    ctx.note(describeLags(finalWordLags(ctx.bridge.events)));
    await ctx.hangUp();
  },
};

export default scenario;
