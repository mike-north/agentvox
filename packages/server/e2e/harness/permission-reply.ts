/**
 * The Tier A flow shared by the scenarios about a permission request that arrives while one of
 * Claude's replies is being spoken, and the checks on what the user then hears.
 *
 * The stand-in (`reply-speech.ts`) speaks the reply; Claude Code asks for a command part-way; the
 * permission is answered in the terminal; Claude then sends its follow-up reply ("Done…"). What
 * the user must hear, whichever way the reply went: the reply to its end, before Claude's
 * follow-up, and only once when it was heard whole the first time.
 *
 * Responsible for driving that call and recording its checks and notes. Not responsible for the
 * scenario's request or tools (each scenario's own), or for Tier B.
 *
 * @see https://developers.openai.com/api/docs/guides/live-delegation ("Send progress and results")
 */
import type { LoggedEvent } from "../../src/observability/events.js";
import { isPermissionAnnouncement, ReplySpeaker, speakableResult, type ReplySpeakerOptions, type SpokenCommentary } from "./reply-speech.js";
import type { ScenarioContext } from "./scenario.js";

/** The reply's last word: hearing it means the reply was spoken to its end. */
export const LAST_WORD = /\bfifteen\b/iu;

/** Claude Code's permission dialog on the scratch terminal. */
const PERMISSION_DIALOG = /Do you want to/u;

export function at(e: LoggedEvent): number {
  return Date.parse(e.ts);
}

/** Answers Claude Code's own dialog in the terminal (its first option, Yes). */
export async function answerInTerminal(ctx: ScenarioContext): Promise<void> {
  await ctx.session.waitForScreen("the permission dialog", PERMISSION_DIALOG, 30_000, ctx.signal);
  await ctx.session.pressKeys("enter");
  const withdrawn = await ctx.waitForEvent("the permission answered", (e) => e.kind === "permission.withdrawn", 20_000).catch(() => null);
  ctx.check("the permission was answered in the terminal", withdrawn !== null, withdrawn === null ? "no permission.withdrawn within 20 s of pressing Yes" : `${withdrawn.kind} at ${withdrawn.ts}`);
}

/** The bridge's appends from the reply's commentary on, as offsets from it, for the report. */
export function timeline(ctx: ScenarioContext, from: number): string {
  return ctx.bridge.events
    .filter((e) => at(e) >= from && (e.kind === "voice.command.sent" || e.kind.startsWith("permission.") || e.kind.startsWith("request.reply-")))
    .map((e) => `+${String(at(e) - from)} ms ${e.kind}${e.kind === "voice.command.sent" ? ` ${String((e.data as { kind?: unknown }).kind)}` : ""}`)
    .join("; ");
}

/** One spoken item for the report: whether it was cut, and its end, where the evidence is. */
function describe(s: SpokenCommentary): string {
  const end = s.spoken.length > 70 ? `…${s.spoken.slice(-70)}` : s.spoken;
  return `${s.cut ? "CUT" : "whole"}: "${end}"`;
}

/** What the stand-in should do in the reply, and whether the scenario expects the question to cut it. */
export interface PermissionReplyOptions {
  readonly speaker?: ReplySpeakerOptions;
  /** True: the stand-in's pause lets the question go mid-reply, and the reply must come back whole. */
  readonly expectCut: boolean;
}

/** Tier A: the stand-in speaks the reply while Claude Code asks for a command, then what follows. */
export async function permissionMidReply(ctx: ScenarioContext, request: string, options: PermissionReplyOptions): Promise<void> {
  const standIn = ctx.standIn;
  if (standIn === null) throw new Error("permissionMidReply() needs the stand-in");
  await standIn.waitForSpeech(50, 30_000);
  standIn.userSays(request);
  const a = standIn.delegate();
  const speaker = new ReplySpeaker(standIn, ctx.signal, options.speaker);
  try {
    const reply = await standIn.waitForCommand("the reply", (c) => c.type === "session.commentary.append" && c.delegationId === a && !isPermissionAnnouncement(c.content ?? ""), 90_000);
    const replyText = speakableResult(reply.content ?? "");
    ctx.check("the reply ends with the count to fifteen (the reply under test)", LAST_WORD.test(replyText), replyText);
    const sentAt = at(await ctx.waitForEvent("the reply sent", (e) => e.kind === "voice.command.sent" && e.request === a && (e.data as { kind?: unknown }).kind === "commentary"));
    const held = await ctx.waitForEvent("the permission request", (e) => e.kind === "permission.held", 60_000);
    const midReply = speaker.speaking === reply;
    ctx.check("the permission request arrived while the reply was being spoken (the situation under test)", midReply, `permission held ${String(at(held) - sentAt)} ms after the reply was sent; the stand-in was ${midReply ? "speaking the reply" : speaker.speaking === null ? "silent" : "speaking something else"}`);
    await standIn.waitForCommand("the permission question", (c) => c.type === "session.commentary.append" && isPermissionAnnouncement(c.content ?? ""), 45_000);
    await answerInTerminal(ctx);

    // Claude's follow-up: a reply of its own after the question, not the reply told again.
    const isFollowUp = (s: SpokenCommentary): boolean => s.command !== reply && !isPermissionAnnouncement(s.command.content ?? "") && speakableResult(s.command.content ?? "") !== replyText;
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline && !speaker.spoken.some(isFollowUp)) await new Promise((r) => setTimeout(r, 250));
    // Whatever was already handed over gets spoken before the checks read the log.
    while (speaker.speaking !== null && Date.now() < deadline + 15_000) await new Promise((r) => setTimeout(r, 250));

    const spoken = speaker.spoken;
    const evidence = spoken.map(describe).join(" | ") || "nothing spoken";
    const first = spoken.find((s) => s.command === reply);
    const wholeAt = spoken.findIndex((s) => !s.cut && LAST_WORD.test(s.spoken));
    const followUpAt = spoken.findIndex(isFollowUp);
    if (options.expectCut) {
      ctx.check("the question cut the reply at the stand-in's pause (the situation under test)", first?.cut === true, evidence);
    }
    ctx.check("the user heard the reply to its end", wholeAt !== -1, evidence);
    ctx.check("Claude's follow-up reply was spoken", followUpAt !== -1, evidence);
    ctx.check("the user heard the reply's end before Claude's follow-up reply", wholeAt !== -1 && followUpAt !== -1 && wholeAt < followUpAt, evidence);
    const reoffers = ctx.bridge.events.filter((e) => e.kind === "request.reply-reoffered" && e.request === a);
    if (first !== undefined && !first.cut) {
      ctx.check("a reply heard whole was not offered again", reoffers.length === 0, reoffers.length === 0 ? "no request.reply-reoffered" : reoffers.map((e) => e.msg).join("; "));
    } else {
      ctx.check("the cut reply was offered again once, framed as cut", reoffers.length === 1 && (reoffers[0]?.data as { cut?: unknown } | undefined)?.cut === true, reoffers.map((e) => `${e.msg} ${JSON.stringify(e.data)}`).join("; ") || "no request.reply-reoffered");
    }
    ctx.note(first?.cut === true ? `the reply was cut after: "…${first.spoken.slice(-70)}"` : "the reply was not cut");
    ctx.note(`what the bridge sent when: ${timeline(ctx, sentAt)}`);
  } finally {
    await speaker.stop();
  }
}
