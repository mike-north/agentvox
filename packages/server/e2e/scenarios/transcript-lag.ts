/**
 * How late GPT-Live's transcript of the user's final words reaches the bridge after it delegates
 * the request, measured on the real model. The bridge holds a request whose delegation fell
 * inside an open user turn until the turn ends (`DEFAULT_SPEECH_SETTLE` in
 * `core/delegation-router.ts`); this measures the lag that wait has to cover, so its quiet window
 * and cap are set from data.
 *
 * Three short questions, each ending on a word the model may delegate inside, a few seconds apart;
 * each delegation's lag comes from the bridge's own telemetry (`request.settled`,
 * `request.late-speech`). The protocol documents transcript timing as approximate and its
 * delivery as uneven, so only a measurement can say how late the final fragment comes.
 *
 * Tier B only: Tier A's stand-in places fragments where the scenario says, so it measures nothing.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations
 * @see https://developers.openai.com/api/docs/guides/live-delegation
 */
import { describeLags, finalWordLags } from "../harness/run-checks.js";
import type { Scenario } from "../harness/scenario.js";

const QUESTIONS = [
  "Which branch is this checkout on?",
  "How many commits does it have ahead of main?",
  "Is the working tree clean?",
];

const scenario: Scenario = {
  name: "transcript-lag",
  summary: "Measures how late the real model's transcript of a request's final words arrives after it delegates the request.",
  tiers: ["B"],
  utterance: QUESTIONS.join(" [[slnc 5000]] "),
  say: "mcp",
  caller: "companion-page",
  allowedTools: ["Bash(git branch:*)", "Bash(git rev-list:*)", "Bash(git status:*)", "mcp__vox__say"],
  timeoutMs: 150_000,
  async run(ctx) {
    await ctx.startCall();
    const seen = new Set<string>();
    const deadline = Date.now() + 60_000;
    while (seen.size < QUESTIONS.length && Date.now() < deadline) {
      const next = await ctx
        .waitForEvent("the next delegation", (e) => e.kind === "request.handed-over" && e.request !== undefined && !seen.has(e.request), deadline - Date.now())
        .catch(() => null);
      if (next?.request === undefined) break;
      seen.add(next.request);
    }
    // Late fragments for the last request arrive after its hand-over.
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const lags = finalWordLags(ctx.bridge.events);
    ctx.check("the model delegated the spoken questions", lags.length > 0, `${String(lags.length)} of ${String(QUESTIONS.length)} handed over`);
    ctx.note(describeLags(lags));
    await ctx.hangUp();
  },
};

export default scenario;
