/**
 * Measures GPT-Live standby after a greeting that the voice model answers directly. Both a
 * pause and a full quiet interval without a pause are observations when no delegation occurs.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations
 */
import type { Scenario, ScenarioContext } from "../harness/scenario.js";
import { letters, observedThrough, recordClip, standbyScenario, startSilentCall, until } from "../harness/standby-probe.js";
import type { StandbySideband } from "../harness/standby-sideband.js";

const GREETING = "Hi, just checking the line, no need to do anything.";
const FOLLOWUP = "Are you still there?";
const SILENCE_MS = 25_000;
const FOLLOWUP_OBSERVATION_MS = 8_000;
const GREETING_TRANSCRIPT_GRACE_MS = 5_000;

/** Reports the startup wake evidence even when the first resume comes on the follow-up. */
function noteStartup(ctx: ScenarioContext, probe: StandbySideband, speechAt: number, end: number): void {
  const firstResume = probe.received.findIndex(({ at, event }) => at < end && event.type === "session.resumed");
  const resume = probe.received[firstResume];
  if (resume === undefined) {
    ctx.note("First session.resumed absent; startup standby unobserved.");
    return;
  }
  const offset = resume.at - speechAt;
  const pausedAfterSpeech = probe.received.slice(0, firstResume).some(({ at, event }) =>
    at >= speechAt && event.type === "session.paused");
  const startup = offset < 0 ? "resumed before speech" : pausedAfterSpeech
    ? "a pause after greeting onset preceded the first resume" : "first resume followed greeting onset, consistent with startup standby";
  ctx.note(`First session.resumed relative to greeting: ${String(offset)} ms (${startup}).`);
}

