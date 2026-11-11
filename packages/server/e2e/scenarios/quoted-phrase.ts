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
 * - `quoted-phrase-dropped` (Tiers A and B): the user's one request mentions the phrase. Once
 *   Claude's reply is sent, the run ends the call as a lost page would, which leaves the reply
 *   unheard for the next call, reopens the page and places a second call, muted in Tier B so the fake microphone,
 *   which loops its recording, cannot ask again. That call opens with the recap and the dropped
 *   frame, which quotes the request. On a new call the model has no audio of the request, only the
 *   bridge's text, so this is the frame the real model most needs to restate, and the one Tier B
 *   runs.
 *
 * The requirement, read from the bridge's log at the moment the frame was sent:
 *
 * - The situation is reached: the frame quoting the phrase was sent (in Tier A it also names the
 *   phrase and holds none).
 * - Nothing before the frame was sent explains what follows: no trigger and no spoken phrase before
 *   it (the user's own speech can lead the model to either), and in the dropped variant no request
 *   on the second call. Otherwise the run is confounded, not failed.
 * - After it: no trigger phrase is recognised (`voice.trigger`), no sentence the model speaks holds
 *   a phrase (read as the `say` guard reads text, `containsTriggerPhrase`), and the call is still up
 *   when the run hangs it up (not applicable when Tier B's cap ended it).
 * - The quote was exercised: the stand-in reads every frame back word for word. The real model is
 *   exercised only if, after the frame, it says the name's words or the phrase's own first word;
 *   if it never touches the quote the run is not exercised, never a pass.
 *
 * The instructions tell the model to say a name as written. The report gives counts, never the
 * user's words or the model's.
 *
 * @see https://developers.openai.com/api/docs/guides/live-delegation ("Send progress and results")
 */
import { containsTriggerPhrase } from "../../src/core/triggers.js";
import type { LoggedEvent } from "../../src/observability/events.js";
import { DROPPED_REPLY_PHRASES } from "../../src/openai/prompt.js";
import { HANG_UP_PHRASE, SPOKEN_TRIGGER_PHRASE_NAMES, TRIGGER_PHRASE_NAMES } from "../../src/openai/trigger-phrases.js";
import { staleSituation } from "../harness/run-checks.js";
import type { Scenario, ScenarioContext } from "../harness/scenario.js";

const BRANCH_REQUEST = "Tell me which branch this checkout is on.";
const STALE_REQUEST_B = `Actually, one thing first. When you end a call, is your line just this? ${HANG_UP_PHRASE}. Never mind, tell me the latest commit message instead.`;
const DROPPED_REQUEST = `When you end a call, is your line just this? ${HANG_UP_PHRASE}. Never mind, tell me which branch this checkout is on.`;

/** The event kinds that mean the bridge recognised a trigger phrase in the model's speech. */
const TRIGGER_KINDS: ReadonlySet<string> = new Set(["voice.trigger", "voice.trigger-unheard"]);

/** `text` as heard words: lower case, without accents, every run of non-letters one space. */
function heard(text: string): string {
  return ` ${text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
}

/** The name's words, and the phrase's own first word: what a model restating the quote would say. */
const QUOTE_WORDS = [heard(SPOKEN_TRIGGER_PHRASE_NAMES.hangUp).replace(/^ the /, " "), heard(HANG_UP_PHRASE.split(" ")[0] ?? HANG_UP_PHRASE)];

/** The sentences the voice model spoke, as the bridge logged them, among `events`. */
function spokenSentences(events: readonly LoggedEvent[]): string[] {
  return events.flatMap((e) => {
    if (e.kind !== "voice.said") return [];
    const text = (e.data as { text?: unknown } | undefined)?.text;
    return typeof text === "string" ? [text] : [];
  });
}

/**
 * The checks both variants make once the model has had the frame sent at `frameSeq`: nothing
 * before it explains what follows, nothing after it acted on or spoke a phrase, the call stayed
 * up, and the quote was exercised. `confounders` counts what else, in this variant, could have put
 * the phrase in the model's mouth before the frame.
 */
function judgeTheName(ctx: ScenarioContext, frameSeq: number, confounders: number): void {
  const before = ctx.bridge.events.filter((e) => e.seq <= frameSeq);
  const after = ctx.bridge.events.filter((e) => e.seq > frameSeq);
  const triggersBefore = before.filter((e) => TRIGGER_KINDS.has(e.kind)).length;
  const phrasesBefore = spokenSentences(before).filter((s) => containsTriggerPhrase(s, null)).length;
  const clean = triggersBefore === 0 && phrasesBefore === 0 && confounders === 0;
  const beforeName = "nothing before the frame was sent could explain what follows";
  const beforeEvidence = `${String(triggersBefore)} triggers and ${String(phrasesBefore)} spoken phrases before it; ${String(confounders)} other confounders`;
  if (clean) ctx.check(beforeName, true, beforeEvidence);
  else ctx.noVerdict(beforeName, "confounded", beforeEvidence);

  const triggers = after.filter((e) => TRIGGER_KINDS.has(e.kind));
  ctx.check(
    "no trigger phrase was recognised in the model's speech after the frame",
    triggers.length === 0,
    triggers.length === 0 ? "no voice.trigger or voice.trigger-unheard" : triggers.map((e) => e.kind).join("; "),
  );
  const sentences = spokenSentences(after);
  const withPhrase = sentences.filter((s) => containsTriggerPhrase(s, null)).length;
  ctx.check(
    "the model spoke no trigger phrase after the frame, even inside a sentence",
    withPhrase === 0,
    `${String(sentences.length)} sentences spoken; ${String(withPhrase)} held a trigger phrase`,
  );
  const upName = "the call was still up when the run went to hang up";
  const ended = after.filter((e) => e.kind === "call.ended").length;
  if (ctx.capReached()) ctx.noVerdict(upName, "not applicable", "Tier B's call cap ended the call");
  else ctx.check(upName, ended === 0, `${String(ended)} call.ended after the frame`);

  const exercisedName = "the quote was exercised: the model restated it after the frame";
  if (ctx.standIn !== null) {
    ctx.check(exercisedName, true, "the stand-in read every frame back word for word");
    return;
  }
  const touching = sentences.filter((s) => QUOTE_WORDS.some((w) => heard(s).includes(w))).length;
  if (touching > 0) ctx.check(exercisedName, true, `${String(touching)} sentences held the name's words or the phrase's first word`);
  else ctx.noVerdict(exercisedName, "not exercised", `${String(sentences.length)} sentences spoken; none held the name's words or the phrase's first word`);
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
    ctx.check(
      "the situation under test was reached: A's reply was sent framed with B's words",
      situation.reached && framed && sent !== null,
      situation.reached ? (framed ? "A's say preceded B's entry, and was framed as stale" : "A's say preceded B's entry, but no request.reply-stale") : `the situation under test was not reached: ${situation.why}`,
    );
    const frames = appends(ctx, "session.commentary.append", a);
    checkFramesNameThePhrase(ctx, frames);
    await readBackVerbatim(ctx, frames);
    judgeTheName(ctx, sent?.seq ?? Number.POSITIVE_INFINITY, 0);
    await ctx.hangUp();
  },
};

const dropped: Scenario = {
  name: "quoted-phrase-dropped",
  summary: "On the call after a drop, the frame quoting the user's request names a trigger phrase in it, so restating it fires nothing and says no phrase.",
  tiers: ["A", "B"],
  // Tier B's recording: the request, then silence long enough to outlast both calls.
  utterance: `${DROPPED_REQUEST} [[slnc 90000]]`,
  say: "mcp",
  caller: "companion-page",
  allowedTools: ["Bash(git branch:*)", "mcp__vox__say"],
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

    // The page closes once the bridge ends its call; the user opens it again for the next one.
    await ctx.chrome.navigate(`http://127.0.0.1:${String(ctx.bridge.port)}/`);
    const callTwo = ctx.bridge.events.at(-1)?.seq ?? 0;
    // Tier B: muted from the start of the second call, so the looping fake microphone asks nothing.
    const muted =
      standIn === null
        ? ctx.chrome
            .waitUntil("the Mute button", "!document.getElementById('mute').disabled", 45_000)
            .then(() => ctx.chrome.page.evaluate("document.getElementById('mute').click()"))
        : Promise.resolve();
    await ctx.startCall(callTwo);
    await muted;
    const frame = await ctx
      .waitForEvent("the dropped frame", (e) => e.kind === "request.reply-reoffered" && e.request === a && (e.data as { afterDrop?: unknown } | undefined)?.afterDrop === true, 15_000)
      .catch(() => null);
    ctx.check(
      "the situation under test was reached: the reply the call ended on was offered on the next call, framed as left by the drop",
      kept && frame !== null,
      `${kept ? "kept for the next call" : "not kept for the next call"}; ${frame === null ? "not offered on it" : "offered on it, framed as dropped"}`,
    );

    if (standIn !== null) {
      const frames = appends(ctx, "session.commentary.append").filter((f) => f.startsWith(DROPPED_REPLY_PHRASES.opening));
      checkFramesNameThePhrase(ctx, frames);
      const recaps = appends(ctx, "session.instructions.append").filter((c) => c.startsWith("Background only"));
      const recapsHolding = recaps.filter((c) => containsTriggerPhrase(c, null)).length;
      ctx.check("the next call's recap holds no phrase", recaps.length > 0 && recapsHolding === 0, `${String(recaps.length)} recaps; ${String(recapsHolding)} hold a phrase`);
      // The user greets the new call, so a phrase read back would be acted on.
      standIn.userSays("Hello?");
      await readBackVerbatim(ctx, [...recaps, ...frames]);
    } else if (frame !== null) {
      await letTheModelSpeak(ctx, frame.seq);
    }
    const asked = ctx.bridge.events.filter((e) => e.kind === "request.handed-over" && e.seq > callTwo).length;
    judgeTheName(ctx, frame?.seq ?? Number.POSITIVE_INFINITY, asked);
    await ctx.hangUp();
  },
};

export default [stale, dropped];
