/**
 * Measures whether five-second thinking appends defer GPT-Live's idle pause while a reply is
 * held at Claude's say gate. Both a pause and an uninterrupted active interval are observations.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations
 */
import type { Scenario } from "../harness/scenario.js";
import { at, beginProbe, observedThrough, standbyScenario, until } from "../harness/standby-probe.js";

const INTERVAL_MS = 5_000;
const HOLD_MS = 30_000;

const scenario: Scenario = {
  ...standbyScenario,
  name: "standby-probe-keepalive",
  summary: "Measure whether GPT-Live pauses while a pending request receives thinking appends every five seconds.",
  async run(ctx) {
    const call = await beginProbe(ctx);
    if (call === null) {
      await ctx.hangUp();
      return;
    }
    const { probe, handover, request } = call;
    const gateDeadline = at(handover) + 15_000;
    while (!ctx.session.isSayWaiting() && Date.now() < gateDeadline && observedThrough(ctx, Date.now())) {
      await until(ctx, Date.now() + 50);
    }
    if (!ctx.session.isSayWaiting()) {
      ctx.noVerdict("Claude's reply was held", "not exercised", "say did not reach the gate within 15 s of hand-over");
      ctx.session.releaseSay();
      await ctx.hangUp();
      return;
    }
    const start = Date.now();
    const beforeHold = ctx.bridge.events.at(-1)?.seq ?? handover.seq;
    const initialState = ctx.bridge.events.findLast((e) => e.kind === "voice.resumed" || e.kind === "voice.paused");
    const startedActive = initialState?.kind !== "voice.paused";
    const sent = new Map<string, number>();
    for (let offset = 0; offset < HOLD_MS; offset += INTERVAL_MS) {
      await until(ctx, start + offset);
      if (!observedThrough(ctx, Date.now())) break;
      const id = `standby_keepalive_${String(offset / INTERVAL_MS + 1)}`;
      const now = Date.now();
      if (probe.sendThinking(request, id)) sent.set(id, now);
    }
    const end = start + HOLD_MS;
    await until(ctx, end);
    ctx.session.releaseSay();
    const pause = ctx.bridge.events.find((e) => e.seq > beforeHold && at(e) < end && e.kind === "voice.paused");
    const acknowledged = new Set(probe.received.flatMap(({ at: received, event }) =>
      event.type === "session.thinking.appended" && received < end && event.client_event_id !== undefined && sent.has(event.client_event_id)
        ? [event.client_event_id] : []));
    const rejected = probe.received.some(({ event }) => event.type === "error" && event.client_event_id !== undefined && sent.has(event.client_event_id));
    const heardSpeech = probe.received.some(({ at: received, event }) => received >= start && received < end && event.type === "session.input_transcript.delta");
    const bridgeAppends = probe.bridgeAppends.filter((append) => append.at >= start && append.at < end);
    const onCadence = sent.size === HOLD_MS / INTERVAL_MS && [...sent.values()].every((time, index) => Math.abs(time - start - index * INTERVAL_MS) < 500);
    ctx.note(`State at gate: ${initialState?.kind ?? "active from session start"}; thinking commands handed to the sideband at ${[...sent.values()].map((time) => `+${String(time - start)} ms`).join(", ") || "none"}; ${String(acknowledged.size)} correlated acknowledgements by end of hold.`);
    ctx.note(pause === undefined ? "No session.paused observed during the hold." : `Session paused during hold at ${pause.ts} (+${String(at(pause) - start)} ms).`);
    if (!startedActive || !onCadence || rejected || heardSpeech || bridgeAppends.length > 0 || !observedThrough(ctx, end)) {
      ctx.noVerdict("the thinking cadence covered a hold that started active", "confounded", `state at start: ${initialState?.kind ?? "active from session start"}; sends on cadence: ${String(onCadence)}; rejection observed: ${String(rejected)}; input transcript during hold: ${String(heardSpeech)}; other bridge appends: ${bridgeAppends.map((append) => append.type).join(", ") || "none"}; call outlasted window: ${String(observedThrough(ctx, end))}`);
    } else {
      ctx.check("measured standby during the full thinking cadence", true, "six thinking appends during the 30 s gate hold");
    }
    await ctx.hangUp();
  },
};

export default scenario;
