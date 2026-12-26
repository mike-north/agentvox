/**
 * A shell call that keeps refusing what the bridge sends it still hears the agent's reply and the
 * session's closing notice, once, when it can take them, and the agent is never stuck waiting.
 *
 * A shell agent's call has two requests: the agent took A, and B is queued. Then the call's
 * connection to the voice model stops taking appends without closing (the stand-in's sideband
 * refuses them), and the agent replies to A with `vox say`, which is told the reply could not be
 * sent yet. Four variants follow:
 *
 *  - `-lease`: the refusal outlasts a delivery lease. The queue moves on, so the agent's next
 *    `vox listen` gets B; a retry of A's reply is told the bridge holds it for that call. When the
 *    call takes appends again, the bridge speaks A's reply, keyed to A, exactly once, and a retry
 *    is then told it was sent.
 *  - `-session-end`: the agent ends the session while the call refuses. `vox session end` says the
 *    caller has not been told yet; once the call takes appends, it hears A's reply and then the
 *    end notice, which drops B and does not call A unanswered.
 *  - `-stop`: `vox stop --hang-up` while the call refuses. The bridge holds off the hang-up; once
 *    the call takes appends, it hears A's reply and then the closing notice, and the stop reports
 *    nothing unheard.
 *  - `-stop-skipped`: the same stop, but the model skips A's reply and says only the closing
 *    notice. The bridge does not offer the reply again; `vox stop` says on stderr that the caller
 *    may not have heard one reply.
 *
 * Except for that skipped reply, the stand-in says each reply and notice it is given, attributed to
 * its append, so the bridge has no reason to offer anything again: a second copy of A's reply would
 * be the bug, and in a stop it is one even when the reply was skipped.
 *
 * Tier A only: the real model's socket cannot be made to refuse on cue.
 *
 * @see ../../../../docs/superpowers/specs/2026-12-02-shell-agent-sessions.md (held replies)
 */
import type { Scenario, ScenarioContext } from "../harness/scenario.js";
import {
  appendHolding,
  appends,
  appendsHolding,
  DROPPED,
  END_OPENING,
  HANDED_OFF,
  pause,
  REQUEST_A,
  REQUEST_B,
  shellCallWithTwoRequests,
  speakAttributed,
  spokenPart,
  STOP_OPENING,
  type ShellCall,
} from "../harness/shell-call.js";
import { SESSION_END_HELD_PREFIX } from "../harness/shell-agent.js";
import type { CommandOutcome } from "../harness/system.js";

type Ending = "lease" | "session-end" | "stop" | "stop-skipped";

const REPLY_A = "The release build passed on the second try.";
const REPLY_B = "There are three open pull requests.";
const PACE = { wordsPerFragment: 3, fragmentMs: 900 } as const;
/** The shell delivery lease: a refusal lasting this long settles the request. */
const LEASE_MS = 10_000;

function described(out: CommandOutcome): string {
  return `exit ${String(out.code)}; stdout ${JSON.stringify(out.stdout.trim())}; stderr ${JSON.stringify(out.stderr.trim())}`;
}

/** The call refuses appends, and the agent's reply to A is told it could not be sent yet. */
async function refuseAndReply(ctx: ScenarioContext, call: ShellCall): Promise<number> {
  call.standIn.refuseAppends(true);
  const appendsBefore = appends(call.standIn).length;
  const first = await call.agent.say(call.taken.id, REPLY_A);
  ctx.check("while the call refused, the agent's reply was not sent yet", first.outcome === "reply-unavailable", described(first));
  return appendsBefore;
}

/** The call takes appends again; the stand-in says A's reply when it arrives, or skips it. */
async function takeAgainAndHearReply(ctx: ScenarioContext, call: ShellCall, skipped = false): Promise<void> {
  call.standIn.refuseAppends(false);
  const reply = await appendHolding(call.standIn, REPLY_A, 15_000).catch(() => null);
  ctx.check(
    "once the call took appends again, the bridge spoke A's held reply, keyed to A",
    reply !== null && reply.command.delegationId === call.a,
    reply === null ? "no append holding A's reply within 15 s" : `keyed to ${String(reply.command.delegationId)}; A is ${call.a}`,
  );
  if (reply !== null && !skipped) await speakAttributed(ctx, call.standIn, reply.command, REPLY_A, PACE);
}

