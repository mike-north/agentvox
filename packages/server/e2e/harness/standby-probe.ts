/**
 * Shared setup and evidence for the Tier B standby probes. A silent microphone plays only the
 * clips the probe schedules, so the first wake and any wake after an append have known speech
 * boundaries. Each probe decides whether its own observation window was exercised.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { LoggedEvent } from "../../src/observability/events.js";
import { BRANCH_QUESTION, GIT_READS, SAY_TOOL } from "./branch-question.js";
import { callHasEnded } from "./call-end.js";
import type { Scenario, ScenarioContext } from "./scenario.js";
import type { StandbySideband } from "./standby-sideband.js";
import { exec, synthesizeClip } from "./system.js";

export const standbyScenario = {
  tiers: ["B"],
  standbyProbe: { idleTimeoutS: 8 },
  utterance: BRANCH_QUESTION,
  say: "mcp",
  caller: "companion-page",
  holdSay: true,
  allowedTools: [...GIT_READS, SAY_TOOL.mcp],
  timeoutMs: 180_000,
} as const satisfies Omit<Scenario, "name" | "summary" | "run">;

export const at = (event: LoggedEvent): number => Date.parse(event.ts);

/** Waits for a wall-clock boundary within a call, including time already spent reading evidence. */
export async function until(ctx: ScenarioContext, time: number): Promise<void> {
  await sleep(Math.max(0, time - Date.now()), undefined, { signal: ctx.signal });
}

/** The only timeout here is absence of evidence. A scenario abort still propagates. */
export async function firstEvent(ctx: ScenarioContext, match: (e: LoggedEvent) => boolean, deadline: number): Promise<LoggedEvent | undefined> {
  while (Date.now() < deadline && !callHasEnded(ctx.bridge.events)) {
    const event = ctx.bridge.events.find((entry) => at(entry) <= deadline && match(entry));
    if (event !== undefined) return event;
    await until(ctx, Math.min(deadline, Date.now() + 50));
  }
  return ctx.bridge.events.find((e) => at(e) <= deadline && match(e));
}

/** A recording that plays once into the silent microphone at a scenario-chosen instant. */
export async function recordClip(text: string): Promise<Buffer> {
  const dir = mkdtempSync(join(tmpdir(), "vox-e2e-standby-"));
  const wav = join(dir, "speech.wav");
  await synthesizeClip(text, join(dir, "speech.aiff"), wav);
  return readFileSync(wav);
}

export interface StandbyCall {
  readonly probe: StandbySideband;
  readonly handover: LoggedEvent;
  readonly request: string;
  readonly branch: string;
}

/** Opens a call with a silent microphone and returns the bridge's call-start timestamp. */
export async function startSilentCall(ctx: ScenarioContext): Promise<number> {
  await ctx.chrome.silenceMicrophoneOnNextPage();
  await ctx.chrome.navigate(`http://127.0.0.1:${String(ctx.bridge.port)}/`);
  await ctx.startCall();
  const started = ctx.bridge.events.find((e) => e.kind === "voice.started");
  if (started === undefined) throw new Error("standby probe has no call start event");
  return at(started);
}

/** Starts with demonstrable silence and hands over the same spoken question as what-branch. */
export async function beginProbe(ctx: ScenarioContext): Promise<StandbyCall | null> {
  const probe = ctx.bridge.standby;
  if (probe === undefined) throw new Error("missing standby sideband");
  const question = await recordClip(BRANCH_QUESTION);
  const branch = (await exec("git", ["branch", "--show-current"], { cwd: ctx.sessionCwd })).trim();
  if (branch === "") throw new Error("scratch checkout has no branch name");
  const started = await startSilentCall(ctx);
  // Leave room under Tier B's cap for a late pause, the full quiet window and the follow-up.
  const handoverDeadline = started + 14_000;
  await until(ctx, started + 6_000);
  const beforeSpeech = ctx.bridge.events.at(-1)?.seq ?? 0;
  const { startedAt: speechAt } = await ctx.chrome.startMicrophoneClip(question);
  const handover = await firstEvent(ctx, (e) => e.kind === "request.handed-over", handoverDeadline);
  const resume = ctx.bridge.events.find((e) => e.kind === "voice.resumed");
  ctx.note(`First resume: ${resume?.ts ?? "none observed"}; first microphone clip started at ${new Date(speechAt).toISOString()}; resume after playback started: ${resume === undefined ? "unobserved" : String(at(resume) >= speechAt)}.`);
  const questionHeard = probe.received.flatMap(({ at: received, event }) =>
    event.type === "session.input_transcript.delta" && received >= speechAt ? [event.delta] : []).join("");
  if (handover?.request === undefined || handover.seq <= beforeSpeech || at(handover) < speechAt || !/\bbranch\b/i.test(questionHeard)) {
    ctx.noVerdict("the branch question reached Claude", "not exercised", "no hand-over attributable to the question in the first 14 s of the call");
    return null;
  }
  return { probe, handover, request: handover.request, branch };
}

/** Whether the call was still observable at the end of a measurement interval. */
export function observedThrough(ctx: ScenarioContext, deadline: number): boolean {
  return !callHasEnded(ctx.bridge.events.filter((e) => at(e) <= deadline));
}

/** Branch names are often rendered as words with their punctuation omitted. */
export const letters = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]/g, "");
