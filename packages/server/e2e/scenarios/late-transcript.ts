/**
 * Bug: a new request swallowed as a repeat. While one request was in flight, the user asked for
 * something else, and GPT-Live delegated it before that utterance's transcript fragment arrived.
 * The cut claimed none of the user's words, fell back to the latest turn (the request in flight)
 * and was taken for the model delegating that request again: nothing reached Claude, the model was
 * told the request was already with Claude, and the real words arrived 400 ms later with no
 * request to join.
 *
 * The requirement: a delegation whose words arrive after it is handed over with those words, and
 * is not recorded as a repeat. Transcript "delivery can be uneven" (Live conversations guide), so
 * the bridge waits a bounded time for words before deciding.
 *
 * Tier A only: the stand-in places the delegation and the late fragment. How often the real model
 * delegates before an utterance's transcript exists is measured by `request.delegation-timing` on
 * real calls.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations ("Transcript deltas")
 * @see https://developers.openai.com/api/docs/guides/live-delegation
 */
import type { LoggedEvent } from "../../src/observability/events.js";
import type { Scenario } from "../harness/scenario.js";

const REQUEST_A = "Wait twenty seconds with sleep, then tell me which branch this checkout is on.";
const REQUEST_B = "and also update the changelog";
/** How long after A's words B is delegated: well past the 900 ms turn gap, so nothing of A's turn is open. */
const B_AFTER_A_MS = 6_000;

/** The user's words of a handed-over request, as the event's message quotes them (≤ 80 chars). */
function quoted(event: LoggedEvent): string {
  return /"(.*)"; waiting/u.exec(event.msg)?.[1] ?? "";
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const scenario: Scenario = {
  name: "late-transcript",
  summary: "A new request delegated before its transcript arrives, while another runs, reaches Claude with its words and is not taken for a repeat.",
  tiers: ["A"],
  utterance: REQUEST_A,
  say: "mcp",
  caller: "companion-page",
  allowedTools: ["Bash(sleep:*)", "Bash(git branch:*)", "mcp__vox__say"],
  timeoutMs: 180_000,
  async run(ctx) {
    const standIn = ctx.standIn;
    if (standIn === null) throw new Error("late-transcript runs in Tier A only");
    await ctx.startCall();
    await standIn.waitForSpeech(50, 30_000);

    standIn.userSays(REQUEST_A, { spokenForMs: 1500 });
    const aSaidAt = standIn.nowMs();
    const a = standIn.delegate(aSaidAt);
    await ctx.waitForEvent("A taken up", (e) => e.kind === "request.taken-up" && e.request === a);
    // B comes six seconds after A's words, far outside the turn gap: nothing of A's turn is open.
    await pause(Math.max(0, aSaidAt + B_AFTER_A_MS - standIn.nowMs()));
    const aAnswered = ctx.bridge.events.some((e) => e.kind === "tool.say.received" && e.request === a);
    ctx.check("A is still in flight when B is delegated (the situation under test)", !aAnswered, `A ${a} answered before B: ${String(aAnswered)}`);

    // B: the model delegates at the end of the user's words, and their fragment arrives 400 ms later.
    const t = standIn.nowMs();
    const b = standIn.delegate(t);
    await pause(400);
    standIn.userFragment(REQUEST_B, t - 1700, t - 100);

    const outcome = await ctx.waitForEvent(
      "B handed over, or taken for a repeat",
      (e) => e.request === b && (e.kind === "request.handed-over" || e.kind === "request.repeated" || e.kind === "request.no-text"),
      15_000,
    );
    const words = outcome.kind === "request.handed-over" ? quoted(outcome) : "";
    ctx.check("B reached Claude with its own words", words.includes("update the changelog"), `${b}: ${outcome.kind} "${words}"`);
    const repeated = ctx.bridge.events.some((e) => e.kind === "request.repeated" && e.request === b);
    ctx.check("B was not taken for a repeat of A", !repeated, `request.repeated for ${b}: ${String(repeated)}`);
    const timing = ctx.bridge.events.find((e) => e.kind === "request.delegation-timing" && e.request === b);
    ctx.note(`B's delegation: ${timing?.msg ?? "no timing event"}`);
    const settled = ctx.bridge.events.filter((e) => e.kind === "request.settled");
    ctx.note(`settled: ${settled.map((e) => `${e.request ?? "?"} ${JSON.stringify(e.data)}`).join("; ") || "none"}`);
    await ctx.hangUp();
  },
};

export default scenario;