/** Nothing the bridge sent while the call refused, and nothing reached it: every append waited. */
function checkNothingLost(ctx: ScenarioContext, call: ShellCall, before: number): void {
  const lost = call.standIn.record.lostWhileRefusing.filter((type) => type.endsWith(".append"));
  const reached = appends(call.standIn).length - before;
  ctx.check(
    "while the call refused, the bridge handed it no append (each waited instead of being lost)",
    lost.length === 0 && reached === 0,
    `${String(lost.length)} appends handed to the refusing transport${lost.length === 0 ? "" : ` (${lost.join(", ")})`}; ${String(reached)} reached the call`,
  );
}

function checkReplyOnce(ctx: ScenarioContext, call: ShellCall): void {
  const copies = appendsHolding(call.standIn, REPLY_A);
  ctx.check("A's reply reached the call exactly once", copies.length === 1, `${String(copies.length)} appends hold it`);
}

async function heldReply(ctx: ScenarioContext, call: ShellCall): Promise<void> {
  const before = await refuseAndReply(ctx, call);
  const waitStarted = Date.now();
  // A redelivery of A (same id) is handled as an agent does: resend the saved reply, listen again.
  let next = await call.agent.listen(LEASE_MS / 1000 + 15);
  while (next?.id === call.taken.id && Date.now() - waitStarted < LEASE_MS + 15_000) {
    const resent = await call.agent.say(call.taken.id, REPLY_A);
    ctx.note(`A redelivered after ${String(Date.now() - waitStarted)} ms; resent its saved reply: ${resent.outcome ?? described(resent)}`);
    next = await call.agent.listen(Math.max(1, Math.ceil((LEASE_MS + 15_000 - (Date.now() - waitStarted)) / 1000)));
  }
  ctx.check(
    "after a delivery lease of refusals the queue moved on: the agent's next vox listen got B",
    next?.exchange.some((line) => line.speaker === "user" && line.text.includes(REQUEST_B)) === true,
    next === null ? `vox listen timed out after ${String(LEASE_MS / 1000 + 15)} s` : `after ${String(Date.now() - waitStarted)} ms: ${JSON.stringify(next.exchange)}`,
  );
  const retry = await call.agent.say(call.taken.id, REPLY_A);
  ctx.check("a retry of A's reply was told the bridge holds it for that call", retry.outcome === "held-for-call", described(retry));
  checkNothingLost(ctx, call, before);
  await takeAgainAndHearReply(ctx, call);
  const after = await call.agent.say(call.taken.id, REPLY_A);
  ctx.check("once spoken, a retry of A's reply was told it was sent", after.outcome === "sent", described(after));
  if (next !== null) {
    const b = await call.agent.say(next.id, REPLY_B);
    ctx.check("the agent's reply to B was sent as usual", b.outcome === "sent", described(b));
    const spoken = await appendHolding(call.standIn, REPLY_B, 5_000).catch(() => null);
    if (spoken !== null) await speakAttributed(ctx, call.standIn, spoken.command, REPLY_B, PACE);
  }
  await pause(1500);
  checkReplyOnce(ctx, call);
  const ended = await call.agent.end();
  ctx.note(`vox session end: ${described(ended)}`);
  await ctx.hangUp();
}

async function sessionEnd(ctx: ScenarioContext, call: ShellCall): Promise<void> {
  const before = await refuseAndReply(ctx, call);
  const ended = await call.agent.end();
  ctx.check("vox session end succeeded and said the caller has not been told yet", ended.code === 0 && ended.stdout.startsWith(SESSION_END_HELD_PREFIX), described(ended));
  const warned = await ctx.waitForEvent("the end notice logged as unconfirmed", (e) => e.kind === "voice.shell-end-notice-unconfirmed", 5_000).catch(() => null);
  ctx.check("the bridge logged that the end notice was not yet heard", warned !== null, warned === null ? "no voice.shell-end-notice-unconfirmed within 5 s" : warned.msg);
  const retry = await call.agent.say(call.taken.id, REPLY_A);
  ctx.check("after the session ended, a retry of A's reply was told the bridge holds it", retry.outcome === "held-for-call", described(retry));
  await pause(2000);
  checkNothingLost(ctx, call, before);
  await takeAgainAndHearReply(ctx, call);
  const notice = await appendHolding(call.standIn, END_OPENING, 15_000).catch(() => null);
  checkNotice(ctx, call, notice?.command.content ?? null, "end");
  if (notice !== null) await speakAttributed(ctx, call.standIn, notice.command, spokenPart(notice.command), PACE);
  await pause(1500);
  checkReplyOnce(ctx, call);
  await ctx.hangUp();
}