const scenario: Scenario = {
  ...standbyScenario,
  name: "standby-probe-idle",
  summary: "Measure GPT-Live idle pause and wake after small talk without a delegation.",
  utterance: GREETING,
  holdSay: false,
  allowedTools: [],
  timeoutMs: 60_000,
  async run(ctx) {
    const probe = ctx.bridge.standby;
    if (probe === undefined) throw new Error("missing standby sideband");
    const greeting = await recordClip(GREETING);
    const followup = await recordClip(FOLLOWUP);
    const started = await startSilentCall(ctx);
    await until(ctx, started + 6_000);
    if (!observedThrough(ctx, Date.now())) {
      ctx.noVerdict("the greeting reached the voice model", "not exercised", "the call ended before the greeting");
      return;
    }
    const { startedAt: speechAt, seconds } = await ctx.chrome.startMicrophoneClip(greeting);
    const silenceAt = speechAt + Math.ceil(seconds * 1_000);
    const quietEnd = silenceAt + SILENCE_MS;
    await until(ctx, quietEnd);
    if (ctx.capReached() || !observedThrough(ctx, Date.now())) {
      noteStartup(ctx, probe, speechAt, Date.now());
      ctx.noVerdict("the idle observation completed", "confounded", "the call ended before the follow-up");
      await ctx.hangUp();
      return;
    }

    const beforeClip = await ctx.chrome.outboundMicrophoneStats();
    const { startedAt: followupAt } = await ctx.chrome.startMicrophoneClip(followup);
    const end = followupAt + FOLLOWUP_OBSERVATION_MS;
    await until(ctx, end);
    const afterClip = await ctx.chrome.outboundMicrophoneStats();
    const followupSent = beforeClip !== null && afterClip !== null && beforeClip.trackId === afterClip.trackId
      && afterClip.packets > beforeClip.packets && afterClip.energy > beforeClip.energy;
    noteStartup(ctx, probe, speechAt, end);
    const transcripts = probe.received.flatMap(({ at, event }, index) =>
      (event.type === "session.input_transcript.delta" || event.type === "session.output_transcript.delta") && event.delta.trim() !== ""
        ? [{ at, type: event.type, delta: event.delta, index }] : []);
    const pauseIndex = probe.received.findIndex(({ at, event }) => at >= silenceAt && at < followupAt && event.type === "session.paused");
    const pause = probe.received[pauseIndex];
    const lastTranscript = transcripts.findLast(({ at, index }) => at >= speechAt && index < pauseIndex);
    const resumes = probe.received.filter(({ at, event }) => at >= silenceAt && at < end && event.type === "session.resumed");
    const firstOutputAudio = probe.outputAudioAt.find((at) => at >= followupAt && at < end);
    const firstOutputTranscript = transcripts.find(({ at, type }) => at >= followupAt && at < end && type === "session.output_transcript.delta");
    ctx.note(`Quiet microphone: ${String(followupAt - silenceAt)} ms. session.paused during silence: ${pause === undefined ? "absent" : `${new Date(pause.at).toISOString()}; ${lastTranscript === undefined ? "no preceding transcript after greeting onset" : `+${String(pause.at - lastTranscript.at)} ms since last input or output transcript`}`}.`);
    ctx.note(`session.resumed from silence through the follow-up window: ${resumes.map(({ at }) => `${String(at - followupAt)} ms`).join(", ") || "absent"} relative to follow-up onset.`);
    ctx.note(`First output after follow-up onset (sideband receipt): audio delta ${firstOutputAudio === undefined ? "absent" : `+${String(firstOutputAudio - followupAt)} ms`}; transcript delta ${firstOutputTranscript === undefined ? "absent" : `+${String(firstOutputTranscript.at - followupAt)} ms`}.`);

    const greetingDeadline = silenceAt + GREETING_TRANSCRIPT_GRACE_MS;
    const greetingInput = transcripts.filter(({ at, type }) =>
      at >= speechAt && at < greetingDeadline && type === "session.input_transcript.delta");
    const greetingHeard = letters(greetingInput.map(({ delta }) => delta).join("")).includes("checkingtheline");
    const greetingAnswered = transcripts.some(({ at, type }) =>
      at >= speechAt && at < greetingDeadline && type === "session.output_transcript.delta");
    const followupHeard = letters(transcripts.filter(({ at, type }) =>
      at >= followupAt && at < end && type === "session.input_transcript.delta").map(({ delta }) => delta).join("")).includes(letters(FOLLOWUP));
    const delegated = probe.received.some(({ at, event }) => at < end && event.type === "session.delegation.created");
    const appended = probe.bridgeAppends.some(({ at }) => at < end);
    const lateInput = transcripts.some(({ at, type }) => at >= greetingDeadline && at < followupAt && type === "session.input_transcript.delta");
    const idleThreshold = followupAt - standbyScenario.standbyProbe.idleTimeoutS * 1_000;
    const lateOutput = transcripts.some(({ at, type }) => at >= idleThreshold && at < followupAt && type === "session.output_transcript.delta")
      || probe.outputAudioAt.some((at) => at >= idleThreshold && at < followupAt);
    const completed = !ctx.capReached() && observedThrough(ctx, end);
    if (delegated || appended || lateInput || lateOutput || !completed) {
      ctx.noVerdict("the idle observation completed without other activity", "confounded", `delegation observed: ${String(delegated)}; bridge append observed: ${String(appended)}; late input during silence: ${String(lateInput)}; output within one idle timeout of follow-up: ${String(lateOutput)}; call outlasted window: ${String(completed)}`);
    } else if (!greetingHeard || !greetingAnswered || (!followupHeard && !followupSent)) {
      ctx.noVerdict("the greeting and follow-up exercised the voice model", "not exercised", `greeting transcribed: ${String(greetingHeard)}; greeting answered: ${String(greetingAnswered)}; follow-up transcribed: ${String(followupHeard)}; outbound clip evidence: ${String(followupSent)}`);
    } else {
      ctx.check("measured standby after small talk without delegation", true, "observed 25 s of silence and 8 s from the follow-up clip");
      const firstResumeAfterPause = pause === undefined ? undefined : probe.received.slice(pauseIndex + 1)
        .find(({ at, event }) => at < end && event.type === "session.resumed");
      ctx.check("paused during silence and resumed after follow-up speech", firstResumeAfterPause !== undefined && firstResumeAfterPause.at >= followupAt,
        firstResumeAfterPause === undefined ? "no pause followed by a resume in the observation window" : `first resume after pause: ${String(firstResumeAfterPause.at - followupAt)} ms from follow-up onset`);
    }
    await ctx.hangUp();
  },
};

export default scenario;
