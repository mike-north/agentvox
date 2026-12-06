/**
 * `vox stop` lets a shell call's closing notice be said before it hangs up, within thirty seconds.
 *
 * A shell agent's call has two requests: the agent took A and has not answered it, and B is still
 * queued. Then `vox stop --hang-up`. The bridge appends a closing notice that names what became of
 * each request, waits for the "model" to say it (speech attributed to the append), then hangs up
 * and exits. The stand-in plays the model three ways:
 *
 *  - `-heard`: it says the whole notice at a speaking pace that runs well past twelve seconds (the
 *    old fixed wait, which cut such a notice off mid-sentence), and the user asks for something
 *    more while it does; the bridge refuses that request aloud and the stand-in says the refusal
 *    too. The hang-up comes only after the last word, and `vox stop` reports nothing unheard.
 *  - `-unheard`: it never says the notice. The bridge gives speech twelve seconds to begin, then
 *    hangs up; `vox stop` still succeeds and says on stderr that the notice may not have been heard.
 *  - `-capped`: it keeps talking, attributed to the notice, without ever finishing it. The wait
 *    follows the speech but never past thirty seconds from the append.
 *
 * Tier A only: what is under test is the bridge's wait, which a scripted model drives exactly.
 *
 * @see ../../../../docs/superpowers/specs/2026-12-02-shell-agent-sessions.md (the closing notice)
 */
import type { Scenario, ScenarioContext } from "../harness/scenario.js";
import {
  appendHolding,
  appends,
  callIsOver,
  DROPPED,
  HANDED_OFF,
  pause,
  REQUEST_A,
  REQUEST_B,
  shellCallWithTwoRequests,
  speakAttributed,
  spokenPart,
  STOP_CLOSING,
  STOP_OPENING,
} from "../harness/shell-call.js";
import type { CommandOutcome } from "../harness/system.js";

/** How the stand-in answers the closing notice. */
type Model = "heard" | "unheard" | "capped";

/** The old fixed wait for the notice, which this behavior replaced. */
const OLD_FIXED_WAIT_MS = 12_000;
/** How long attributed speech may take to begin (`NOTICE_START_ALLOWANCE_MS`). */
const START_ALLOWANCE_MS = 12_000;
/** The longest the notice is waited for, from its append (`NOTICE_WAIT_CAP_MS`). */
const WAIT_CAP_MS = 30_000;
/** Slack for the scenario's own polling and the bridge's hang-up after the wait ends. */
const SLACK_MS = 4_000;
/**
 * About 2.7 words a second, near the bridge's own estimate of the model's pace: the notice for two
 * requests (some forty-five words) takes well over twelve seconds to say, and with the refusal
 * still fits inside thirty.
 */
const PACE = { wordsPerFragment: 3, fragmentMs: 1100 } as const;
/** What the stand-in keeps saying in `-capped`: attributed speech that never completes the notice. */
const FILLER = "Let me read that out for you.";
const REQUEST_C = "Actually, also run the unit tests.";
/** The refusal the bridge speaks for a request made while it is stopping (`shellRefusal`). */
const STOP_REFUSAL = "I can’t take that request because the bridge is stopping.";

/** When the call's end was logged, as wall-clock milliseconds; null while it is up. */
function callEndedAt(ctx: ScenarioContext): number | null {
  const end = ctx.bridge.events.find((e) => e.kind === "call.ended");
  return end === undefined ? null : Date.parse(end.ts);
}

function describeStop(out: CommandOutcome): string {
  return `exit ${String(out.code)}; stdout ${JSON.stringify(out.stdout.trim())}; stderr ${JSON.stringify(out.stderr.trim())}`;
}

