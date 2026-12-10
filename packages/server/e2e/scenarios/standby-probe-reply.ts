/**
 * Measures what GPT-Live does with a terminal say appended in standby, first in silence and
 * then after a follow-up clip. A missing pause or interrupted window yields no verdict.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations
 */
import type { Scenario } from "../harness/scenario.js";
import { at, beginProbe, firstEvent, letters, observedThrough, recordClip, standbyScenario, until } from "../harness/standby-probe.js";
import type { StandbySideband } from "../harness/standby-sideband.js";
import { sendTerminalNote } from "./standby-note.js";

const REPLY = "The terminal probe is a cobalt lighthouse.";
const MARKER = "cobalt lighthouse";
const SILENCE_MS = 30_000;
const FOLLOWUP_OFFSET_MS = SILENCE_MS + 500;
const FOLLOWUP_OBSERVATION_MS = 6_000;

/** Reports first transcript receipt and onset of an output segment containing the terminal reply's distinctive words. */
function output(probe: StandbySideband, marker: string, start: number, end: number, append: number): { matched: boolean; summary: string } {
  const deltas = probe.received.flatMap(({ at: received, event }) =>
    event.type === "session.output_transcript.delta" && received >= start && received < end && event.delta.trim() !== ""
      ? [{ received, event }] : []);
  const segments: { first: number; endMs: number; text: string }[] = [];
  for (const { received, event } of deltas) {
    const last = segments.at(-1);
    if (last === undefined || event.start_ms - last.endMs > 500) {
      segments.push({ first: received, endMs: event.end_ms, text: event.delta });
    } else {
      last.endMs = event.end_ms;
      last.text += event.delta;
    }
  }
  const reply = segments.find(({ text }) => letters(text).includes(letters(marker)));
  const first = deltas[0];
  return {
    matched: reply !== undefined,
    summary: `first output transcript delta ${first === undefined ? "absent" : `+${String(first.received - append)} ms`}; transcript segment naming the terminal marker ${reply === undefined ? "absent" : `started +${String(reply.first - append)} ms`} from append`,
  };
}

