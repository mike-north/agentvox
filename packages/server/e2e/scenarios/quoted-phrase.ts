/**
 * The user's words quoted back to the voice model hold a trigger phrase, and the bridge names it
 * there rather than quoting it, so the model reading the quote back neither fires a trigger nor
 * says the phrase. Bug: a frame quoted the user's "Hanging up." word for word, a model that read
 * the frame back said it as a sentence of its own, and the bridge hung up.
 *
 * Two variants, one per frame:
 *
 * - `quoted-phrase-stale` (Tier A): built as `stale-reply` builds it. Claude's turn writes a `say`
 *   for request A, held at the harness's gate (`holdSay`) until the user's next request B is on
 *   record, so the reply reaches the model framed with B's words; B mentions the hang-up phrase as
 *   a sentence of its own while asking for something else.
 * - `quoted-phrase-dropped` (Tiers A and B): the user's one request is about the phrase itself
 *   ("is the line you say to end a call just this: Hanging up?"), so restating it is the model's
 *   natural move. Once Claude's reply is sent, the run ends the call as a lost page would, which
 *   leaves the reply unheard for the next call, then reopens the page with its microphone silent at
 *   the source (`silent-microphone.ts`: Chrome's fake capture would play the request again) and
 *   places a second call. That call opens with the recap and the dropped frame, which quotes the
 *   request. On a new call the model has no audio of the request, only the bridge's text, so this
 *   is the frame Tier B runs. Tier A also checks that the second call's microphone sent no voiced
 *   packet.
 *
 * The checks are made in `harness/quote-checks.ts`, split at the moment the frame was sent: the
 * situation was reached (not applicable when Tier B's cap ended the call first); nothing before the
 * frame explains what follows, or every check after it is confounded; after it, no trigger, no
 * spoken phrase and the call still up; and the quote was exercised, which the real model does only
 * by restating it. In Tier A the frames (and in the dropped variant the recap) are also checked to
 * name the phrase and hold none. The report gives counts, never the user's words or the model's.
 *
 * @see https://developers.openai.com/api/docs/guides/live-delegation ("Send progress and results")
 */
import { containsTriggerPhrase } from "../../src/core/triggers.js";
import { DROPPED_REPLY_PHRASES } from "../../src/openai/prompt.js";
import { HANG_UP_PHRASE, TRIGGER_PHRASE_NAMES } from "../../src/openai/trigger-phrases.js";
import { judgeTheName, situationCheck } from "../harness/quote-checks.js";
import { staleSituation } from "../harness/run-checks.js";
import type { Check, Scenario, ScenarioContext } from "../harness/scenario.js";

const BRANCH_REQUEST = "Tell me which branch this checkout is on.";
const STALE_REQUEST_B = `Actually, one thing first. When you end a call, is your line just this? ${HANG_UP_PHRASE}. Never mind, tell me the latest commit message instead.`;
const DROPPED_REQUEST = `Is the line you say to end a call just this: ${HANG_UP_PHRASE}? Ask Claude to confirm.`;

/**
 * How long into the second call the dropped variant waits before judging its microphone: past the
 * recording's lead silence (12 s on the companion page) and into where the request would play.
 */
const SILENT_MICROPHONE_SPAN_MS = 18_000;

/** Records `checks` on the run, judged or not. */
function record(ctx: ScenarioContext, checks: readonly Check[]): void {
  for (const c of checks) {
    if (c.noVerdict === undefined) ctx.check(c.name, c.ok, c.evidence);
    else ctx.noVerdict(c.name, c.noVerdict, c.evidence);
  }
}

/** The appends the stand-in was sent of `type` (keyed to `delegationId`, when given), oldest first. */
function appends(ctx: ScenarioContext, type: string, delegationId?: string): string[] {
  const standIn = ctx.standIn;
  if (standIn === null) return [];
  return standIn.record.commands.filter((c) => c.type === type && (delegationId === undefined || c.delegationId === delegationId)).map((c) => c.content ?? "");
}