async function run(ctx: ScenarioContext, model: Model): Promise<void> {
  const call = await shellCallWithTwoRequests(ctx);
  const { standIn } = call;
  const stopping = ctx.vox(["stop", "--hang-up"], 120_000);
  const notice = await appendHolding(standIn, STOP_OPENING, 20_000);
  const speech = spokenPart(notice.command);
  ctx.note(`closing notice appended: ${JSON.stringify(speech)}`);
  ctx.check(
    "the closing notice lists the taken request as handed off and the queued one as dropped, and says the bridge is stopping",
    speech.includes(HANDED_OFF) && speech.includes(DROPPED) && speech.trimEnd().endsWith(STOP_CLOSING),
    JSON.stringify(speech),
  );

  let lastWordAt: number | null = null;
  if (model === "heard") {
    await pause(800);
    const words = speech.split(/\s+/);
    const half = words.slice(0, Math.ceil(words.length / 2)).join(" ");
    await speakAttributed(ctx, standIn, notice.command, half, PACE);
    // The user asks for more while the notice is being said; the model hands it over.
    standIn.userSays(REQUEST_C, { spokenForMs: 1200 });
    const c = standIn.delegate();
    const refusal = await standIn.waitForCommand("a refusal of the late request", (cmd) => cmd.type === "session.commentary.append" && cmd.delegationId === c, 5_000).catch(() => null);
    ctx.check(
      "a request made while the bridge was stopping was refused aloud, keyed to it",
      refusal !== null && spokenPart(refusal).includes(STOP_REFUSAL),
      refusal === null ? `no append keyed to ${c} within 5 s` : JSON.stringify(spokenPart(refusal)),
    );
    await speakAttributed(ctx, standIn, notice.command, words.slice(Math.ceil(words.length / 2)).join(" "), PACE);
    const done = refusal === null ? Date.now() : await speakAttributed(ctx, standIn, refusal, spokenPart(refusal), PACE);
    // The last fragment went out one fragment's time before the speaking returned.
    lastWordAt = done - PACE.fragmentMs;
  } else if (model === "capped") {
    await pause(800);
    while (!callIsOver(ctx) && Date.now() - notice.seenAt < WAIT_CAP_MS + 2 * SLACK_MS) {
      await speakAttributed(ctx, standIn, notice.command, FILLER, PACE);
    }
  }

  const stopped = await stopping;
  const endedAt = callEndedAt(ctx);
  const waited = endedAt === null ? null : endedAt - notice.seenAt;
  const waitedText = waited === null ? "the call's end was never logged" : `the call ended ${String(waited)} ms after the notice was appended`;
  ctx.check("vox stop succeeded and the bridge exited", stopped.code === 0 && stopped.stdout.includes("Agent Vox stopped") && ctx.bridge.exitedOnStop, describeStop(stopped));
  ctx.check("the notice was appended once", appends(standIn).filter((c) => c.content?.includes(STOP_OPENING) === true).length === 1, `${String(appends(standIn).length)} appends in all`);
  const unconfirmed = ctx.bridge.events.filter((e) => e.kind === "voice.shutdown-notice-unconfirmed");

  if (model === "heard") {
    ctx.check(
      "the hang-up came only after the notice's last word, later than the old fixed twelve seconds",
      waited !== null && lastWordAt !== null && endedAt !== null && endedAt >= lastWordAt && waited > OLD_FIXED_WAIT_MS,
      `${waitedText}; the last word was sent ${lastWordAt === null ? "never" : `${String(lastWordAt - notice.seenAt)} ms after it`}`,
    );
    ctx.check("vox stop reported nothing the caller may have missed", stopped.stderr.trim() === "", describeStop(stopped));
    ctx.check("the bridge logged no unconfirmed notice", unconfirmed.length === 0, unconfirmed.map((e) => JSON.stringify(e.data)).join("; ") || "none");
  } else {
    const [low, high] = model === "unheard" ? [START_ALLOWANCE_MS - 500, START_ALLOWANCE_MS + SLACK_MS] : [WAIT_CAP_MS - SLACK_MS, WAIT_CAP_MS + SLACK_MS];
    ctx.check(
      model === "unheard" ? "with no speech, the hang-up came once the twelve-second start allowance ran out" : "with speech that never finished, the hang-up came at the thirty-second cap",
      waited !== null && waited >= low && waited <= high,
      `${waitedText} (expected ${String(low)} to ${String(high)} ms)`,
    );
    ctx.check("vox stop said on stderr that the caller may not have heard the notice", stopped.stderr.includes("may not have heard the notice"), describeStop(stopped));
    ctx.check(
      "the bridge logged the notice as unconfirmed",
      unconfirmed.some((e) => (e.data as { notice?: unknown }).notice === true),
      unconfirmed.map((e) => JSON.stringify(e.data)).join("; ") || "no voice.shutdown-notice-unconfirmed",
    );
  }
  ctx.note(`requests: A "${REQUEST_A}" (${call.a}), B "${REQUEST_B}" (${call.b})`);
  await ctx.hangUp();
}

function variant(model: Model, summary: string): Scenario {
  return {
    name: `shell-stop-notice-${model}`,
    summary,
    tiers: ["A"],
    utterance: `${REQUEST_A} [[slnc 1500]] ${REQUEST_B}`,
    // The scratch Claude session stays idle: the scenario plays the shell agent through vox.
    say: "cli",
    caller: "companion-page",
    allowedTools: [],
    timeoutMs: 240_000,
    run: (ctx) => run(ctx, model),
  };
}

const scenarios: Scenario[] = [
  variant("heard", "vox stop waits while a shell call's closing notice, and a late request's refusal, are said in full past twelve seconds, then hangs up."),
  variant("unheard", "vox stop hangs up twelve seconds after a closing notice no speech began, and says on stderr the caller may not have heard it."),
  variant("capped", "vox stop follows a closing notice being said but never waits past thirty seconds from its append."),
];

export default scenarios;