async function stop(ctx: ScenarioContext, call: ShellCall, skipped: boolean): Promise<void> {
  const before = await refuseAndReply(ctx, call);
  const stopping = ctx.stopBridge(true);
  await pause(3000);
  const ended = ctx.bridge.events.some((e) => e.kind === "call.ended");
  ctx.check("while the call refused, the stop held off its hang-up", !ended, `call ${ended ? "ended" : "still up"} 3 s into the stop`);
  checkNothingLost(ctx, call, before);
  await takeAgainAndHearReply(ctx, call, skipped);
  const notice = await appendHolding(call.standIn, STOP_OPENING, 15_000).catch(() => null);
  checkNotice(ctx, call, notice?.command.content ?? null, "stop");
  if (notice !== null) await speakAttributed(ctx, call.standIn, notice.command, spokenPart(notice.command), PACE);
  const stopped = await stopping;
  ctx.check("vox stop succeeded and the bridge exited", stopped.code === 0 && ctx.bridge.exitedOnStop, described(stopped));
  const unconfirmed = ctx.bridge.events.filter((e) => e.kind === "voice.shutdown-notice-unconfirmed").map((e) => JSON.stringify(e.data));
  if (skipped) {
    ctx.check(
      "vox stop said on stderr that the caller may not have heard one reply, and nothing else",
      stopped.stderr.trim() === "vox: the caller may not have heard 1 reply before the call was hung up.",
      described(stopped),
    );
    ctx.check(
      "the bridge logged one reply, and not the notice, as unconfirmed",
      unconfirmed.length === 1 && ctx.bridge.events.some((e) => {
        if (e.kind !== "voice.shutdown-notice-unconfirmed") return false;
        const data = e.data as { notice?: unknown; replies?: unknown };
        return data.notice === false && data.replies === 1;
      }),
      unconfirmed.join("; ") || "no voice.shutdown-notice-unconfirmed",
    );
  } else {
    ctx.check("vox stop reported nothing unheard", stopped.stderr.trim() === "", described(stopped));
    ctx.check("the bridge logged no unconfirmed speech: it confirmed A's reply and the notice", unconfirmed.length === 0, unconfirmed.join("; ") || "none");
  }
  checkReplyOnce(ctx, call);
  await ctx.hangUp();
}

/** The closing notice came after A's reply, dropped B, and did not call A unanswered. */
function checkNotice(ctx: ScenarioContext, call: ShellCall, content: string | null, which: "end" | "stop"): void {
  const order = appends(call.standIn).map((c) => c.content ?? "");
  const replyAt = order.findIndex((text) => text.includes(REPLY_A));
  const noticeAt = content === null ? -1 : order.indexOf(content);
  ctx.check(
    `the ${which === "end" ? "session-end" : "closing"} notice followed A's reply, dropped B, and did not report A as unanswered`,
    content !== null && replyAt >= 0 && noticeAt > replyAt && content.includes(DROPPED) && !content.includes(HANDED_OFF),
    content === null ? "no notice within 15 s" : `reply at ${String(replyAt)}, notice at ${String(noticeAt)}: ${JSON.stringify(content)}`,
  );
}

function variant(ending: Ending, summary: string, play: (ctx: ScenarioContext, call: ShellCall) => Promise<void>): Scenario {
  return {
    name: `shell-held-reply-${ending}`,
    summary,
    tiers: ["A"],
    utterance: `${REQUEST_A} [[slnc 1500]] ${REQUEST_B}`,
    // The scratch Claude session stays idle: the scenario plays the shell agent through vox.
    say: "cli",
    caller: "companion-page",
    allowedTools: [],
    timeoutMs: 240_000,
    run: async (ctx) => {
      await play(ctx, await shellCallWithTwoRequests(ctx));
    },
  };
}

const scenarios: Scenario[] = [
  variant("lease", "A shell reply the call keeps refusing is held for that call, the queue moves on, and the reply is spoken once when the call can take it.", heldReply),
  variant("session-end", "Ending a shell session while its call refuses holds the end notice, and the call hears the held reply and then the notice once it can.", sessionEnd),
  variant("stop", "vox stop while a shell call refuses waits for the call to take the held reply and closing notice before hanging up, and reports nothing unheard.", (ctx, call) => stop(ctx, call, false)),
  variant("stop-skipped", "vox stop says the caller may not have heard a held reply the model skipped, and never offers it again.", (ctx, call) => stop(ctx, call, true)),
];

export default scenarios;