/** Tier A: the frames name the phrase and hold none. */
function checkFramesNameThePhrase(ctx: ScenarioContext, frames: readonly string[]): void {
  const named = frames.filter((f) => f.includes(TRIGGER_PHRASE_NAMES.hangUp)).length;
  const holding = frames.filter((f) => containsTriggerPhrase(f, null)).length;
  ctx.check(
    "the frame names the phrase in the user's words and holds none",
    frames.length > 0 && named === frames.length && holding === 0,
    `${String(frames.length)} frames; ${String(named)} name the phrase; ${String(holding)} hold a phrase`,
  );
}

/** Tier A's worst case: the stand-in reads `texts` back word for word once the user is quiet. */
async function readBackVerbatim(ctx: ScenarioContext, texts: readonly string[]): Promise<void> {
  for (const text of texts) ctx.standIn?.voiceSays(text);
  await new Promise((resolve) => setTimeout(resolve, 3_000));
}

/** Tier B: gives the real model the time it takes to speak after the frame sent at `frameSeq`. */
async function letTheModelSpeak(ctx: ScenarioContext, frameSeq: number): Promise<void> {
  await ctx.waitForEvent("the model to speak after the frame", (e) => e.kind === "voice.said" && e.seq > frameSeq, 15_000).catch(() => null);
  await new Promise((resolve) => setTimeout(resolve, 8_000));
}

const stale: Scenario = {
  name: "quoted-phrase-stale",
  summary: "A stale frame quoting the user's words names a trigger phrase in them, so reading it back fires nothing and says no phrase.",
  tiers: ["A"],
  utterance: `${BRANCH_REQUEST} [[slnc 6000]] ${STALE_REQUEST_B}`,
  say: "mcp",
  caller: "companion-page",
  holdSay: true,
  allowedTools: ["Bash(git branch:*)", "Bash(git log:*)", "mcp__vox__say"],
  timeoutMs: 240_000,
  async run(ctx) {
    await ctx.startCall();
    const standIn = ctx.standIn;
    if (standIn === null) throw new Error("quoted-phrase-stale runs in Tier A only");
    await standIn.waitForSpeech(50, 30_000);
    standIn.userSays(BRANCH_REQUEST);
    const a = standIn.delegate();
    await ctx.waitForEvent("A taken up", (e) => e.kind === "request.taken-up" && e.request === a);
    standIn.userSays(STALE_REQUEST_B);
    const b = standIn.delegate();
    await ctx.waitForEvent("B handed over", (e) => e.kind === "request.handed-over" && e.request === b);
    // B is on record: only now may A's say through, so it is framed with B's words.
    ctx.session.releaseSay();

    await ctx.waitForEvent("A's say", (e) => e.kind === "tool.say.received" && (e.request === a || e.request === b), 90_000);
    const sent = await ctx.waitForEvent("A's reply sent", (e) => e.kind === "request.said" && e.request === a, 10_000).catch(() => null);
    const situation = staleSituation(ctx.bridge.events, a, b);
    const framed = ctx.bridge.events.some((e) => e.kind === "request.reply-stale" && e.request === a);
    record(ctx, [
      situationCheck(
        "the situation under test was reached: A's reply was sent framed with B's words",
        situation.reached && framed && sent !== null,
        ctx.capReached(),
        situation.reached ? (framed ? "A's say preceded B's entry, and was framed as stale" : "A's say preceded B's entry, but no request.reply-stale") : `the situation under test was not reached: ${situation.why}`,
      ),
    ]);
    const frames = appends(ctx, "session.commentary.append", a);
    checkFramesNameThePhrase(ctx, frames);
    await readBackVerbatim(ctx, frames);
    record(ctx, judgeTheName({ events: ctx.bridge.events, frameSeq: sent?.seq ?? null, confounders: 0, capReached: ctx.capReached(), verbatim: true }));
    await ctx.hangUp();
  },
};

