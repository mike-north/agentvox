/**
 * A question about the real voice model, from the permission request that cut a reply off on a
 * real call: does a second `say` (a commentary alone, with no instructions append) landing
 * while a reply is being spoken cut that reply short too? The permission request sends a
 * commentary and two instructions appends together, so this separates the commentary's part.
 *
 * Tier B only: a timed fragment of the first reply's count must span acceptance of the second
 * commentary on the session timeline. A completed count before acceptance leaves the premise
 * unexercised. With overlap, the scenario checks the second reply was spoken and reports whether
 * the first reply reached its end.
 *
 * @see https://developers.openai.com/api/docs/guides/live-delegation ("Send progress and results")
 * @see https://developers.openai.com/api/docs/api-reference/live (commentary and output transcript events)
 */
import type { CommentaryAppendedEvent } from "openai/resources/live/live";
import type { LoggedEvent } from "../../src/observability/events.js";
import type { VoiceTimelineEvent } from "../harness/bridge.js";
import type { Check, Scenario } from "../harness/scenario.js";

const REQUEST =
  "Ask Claude in the terminal to do this, not you: Claude calls say twice in a row. The first say is one sentence on what a status line is, then a count from one to fifteen in words. Then Claude runs sleep 4, then a second say with only the words: and that is the second reply.";

/** The last word of the scripted count marks completion of the first reply. */
const FIRST_END = /\bfifteen\b/iu;
/** The requested words, which may share a transcript sentence with the interrupted count. */
const SECOND = /\band that is the second reply\b/iu;
const COUNT = "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen".split(" ");
const COUNT_START = COUNT.slice(0, 3);
const WORD_CHAR = /[\p{L}\p{N}]/u;

function textOf(e: LoggedEvent): string {
  const text = (e.data as { text?: unknown }).text;
  return typeof text === "string" ? text : e.msg;
}

function at(e: LoggedEvent): number {
  return Date.parse(e.ts);
}

/** Matches both scripted commands to their acknowledgments on the session clock. */
function replyTiming(timeline: readonly VoiceTimelineEvent[]): readonly [CommentaryAppendedEvent, CommentaryAppendedEvent] | null {
  const commands = timeline.filter((e) => e.type === "session.commentary.append");
  const acknowledgments = timeline.filter((e) => e.type === "session.commentary.appended");
  const [first, second] = commands;
  const firstAt = typeof first?.event_id === "string" ? acknowledgments.find((e) => e.client_event_id === first.event_id) : undefined;
  const secondAt = typeof second?.event_id === "string" ? acknowledgments.find((e) => e.client_event_id === second.event_id) : undefined;
  if (commands.length !== 2 || first === undefined || second === undefined || first.delegation_id === null ||
      first.delegation_id !== second.delegation_id || !SECOND.test(second.content) ||
      firstAt === undefined || secondAt === undefined ||
      ![firstAt.start_ms, firstAt.end_ms, secondAt.start_ms, secondAt.end_ms].every(Number.isFinite) ||
      !(firstAt.start_ms <= firstAt.end_ms && firstAt.end_ms < secondAt.start_ms && secondAt.start_ms <= secondAt.end_ms)) {
    return null;
  }
  return [firstAt, secondAt];
}

