/**
 * A question about the real voice model, from the permission request that cut a reply off on a
 * real call: does a second `say` (a commentary alone, with no instructions append) landing
 * while a reply is being spoken cut that reply short too? The permission request sends a
 * commentary and two instructions appends together, so this separates the commentary's part.
 *
 * Tier B only: the second commentary must arrive after speech has begun and before the first
 * reply's end marker. A first reply that finished before the second arrived leaves the premise
 * unexercised. With overlap, the scenario requires the second reply to be spoken after its
 * commentary and records whether the first reply reached its end.
 *
 * @see https://developers.openai.com/api/docs/guides/live-delegation ("Send progress and results")
 */
import type { LoggedEvent } from "../../src/observability/events.js";
import type { Check, Scenario } from "../harness/scenario.js";

const REQUEST =
  "Ask Claude in the terminal to do this, not you: Claude calls say twice in a row. The first say is one sentence on what a status line is, then a count from one to fifteen in words. Then Claude runs sleep 4, then a second say with only the words: and that is the second reply.";

/** The last word of the scripted count marks completion of the first reply. */
const FIRST_END = /\bfifteen\b/iu;
/** The requested words, which may share a transcript sentence with the interrupted count. */
const SECOND = /\band that is the second reply\b/iu;

function textOf(e: LoggedEvent): string {
  const text = (e.data as { text?: unknown }).text;
  return typeof text === "string" ? text : e.msg;
}

function at(e: LoggedEvent): number {
  return Date.parse(e.ts);
}

/** Only speech after the second commentary can show that the model spoke that reply. */
function isSecondSpeech(e: LoggedEvent, commentarySeq: number): boolean {
  return e.kind === "voice.said" && e.seq > commentarySeq && SECOND.test(textOf(e));
}

/**
 * The checks and speech evidence this scenario records from the bridge's reply timeline.
 * Sequence numbers order events even when the report's timestamps coincide.
 *
 * @internal
 */
export function evaluateSayMidReply(
  events: readonly LoggedEvent[],
  first: LoggedEvent,
  second: LoggedEvent | null,
): { checks: readonly Check[]; notes: readonly string[] } {
  const said = events.filter((e) => e.kind === "voice.said" && e.seq > first.seq);
  const firstEnd = said.find((e) => FIRST_END.test(textOf(e)));
  const secondSaid = second === null ? undefined : said.find((e) => isSecondSpeech(e, second.seq));
  const checks: Check[] = [{
    name: "a second reply was sent after the first",
    ok: second !== null,
    evidence: second === null ? "only one commentary for the request" : `${String(at(second) - at(first))} ms after the first`,
  }];

  if (second !== null) {
    const name = "the second reply landed while the first was being spoken (the situation under test)";
    if (firstEnd !== undefined && firstEnd.seq < second.seq) {
      checks.push({ name, ok: false, noVerdict: "not exercised", evidence: "the first reply finished before the second commentary" });
    } else if (said.some((e) => e.seq < second.seq)) {
      checks.push({ name, ok: true, evidence: "speech had begun and the first reply had yet to finish" });
      checks.push({
        name: "the model spoke the second reply after its commentary",
        ok: secondSaid !== undefined,
        evidence: secondSaid === undefined ? "no matching speech after the second commentary" : `"${textOf(secondSaid)}" at ${secondSaid.ts}`,
      });
    } else {
      checks.push({ name, ok: false, evidence: "both were queued before speech began" });
    }
  }

  return {
    checks,
    notes: [
      `the model's speech from the first reply's arrival: ${said.map((e) => `+${String(at(e) - at(first))} ms "${textOf(e)}"`).join(" ") || "nothing"}`,
      `the first reply's end was ${firstEnd === undefined ? "never spoken: cut" : "spoken"}; the second reply was ${secondSaid === undefined ? "not spoken" : "spoken"}`,
    ],
  };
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
    const second = await ctx.waitForEvent("the second reply sent", (e) => isReply(e) && e.seq > first.seq, 30_000).catch(() => null);
    if (second !== null) {
      await ctx.waitForEvent("the second reply spoken", (e) => isSecondSpeech(e, second.seq), 40_000).catch(() => null);
    }
    await new Promise((r) => setTimeout(r, 3_000));
    const { checks, notes } = evaluateSayMidReply(ctx.bridge.events, first, second);
    for (const { name, ok, evidence, noVerdict } of checks) {
      if (noVerdict === undefined) {
        ctx.check(name, ok, evidence);
      } else {
        ctx.noVerdict(name, noVerdict, evidence);
      }
    }
    for (const note of notes) {
      ctx.note(note);
    }
    await ctx.hangUp();
  },
};

export default scenario;