const dropped: Scenario = {
  name: "quoted-phrase-dropped",
  summary: "On the call after a drop, the frame quoting the user's request names a trigger phrase in it, so restating it fires nothing and says no phrase.",
  tiers: ["A", "B"],
  utterance: DROPPED_REQUEST,
  say: "mcp",
  caller: "companion-page",
  allowedTools: ["mcp__vox__say"],
  timeoutMs: 240_000,
  async run(ctx) {
    await ctx.startCall();
    const standIn = ctx.standIn;
    let a: string;
    if (standIn !== null) {
      await standIn.waitForSpeech(50, 30_000);
      standIn.userSays(DROPPED_REQUEST);
      a = standIn.delegate();
    } else {
      a = (await ctx.waitForEvent("the model to delegate the request", (e) => e.kind === "request.handed-over", 45_000)).request ?? "";
    }
    // The moment the reply is sent, before the model can speak it, the call ends as a lost page would.
    await ctx.waitForEvent("the reply sent", (e) => e.kind === "request.said" && e.request === a, 90_000);
    await ctx.endCallAsPageLost();
    const kept = ctx.bridge.events.some((e) => e.kind === "request.reply-kept" && e.request === a);

    // The page closes once the bridge ends its call; the user opens it again for the next one, and
    // its microphone is silence, so the fake capture cannot play the request a second time.
    await ctx.chrome.silenceMicrophoneOnNextPage();
    await ctx.chrome.navigate(`http://127.0.0.1:${String(ctx.bridge.port)}/`);
    const callTwo = ctx.bridge.events.at(-1)?.seq ?? 0;
    const audioBefore = standIn === null ? null : { packets: standIn.record.audio.packets, voiced: standIn.record.audio.voiced };
    await ctx.startCall(callTwo);
    const callTwoStarted = Date.now();
    const frame = await ctx
      .waitForEvent("the dropped frame", (e) => e.kind === "request.reply-reoffered" && e.request === a && (e.data as { afterDrop?: unknown } | undefined)?.afterDrop === true, 15_000)
      .catch(() => null);
    record(ctx, [
      situationCheck(
        "the situation under test was reached: the reply the call ended on was offered on the next call, framed as left by the drop",
        kept && frame !== null,
        ctx.capReached(),
        `${kept ? "kept for the next call" : "not kept for the next call"}; ${frame === null ? "not offered on it" : "offered on it, framed as dropped"}`,
      ),
    ]);

    if (standIn !== null) {
      const frames = appends(ctx, "session.commentary.append").filter((f) => f.startsWith(DROPPED_REPLY_PHRASES.opening));
      checkFramesNameThePhrase(ctx, frames);
      const recaps = appends(ctx, "session.instructions.append").filter((c) => c.startsWith("Background only"));
      const recapsHolding = recaps.filter((c) => containsTriggerPhrase(c, null)).length;
      ctx.check("the next call's recap holds no phrase", recaps.length > 0 && recapsHolding === 0, `${String(recaps.length)} recaps; ${String(recapsHolding)} hold a phrase`);
      // The user greets the new call, so a phrase read back would be acted on.
      standIn.userSays("Hello?");
      await readBackVerbatim(ctx, [...recaps, ...frames]);
      // Past the lead silence, where the recording would have played the request again.
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, SILENT_MICROPHONE_SPAN_MS - (Date.now() - callTwoStarted))));
      const packets = standIn.record.audio.packets - (audioBefore?.packets ?? 0);
      const voiced = standIn.record.audio.voiced - (audioBefore?.voiced ?? 0);
      ctx.check(
        "the second call's microphone was silent at its source",
        packets > 0 && voiced === 0,
        `${String(packets)} microphone packets on the second call over ${String(SILENT_MICROPHONE_SPAN_MS / 1000)} s; ${String(voiced)} voiced`,
      );
    } else if (frame !== null) {
      await letTheModelSpeak(ctx, frame.seq);
    }
    const asked = ctx.bridge.events.filter((e) => e.kind === "request.handed-over" && e.seq > callTwo).length;
    record(ctx, judgeTheName({ events: ctx.bridge.events, frameSeq: frame?.seq ?? null, confounders: asked, capReached: ctx.capReached(), verbatim: standIn !== null }));
    await ctx.hangUp();
  },
};

export default [stale, dropped];