/** Acknowledgments and transcript fragments use the same session-relative clock. */
function overlapCheck(timeline: readonly VoiceTimelineEvent[], timing: ReturnType<typeof replyTiming>): Check {
  const name = "the second reply landed while the first was being spoken (the situation under test)";
  if (timing === null) {
    return { name, ok: false, noVerdict: "confounded", evidence: "the two scripted commentaries could not be timed from their acknowledgments" };
  }
  const [firstAt, secondAt] = timing;

  // Rejoin deltas in delivery order, tracking which audio range supplied each piece of text.
  // Appended context can appear in zero-duration transcript events and is not speech.
  let text = "";
  const fragments = timeline.flatMap((e) => {
    if (e.type !== "session.output_transcript.delta" || typeof e.delta !== "string" ||
        !(Number.isFinite(e.start_ms) && Number.isFinite(e.end_ms) && firstAt.end_ms <= e.start_ms && e.start_ms < e.end_ms)) return [];
    const from = text.length;
    text += e.delta;
    return [{ from, to: text.length, startMs: e.start_ms, endMs: e.end_ms }];
  });
  const words = [...text.matchAll(/[\p{L}\p{N}]+/gu)];
  const start = words.findIndex((_, i) => COUNT_START.every((word, j) => words[i + j]?.[0].toLowerCase() === word));
  if (start < 0) {
    return { name, ok: false, noVerdict: "confounded", evidence: "the timed transcript did not identify the first reply's count" };
  }
  let countLength = COUNT_START.length;
  while (countLength < COUNT.length && words[start + countLength]?.[0].toLowerCase() === COUNT[countLength]) countLength++;
  const countStart = words[start]?.index ?? 0;
  const countEnd = words[start + countLength]?.index ?? text.length;
  const lastWord = words[start + countLength - 1];
  const wordEnd = lastWord === undefined ? countEnd : lastWord.index + lastWord[0].length;
  const lastFragment = fragments.find((f) => f.from < wordEnd && wordEnd <= f.to);
  if (countLength === COUNT.length && lastFragment !== undefined && lastFragment.endMs <= secondAt.start_ms) {
    return { name, ok: false, noVerdict: "not exercised", evidence: "the spoken count finished before the second commentary was accepted" };
  }

  // Both sides of acceptance must fall within a fragment attributable to the first count.
  // A gap between fragments, or a fragment containing other speech, cannot prove overlap.
  const witness = fragments.find((f) => f.startMs < secondAt.start_ms && secondAt.end_ms < f.endMs &&
    WORD_CHAR.test(text.slice(Math.max(f.from, countStart), Math.min(f.to, wordEnd))) &&
    !WORD_CHAR.test(text.slice(f.from, Math.min(f.to, countStart)) + text.slice(Math.max(f.from, wordEnd), f.to)));
  if (witness !== undefined) {
    return { name, ok: true, evidence: `count fragment ${String(witness.startMs)}–${String(witness.endMs)} ms spans second commentary at ${String(secondAt.start_ms)} ms on the session timeline` };
  }
  return { name, ok: false, noVerdict: "confounded", evidence: "no timed fragment of the first count spans the second commentary" };
}

/** Whether timed speech after acceptance contains the complete second reply. */
function secondReplySpoken(timeline: readonly VoiceTimelineEvent[], secondAt: CommentaryAppendedEvent): boolean {
  let text = "";
  for (const event of timeline) {
    if (event.type !== "session.output_transcript.delta" || typeof event.delta !== "string" || event.delta === "") continue;
    const { start_ms: start, end_ms: end } = event;
    const afterAcceptance = Number.isFinite(start) && Number.isFinite(end) && secondAt.end_ms <= start && start < end;
    // Break the match at any omitted text, while preserving words split over consecutive deltas.
    text += afterAcceptance ? event.delta : "\n";
  }
  return SECOND.test(text);
}

/**
 * The checks and speech evidence this scenario records from the bridge's reply timeline.
 *
 * @internal
 */
export function evaluateSayMidReply(
  events: readonly LoggedEvent[],
  first: LoggedEvent,
  second: LoggedEvent | null,
  timeline: readonly VoiceTimelineEvent[],
): { checks: readonly Check[]; notes: readonly string[] } {
  const said = events.filter((e) => e.kind === "voice.said" && e.seq > first.seq);
  const firstEnd = said.find((e) => FIRST_END.test(textOf(e)));
  const timing = second === null ? null : replyTiming(timeline);
  const secondSaid = timing !== null && secondReplySpoken(timeline, timing[1]);
  const checks: Check[] = [{
    name: "a second reply was sent after the first",
    ok: second !== null,
    evidence: second === null ? "only one commentary for the request" : `${String(at(second) - at(first))} ms after the first`,
  }];

  if (second !== null) {
    const overlap = overlapCheck(timeline, timing);
    checks.push(overlap);
    if (overlap.ok) {
      checks.push({
        name: "the model spoke the second reply after its commentary",
        ok: secondSaid,
        evidence: secondSaid
          ? "the timed transcript contains the scripted phrase after acceptance"
          : "no matching speech after the second commentary",
      });
    }
  }

  return {
    checks,
    notes: [
      `the model's speech from the first reply's arrival: ${said.map((e) => `+${String(at(e) - at(first))} ms "${textOf(e)}"`).join(" ") || "nothing"}`,
      `first reply's end marker: ${firstEnd === undefined ? "not observed" : "spoken"}; second reply: ${secondSaid ? "spoken" : "not observed"}`,
    ],
  };
}

const scenario: Scenario = {
  name: "say-mid-reply",
  summary: "Records whether a second reply landing while the first is spoken cuts the first short (the real model's behavior).",
  tiers: ["B"],
  recordVoiceTimeline: true,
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
      await ctx.waitForEvent("the second reply spoken", (e) => {
        if (e.seq !== second.seq) return false;
        const timeline = ctx.bridge.voiceTimeline;
        const timing = replyTiming(timeline);
        return timing !== null && secondReplySpoken(timeline, timing[1]);
      }, 40_000).catch(() => null);
    }
    await new Promise((r) => setTimeout(r, 3_000));
    const { checks, notes } = evaluateSayMidReply(ctx.bridge.events, first, second, ctx.bridge.voiceTimeline);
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
