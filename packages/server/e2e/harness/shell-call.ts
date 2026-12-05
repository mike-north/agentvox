/**
 * The shared part of the call loop's shell-agent scenarios: a call on a shell session with two
 * spoken requests, the first taken by the agent and the second left queued; reading what the
 * bridge appended to the call; and the stand-in speaking an append aloud, attributed to it, as
 * GPT-Live attributes speech to the client event that caused it.
 *
 * It owns no process: the shell agent runs through the runner's `vox`, and the call is the
 * runner's. What the agent replies and when, and whether the "model" speaks an append, are each
 * scenario's script; this module only gives them names.
 *
 * @see ../../../../docs/superpowers/specs/2026-12-02-shell-agent-sessions.md
 * @see https://developers.openai.com/api/docs/guides/live-conversations ("Transcript deltas")
 */
import { isCallEnd } from "./call-end.js";
import type { ScenarioContext } from "./scenario.js";
import { ShellAgent, type ShellRequest } from "./shell-agent.js";
import type { RecordedCommand, VoiceStandIn } from "./voice-stand-in.js";

/** The first request: the agent takes it. */
export const REQUEST_A = "Check whether the release build passed.";
/** The second request: it waits in the queue behind the first. */
export const REQUEST_B = "Then look at the open pull requests.";
/** The sentence the bridge's stop notice opens with (`shell/disposition.ts`). */
export const STOP_OPENING = "I can’t take any more requests.";
/** The sentence the bridge's stop notice closes with. */
export const STOP_CLOSING = "The bridge is stopping.";
/** The sentence the bridge's session-end notice opens with. */
export const END_OPENING = "The shell session ended.";
/** How a notice words a request that was still queued when the session ended or the bridge stopped. */
export const DROPPED = "was dropped from the queue";
/** How a notice words a request the agent took and never answered. */
export const HANDED_OFF = "was handed to the host transport";

const APPEND = "session.commentary.append";

/** A call on a shell session, with request A taken by the agent and request B queued. */
export interface ShellCall {
  readonly standIn: VoiceStandIn;
  readonly agent: ShellAgent;
  /** The stand-in's delegation ids for A and B. */
  readonly a: string;
  readonly b: string;
  /** Request A as `vox listen` handed it to the agent. */
  readonly taken: ShellRequest;
}

/**
 * Binds a shell session, places the call, has the user ask A and then B, and has the agent take
 * A with `vox listen`. Records the checks a later failure would otherwise hide behind.
 */
export async function shellCallWithTwoRequests(ctx: ScenarioContext): Promise<ShellCall> {
  const standIn = ctx.standIn;
  if (standIn === null) throw new Error("a shell-call scenario needs the stand-in (Tier A)");
  const agent = await ShellAgent.start(ctx.vox);
  ctx.note(`shell session ${agent.sessionId} bound`);
  await ctx.startCall();
  await standIn.waitForSpeech(50, 30_000);
  standIn.userSays(REQUEST_A, { spokenForMs: 1500 });
  const a = standIn.delegate();
  const taken = await agent.listen(30);
  ctx.check(
    "the agent's vox listen handed it the user's first request",
    taken?.exchange.some((line) => line.speaker === "user" && line.text.includes(REQUEST_A)) === true,
    taken === null ? "vox listen timed out after 30 s" : `request ${taken.id}: ${JSON.stringify(taken.exchange)}`,
  );
  if (taken === null) throw new Error("the agent never got request A");
  await pause(1500);
  standIn.userSays(REQUEST_B, { spokenForMs: 1500 });
  const b = standIn.delegate();
  await ctx.waitForEvent("B to reach the shell queue", (e) => e.kind === "request.handed-over" && e.request === b, 15_000);
  return { standIn, agent, a, b, taken };
}

/** Every commentary append the bridge sent the "model" whose text holds `text`, in order. */
export function appendsHolding(standIn: VoiceStandIn, text: string): RecordedCommand[] {
  return standIn.record.commands.filter((c) => c.type === APPEND && c.content?.includes(text) === true);
}

/** Every commentary append the bridge sent, in order. */
export function appends(standIn: VoiceStandIn): RecordedCommand[] {
  return standIn.record.commands.filter((c) => c.type === APPEND);
}

/** Waits for the first commentary append holding `text`, and when the scenario saw it. */
export async function appendHolding(standIn: VoiceStandIn, text: string, timeoutMs: number): Promise<{ readonly command: RecordedCommand; readonly seenAt: number }> {
  const command = await standIn.waitForCommand(`an append holding "${text}"`, (c) => c.type === APPEND && c.content?.includes(text) === true, timeoutMs);
  return { command, seenAt: Date.now() };
}

/**
 * What an append asks the model to say aloud: a notice's text follows a one-line instruction to
 * the model, and a reply is the text alone.
 */
export function spokenPart(command: RecordedCommand): string {
  const content = command.content ?? "";
  const instruction = content.indexOf("Speak this whole notice aloud exactly as written.\n");
  return instruction < 0 ? content : content.slice(content.indexOf("\n", instruction) + 1);
}

/** Whether the call the scenario placed is over. */
export function callIsOver(ctx: ScenarioContext): boolean {
  return ctx.bridge.events.some(isCallEnd);
}

/** How the stand-in speaks an append: how many words a transcript fragment carries, and how far apart. */
export interface SpeakingPace {
  readonly wordsPerFragment: number;
  readonly fragmentMs: number;
}

/**
 * The stand-in speaks `text` aloud as the model's answer to `command`: output transcript
 * fragments of a few words, each attributed to the append's `event_id` and spanning its own time
 * on the call's timeline, sent as they would be spoken. Stops early, without failing, if the call
 * ends. Returns when the last fragment was sent.
 */
export async function speakAttributed(ctx: ScenarioContext, standIn: VoiceStandIn, command: RecordedCommand, text: string, pace: SpeakingPace): Promise<number> {
  const answering = command.eventId;
  if (answering === null) throw new Error(`the ${command.type} append carried no event_id to attribute speech to`);
  const words = text.split(/\s+/).filter((w) => w !== "");
  for (let i = 0; i < words.length; i += pace.wordsPerFragment) {
    if (callIsOver(ctx) || ctx.signal.aborted) break;
    try {
      const start = standIn.nowMs();
      standIn.voiceFragment(`${words.slice(i, i + pace.wordsPerFragment).join(" ")} `, start, start + pace.fragmentMs - 50, answering);
    } catch {
      // The stand-in saw the call close before the bridge logged its end: nothing more to say.
      break;
    }
    await pause(pace.fragmentMs);
  }
  return Date.now();
}

export function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
