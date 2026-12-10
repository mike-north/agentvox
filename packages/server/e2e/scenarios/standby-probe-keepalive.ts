/**
 * Compares two quiet intervals after the same greeting without a pending delegation. The second
 * interval adds correlated thinking appends to measure their effect on standby.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations
 */
import type { Scenario, ScenarioContext } from "../harness/scenario.js";
import { at, letters, observedThrough, recordClip, standbyScenario, startSilentCall, until } from "../harness/standby-probe.js";
import type { StandbySideband } from "../harness/standby-sideband.js";

const GREETING = "Hi, just checking the line, no need to do anything.";
const INTERVAL_MS = 5_000;
const HOLD_MS = 30_000;

/** Observe a quiet window after a greeting, with or without experimental appends. */
async function observe(ctx: ScenarioContext, probe: StandbySideband, greeting: Buffer, thinking: boolean): Promise<boolean | null> {
  const { startedAt, seconds } = await ctx.chrome.startMicrophoneClip(greeting);
  const start = startedAt + Math.ceil(seconds * 1_000) + 3_000;
  await until(ctx, start);
  const end = start + HOLD_MS;
  const sent = new Map<string, number>();
  if (thinking) {
    for (let offset = 0; offset < HOLD_MS; offset += INTERVAL_MS) {
      await until(ctx, start + offset);
      if (!observedThrough(ctx, Date.now())) break;
      const id = `standby_keepalive_${String(offset / INTERVAL_MS + 1)}`;
      const time = Date.now();
      if (probe.sendThinking(null, id)) sent.set(id, time);
    }
  }
  await until(ctx, end);
  const greetingEvents = probe.received.filter(({ at }) => at >= startedAt && at < start);
  const input = greetingEvents.flatMap(({ event }) => event.type === "session.input_transcript.delta" ? [event.delta] : []).join("");
  const output = greetingEvents.some(({ event }) => event.type === "session.output_transcript.delta" && event.delta.trim() !== "");
  const active = ctx.bridge.events.findLast((event) => at(event) < start && (event.kind === "voice.paused" || event.kind === "voice.resumed"))?.kind !== "voice.paused";
  const quiet = !probe.received.some(({ at, event }) => at >= start && at < end
    && (event.type === "session.input_transcript.delta" || event.type === "session.output_transcript.delta"))
    && !probe.outputAudioAt.some((time) => time >= start && time < end);
  const clean = !probe.received.some(({ at, event }) => at < end && event.type === "session.delegation.created")
    && !probe.bridgeAppends.some(({ at }) => at < end);
  const accepted = [...sent].filter(([id, time]) =>
    probe.acceptedAppend(id, "thinking", time, Math.min(time + INTERVAL_MS, end), end)).length;
  const cadence = !thinking || (accepted === HOLD_MS / INTERVAL_MS && [...sent.values()].every(
    (time, index) => Math.abs(time - start - index * INTERVAL_MS) < 500));
  const paused = ctx.bridge.events.some((event) => event.kind === "voice.paused" && at(event) >= start && at(event) < end);
  const observed = observedThrough(ctx, end);
  ctx.note(`${thinking ? "Thinking" : "Control"}: greeting answered ${String(output)}, active at start ${String(active)}, quiet ${String(quiet)}, free of bridge appends and delegations ${String(clean)}, observed through end ${String(observed)}, accepted thinking appends ${String(accepted)}, paused ${String(paused)}.`);
  return letters(input).includes("checkingtheline") && output && active && quiet && clean && cadence && observed ? paused : null;
}

const scenario: Scenario = {
  ...standbyScenario,
  name: "standby-probe-keepalive",
  summary: "Measure whether accepted thinking appends defer standby compared with a quiet control without delegation.",
  utterance: GREETING,
  holdSay: false,
  allowedTools: [],
  async run(ctx) {
    const probe = ctx.bridge.standby;
    if (probe === undefined) throw new Error("missing standby sideband");
    const greeting = await recordClip(GREETING);
    const started = await startSilentCall(ctx);
    await until(ctx, started + 6_000);
    const control = await observe(ctx, probe, greeting, false);
    if (control !== true) {
      ctx.noVerdict("the quiet control entered standby", "confounded", "the control did not establish a pause without appends or delegation");
    } else {
      const trial = await observe(ctx, probe, greeting, true);
      if (trial === null) {
        ctx.noVerdict("the thinking cadence was accepted during silence", "confounded", "the trial did not establish six correlated acceptances at the intended cadence in an otherwise quiet interval");
      } else {
        ctx.check("measured standby with accepted thinking appends against a quiet control", true, trial ? "both intervals paused" : "only the control paused");
      }
    }
    await ctx.hangUp();
  },
};

export default scenario;
