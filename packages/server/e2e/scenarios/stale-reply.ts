/**
 * Bug D66 item 1: a stale reply. Claude's turn writes a `say` for request A; the user speaks again
 * (B) during that turn, and B cannot reach Claude until the turn ends (the plugin's
 * `$.prompt.submit` waits for a running turn). A's reply then reaches the voice model as if
 * current, after B, and the user hears a question they had just answered.
 *
 * The stand-in plays GPT-Live's part as Mike's log shows it: it delegates B while A's turn runs,
 * and speaks commentary once the user is quiet. The check is the requirement, not one fix: a reply
 * written before the session saw B is not offered to the model as a current answer while B waits
 * unseen. A reply passed through unchanged has exactly the length Claude gave `say`; a held reply
 * sends nothing, a framed one differs.
 *
 * Tier A only: the model's handling of a framed reply is a Tier B question.
 *
 * @see https://developers.openai.com/api/docs/guides/live-delegation ("Send progress and results")
 * @see ../../../../docs/superpowers/specs/2026-11-02-idle-session-delivery.md
 */
import type { Scenario } from "../harness/scenario.js";

const REQUEST_A = "Wait ten seconds with sleep, then tell me which branch this checkout is on.";
const REQUEST_B = "Actually, I already know the branch. Tell me the latest commit message instead.";

const scenario: Scenario = {
  name: "stale-reply",
  summary: "A reply written before the session saw a newer request is not offered to the voice model as current.",
  tiers: ["A"],
  utterance: REQUEST_A,
  allowedTools: ["Bash(sleep:*)", "Bash(git branch:*)", "Bash(git log:*)", "mcp__vox__say"],
  timeoutMs: 240_000,
  async run(ctx) {
    const standIn = ctx.standIn;
    if (standIn === null) throw new Error("stale-reply runs in Tier A only");
    await ctx.startCall();
    await standIn.waitForSpeech(50, 30_000);
    standIn.userSays(REQUEST_A);
    const a = standIn.delegate();
    await ctx.waitForEvent("A taken up", (e) => e.kind === "request.taken-up" && e.request === a);
    await ctx.session.waitForScreen("A's sleep running", /sleep/u);

    standIn.userSays(REQUEST_B);
    const b = standIn.delegate();
    await ctx.waitForEvent("B handed over", (e) => e.kind === "request.handed-over" && e.request === b);
    const bEnteredEarly = ctx.bridge.events.some((e) => e.kind === "request.taken-up" && e.request === b);
    ctx.check("B waits behind A's turn (the situation under test)", !bEnteredEarly, `B ${b} taken up before A's reply: ${String(bEnteredEarly)}`);

    const said = await ctx.waitForEvent("A's say", (e) => e.kind === "tool.say.received" && (e.request === a || e.request === b), 120_000);
    const sayChars = (said.data as { chars?: unknown }).chars;
    const offered = standIn.record.commands.filter((c) => c.type === "session.commentary.append" && c.delegationId === a);
    const bSeen = ctx.bridge.events.some((e) => e.kind === "request.taken-up" && e.request === b);
    const asCurrent = offered.filter((c) => c.content?.length === sayChars);
    ctx.check(
      "a reply written before the session saw B was not offered as current while B waited",
      bSeen || asCurrent.length === 0,
      `B taken up at the say: ${String(bSeen)}; commentary for A: ${offered.map((c) => JSON.stringify(c.content)).join(" | ") || "none"}`,
    );
    const stale = ctx.bridge.events.find((e) => e.kind === "request.reply-stale" && e.request === a);
    ctx.check("the bridge recorded A's reply as stale", stale !== undefined, stale === undefined ? "no request.reply-stale for A" : `${stale.kind}: ${stale.msg}`);
    // Mirror the model: it speaks the commentary once the user is quiet.
    for (const c of offered) standIn.voiceSays(c.content ?? "");
    await ctx.hangUp();
  },
};

export default scenario;