const scenario: Scenario = {
  ...standbyScenario,
  name: "standby-probe-reply",
  holdSay: false,
  summary: "Measure whether a reply append wakes GPT-Live in standby, and whether later user speech makes it speak the reply.",
  async run(ctx) {
    const followup = await recordClip("Are you there?");
    const call = await beginProbe(ctx);
    if (call === null) {
      await ctx.hangUp();
      return;
    }
    const { handover, request, probe } = call;
    const turnEnded = await firstEvent(ctx, (e) => e.seq > handover.seq && e.kind === "request.turn-ended" && e.request === request, at(handover) + 20_000);
    const pause = turnEnded === undefined ? undefined
      : await firstEvent(ctx, (e) => e.seq > turnEnded.seq && e.kind === "voice.paused", at(turnEnded) + 18_000);
    if (pause === undefined) {
      ctx.noVerdict("a terminal reply was delivered in standby", "not exercised", turnEnded === undefined ? "the first delegation did not settle" : "no pause after the first delegation settled");
      await ctx.hangUp();
      return;
    }
    const transitionBeforeSend = ctx.bridge.events.findLast((e) => e.kind === "voice.paused" || e.kind === "voice.resumed");
    if (transitionBeforeSend?.seq !== pause.seq) {
      ctx.noVerdict("a terminal reply was delivered in standby", "confounded", "the observed pause ended before the terminal send");
      await ctx.hangUp();
      return;
    }
    const beforeSendSeq = ctx.bridge.events.at(-1)?.seq ?? pause.seq;
    const sentFromTerminalAt = Date.now();
    await sendTerminalNote({
      checkout: ctx.checkout, cwd: ctx.sessionCwd, home: ctx.session.bridgeHome,
      port: ctx.bridge.port, sessionId: ctx.session.sessionId,
    }, REPLY);
    await firstEvent(ctx, (e) => e.seq > beforeSendSeq && e.kind === "voice.append-while-paused", sentFromTerminalAt + 3_000);
    const append = probe.commentary.find(({ at, event }) => at >= sentFromTerminalAt && letters(event.content).includes(letters(MARKER)));
    const sent = append === undefined ? undefined : await firstEvent(ctx, (e) => e.seq > beforeSendSeq
      && e.kind === "voice.command.sent" && (e.data as { clientEventId?: unknown }).clientEventId === append.event.event_id,
    sentFromTerminalAt + 3_000);
    if (sent === undefined || append === undefined) {
      ctx.noVerdict("the terminal reply was appended", "not exercised", "no correlated commentary append naming the terminal marker");
      await ctx.hangUp();
      return;
    }
    const lastTransition = ctx.bridge.events.findLast((e) => e.seq < sent.seq && (e.kind === "voice.paused" || e.kind === "voice.resumed"));
    ctx.note(`Last standby transition at append: ${lastTransition === undefined ? "none observed" : `${lastTransition.kind} at ${lastTransition.ts}`}.`);
    const silentEnd = append.at + SILENCE_MS;
    await until(ctx, append.at + FOLLOWUP_OFFSET_MS);
    const resumed = ctx.bridge.events.find((e) => e.seq > sent.seq && e.kind === "voice.resumed" && at(e) < silentEnd);
    ctx.note(`Append at ${new Date(append.at).toISOString()}; session.resumed in the 30 s silent window: ${resumed === undefined ? "absent" : `+${String(at(resumed) - append.at)} ms (${resumed.ts})`}.`);
    ctx.note(`Silent window: ${output(probe, MARKER, append.at, silentEnd, append.at).summary}. Timing is sideband transcript receipt; the probe does not sample speaker playback.`);
    const unexpectedSpeech = probe.received.some(({ at: received, event }) =>
      received >= append.at && received < silentEnd && event.type === "session.input_transcript.delta");
    if (ctx.capReached() || !observedThrough(ctx, Date.now())) {
      ctx.noVerdict("the silent and follow-up windows were observed", "confounded", "the call ended before the follow-up clip");
      await ctx.hangUp();
      return;
    }
    const { startedAt: followupAt } = await ctx.chrome.startMicrophoneClip(followup);
    const end = followupAt + FOLLOWUP_OBSERVATION_MS;
    await until(ctx, end);
    const followupWords = probe.received.flatMap(({ at: received, event }) =>
      received >= followupAt && received < end && event.type === "session.input_transcript.delta" ? [event.delta] : []).join("");
    const heardFollowup = letters(followupWords).includes("areyouthere");
    const otherReply = probe.commentary.some(({ at: received, event }) =>
      received >= append.at && received < end && !letters(event.content).includes(letters(MARKER)));
    const accepted = probe.acceptedAppend(append.event.event_id, "commentary", append.at, silentEnd, end);
    const rejected = probe.received.some(({ at: received, event }) =>
      received >= append.at && received < end && event.type === "error" &&
      (event.error.client_event_id ?? event.client_event_id) === append.event.event_id);
    const followupResume = ctx.bridge.events.find((e) => e.kind === "voice.resumed" && at(e) >= followupAt && at(e) < end);
    const afterWake = output(probe, MARKER, followupAt, end, append.at);
    ctx.note(`Correlated append accepted during silence: ${String(accepted)}. Output between the window and follow-up: ${output(probe, MARKER, silentEnd, followupAt, append.at).summary}.`);
    ctx.note(`Follow-up played +${String(followupAt - append.at)} ms from append; follow-up transcribed: ${String(heardFollowup)}; session.resumed after follow-up: ${followupResume?.ts ?? "absent"}; ${afterWake.summary}.`);
    if (lastTransition?.seq !== pause.seq || unexpectedSpeech || !heardFollowup || otherReply || !observedThrough(ctx, end)) {
      ctx.noVerdict("the standby observation completed", "confounded", `uninterrupted standby before append: ${String(lastTransition?.seq === pause.seq)}; input transcript during silence: ${String(unexpectedSpeech)}; follow-up transcribed: ${String(heardFollowup)}; other commentary append: ${String(otherReply)}; call outlasted window: ${String(observedThrough(ctx, end))}`);
    } else {
      ctx.check("the terminal append left the call paused during silence", resumed === undefined, resumed?.ts ?? "no resume observed");
      ctx.check("follow-up speech resumed the call", followupResume !== undefined, followupResume?.ts ?? "no resume observed");
      ctx.check("the provider did not reject the terminal append", !rejected, rejected ? "correlated provider error" : "no correlated error observed");
      ctx.check("the post-wake transcript contains the terminal note", afterWake.matched, afterWake.summary);
    }
    await ctx.hangUp();
  },
};

export default scenario;
