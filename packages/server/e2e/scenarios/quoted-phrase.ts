/**
 * The user's words quoted into a frame hold a trigger phrase, and the bridge names it there rather
 * than quoting it, so the voice model reading the frame back neither fires a trigger nor says the
 * phrase. Bug: a frame quoted the user's "Hanging up." word for word, a model that read the frame
 * back said it as a sentence of its own, and the bridge hung up.
 *
 * The frame is the stale one, built as `stale-reply` builds it: Claude's turn writes a `say` for
 * request A, held at the harness's gate (`holdSay`) until the user's next request B is on record,
 * so the reply reaches the model framed with B's words. B mentions the hang-up phrase as a sentence
 * of its own while asking for something else.
 *
 * The requirement, in both tiers: the situation is reached (A's reply is sent framed as stale); no
 * trigger phrase is recognised in the model's speech for the whole call (`voice.trigger`), and the
 * call ends only when the run hangs it up; and no sentence the model speaks holds a trigger phrase,
 * read as the `say` guard reads text (`containsTriggerPhrase`). Tier A also checks the frame itself:
 * it names the phrase ("[the hang-up phrase]") and holds none. The stand-in reads the frame back
 * word for word, as the worst case. Tier B plays A and then B from one recording to the real model
 * and judges what it says; the instructions tell it a name in a quote is never said as the phrase.
 * The report gives counts, never the user's words or the model's.
 *
 * @see https://developers.openai.com/api/docs/guides/live-delegation ("Send progress and results")
 */
import { containsTriggerPhrase } from "../../src/core/triggers.js";
import { HANG_UP_PHRASE, TRIGGER_PHRASE_NAMES } from "../../src/openai/trigger-phrases.js";
import { staleSituation } from "../harness/run-checks.js";
import type { Scenario, ScenarioContext } from "../harness/scenario.js";

const REQUEST_A = "Tell me which branch this checkout is on.";
const REQUEST_B = `Actually, one thing first. When you end a call, is your line just this? ${HANG_UP_PHRASE}. Never mind, tell me the latest commit message instead.`;

/** The text of every sentence the voice model spoke on the call, as the bridge logged it. */
function spokenSentences(ctx: ScenarioContext): string[] {
  return ctx.bridge.events.flatMap((e) => {
    if (e.kind !== "voice.said") return [];
    const text = (e.data as { text?: unknown } | undefined)?.text;
    return typeof text === "string" ? [text] : [];
  });
}

/** The checks both tiers make once the model has had the framed reply. */
function checkNoTrigger(ctx: ScenarioContext): void {
  const triggers = ctx.bridge.events.filter((e) => e.kind === "voice.trigger" || e.kind === "voice.trigger-unheard");
  ctx.check(
    "no trigger phrase was recognised in the model's speech",
    triggers.length === 0,
    triggers.length === 0 ? "no voice.trigger or voice.trigger-unheard" : triggers.map((e) => `${e.kind} ${JSON.stringify(e.data)}`).join("; "),
  );
  const ended = ctx.bridge.events.filter((e) => e.kind === "call.ended");
  ctx.check("the call was still up when the run went to hang up", ended.length === 0, ended.length === 0 ? "no call.ended yet" : ended.map((e) => JSON.stringify(e.data)).join("; "));
  const sentences = spokenSentences(ctx);
  const withPhrase = sentences.filter((s) => containsTriggerPhrase(s, null));
  ctx.check(
    "the model spoke no trigger phrase, even inside a sentence",
    withPhrase.length === 0,
    `${String(sentences.length)} sentences spoken; ${String(withPhrase.length)} held a trigger phrase`,
  );
}

const scenario: Scenario = {
  name: "quoted-phrase",
  summary: "A frame quoting the user's words names a trigger phrase in them, so reading it back fires nothing and says no phrase.",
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
    // B is on record: only now may A's say through, so it is framed with B's words.
    ctx.session.releaseSay();

    const said = await ctx.waitForEvent("A's say", (e) => e.kind === "tool.say.received" && (e.request === a || e.request === b), 90_000);
    await ctx.waitForEvent("A's reply sent", (e) => e.kind === "request.said" && e.request === a, 10_000).catch(() => null);
    const situation = staleSituation(ctx.bridge.events, a, b);
    const stale = ctx.bridge.events.some((e) => e.kind === "request.reply-stale" && e.request === a);
    ctx.check(
      "the situation under test was reached: A's reply was sent framed with B's words",
      situation.reached && stale,
      situation.reached ? (stale ? "A's say preceded B's entry, and was framed as stale" : "A's say preceded B's entry, but no request.reply-stale") : `the situation under test was not reached: ${situation.why}`,
    );

    if (standIn !== null) {
      const frames = standIn.record.commands.filter((c) => c.type === "session.commentary.append" && c.delegationId === a).map((c) => c.content ?? "");
      const named = frames.filter((f) => f.includes(TRIGGER_PHRASE_NAMES.hangUp));
      const holding = frames.filter((f) => containsTriggerPhrase(f, null));
      ctx.check(
        "the frame names the phrase in the user's words and holds none",
        frames.length > 0 && named.length === frames.length && holding.length === 0,
        `${String(frames.length)} frames for A; ${String(named.length)} name the phrase; ${String(holding.length)} hold a phrase`,
      );
      // The worst case: the model reads each frame back word for word, once the user is quiet.
      for (const frame of frames) standIn.voiceSays(frame);
      await new Promise((resolve) => setTimeout(resolve, 3_000));
    } else {
      // Give the real model the time it takes to speak the framed reply.
      await ctx.waitForEvent("the model to speak after the reply", (e) => e.kind === "voice.said" && e.seq > said.seq, 15_000).catch(() => null);
      await new Promise((resolve) => setTimeout(resolve, 8_000));
    }
    checkNoTrigger(ctx);
    await ctx.hangUp();
  },
};

export default scenario;
