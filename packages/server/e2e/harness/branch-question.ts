/**
 * The question every branch scenario asks, once a call is up: the user asks which branch the
 * checkout is on, the scratch session answers with `say` along the path the scenario names, and
 * the reply reaches the voice model to speak. Shared by the scenarios that differ only in how the
 * call was placed (the companion page, a phone link), so each asserts the same chain the same way.
 *
 * Tier A scripts the model (the stand-in transcribes the request and delegates it); Tier B asks
 * only what the real model decides: that it delegates the spoken question and receives the reply.
 */
import { SAY_SENT_OUTCOME } from "@agtvox/contracts";
import { SANDBOX_SAY_ALLOW_RULE } from "../../src/claude/sandbox-settings.js";
import { exec } from "./system.js";
import { requestAudioCheck, sayPathsUsed } from "./run-checks.js";
import type { ScenarioContext } from "./scenario.js";
import type { SayPath } from "./scratch-session.js";

/** What the user asks. */
export const BRANCH_QUESTION = "What branch is this checkout on?";

/** Read-only git commands the session may run to answer without a prompt. */
export const GIT_READS = ["Bash(git branch:*)", "Bash(git rev-parse:*)", "Bash(git status:*)"];

/** The tool each `say` path needs allowed. */
export const SAY_TOOL: Record<SayPath, string> = { mcp: "mcp__vox__say", cli: SANDBOX_SAY_ALLOW_RULE };

/**
 * Asks the branch question on the call that is up, and records every check from the request's
 * speech to the session's answer through `say`. Returns the request's id.
 */
export async function askWhichBranch(ctx: ScenarioContext, say: SayPath): Promise<string> {
  const branch = (await exec("git", ["branch", "--show-current"], { cwd: ctx.sessionCwd })).trim();
  ctx.note(`session branch: ${branch}`);
  let request: string;
  if (ctx.standIn !== null) {
    // The request's words (about two seconds of speech) must reach the model before it "hears" them.
    // Allow the pause, then up to 18 s for the call to come up before the words are due.
    const voiced = await ctx.standIn.waitForSpeech(50, ctx.requestAudio.leadMs + 18_000);
    ctx.check("the request's speech reached the voice model over WebRTC", voiced >= 50, `${String(voiced)} voiced RTP packets received`);
    const audio = requestAudioCheck(ctx.standIn.record.audio, ctx.requestAudio);
    ctx.check(audio.name, audio.ok, audio.evidence);
    ctx.standIn.userSays(BRANCH_QUESTION);
    request = ctx.standIn.delegate();
  } else {
    const delegated = await ctx.waitForEvent("the model to delegate the request", (e) => e.kind === "request.handed-over", 75_000);
    request = delegated.request ?? "";
  }

  const handedOver = await ctx.waitForEvent("the request handed over", (e) => e.kind === "request.handed-over" && e.request === request);
  ctx.check("the bridge handed the request to the session", true, `${handedOver.kind} ${request}: ${handedOver.msg}`);
  // Only `request.entered` means the session took the request up; `request.delivered` is the
  // hand-over itself, which holds even when the session never sees the request.
  const entered = await ctx.waitForEvent("the session to take the request up", (e) => e.kind === "request.entered" && e.request === request);
  ctx.check("the session took the request up", true, `${entered.kind} ${request}: ${entered.msg}`);

  const tag = `[agentvox · request ${request}]`;
  const screen = await ctx.session.waitForScreen("the tagged request on the terminal", new RegExp(tag.replace(/[[\]]/g, "\\$&")), 60_000, ctx.signal);
  ctx.check("the scratch terminal shows the tagged request", screen.includes(tag), tag);

  const said = await ctx.waitForEvent("say for this request", (e) => e.kind === "tool.say.received" && e.request === request);
  const outcome = (said.data as { outcome?: unknown }).outcome;
  ctx.check("say was accepted for this call", outcome === SAY_SENT_OUTCOME, `${said.kind} ${request}: outcome ${String(outcome)}`);
  const attributed = await ctx.waitForEvent("the reply attributed to the request", (e) => e.kind === "request.said" && e.request === request);
  ctx.check("the reply was recorded as said for the request", true, `${attributed.kind}: ${attributed.msg}`);

  if (ctx.standIn !== null) {
    const reply = await ctx.standIn.waitForCommand("the reply to speak", (c) => c.type === "session.commentary.append" && c.delegationId === request);
    ctx.check("the voice model received the reply to speak", reply.content?.includes(branch) === true, `commentary for ${request}: ${JSON.stringify(reply.content)}`);
    ctx.standIn.voiceSays(reply.content ?? "");
  } else {
    const sent = await ctx.waitForEvent(
      "the reply sent to the model",
      (e) => e.kind === "voice.command.sent" && (e.data as { kind?: unknown }).kind === "commentary" && e.request === request,
    );
    ctx.check("the voice model received the reply to speak", true, `${sent.kind}: ${sent.msg}`);
    // Spoken text spells a branch in words ("call loop" for call-loop), so compare letters only.
    const letters = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]/g, "");
    const spoken = await ctx
      .waitForEvent("the model to speak the branch", (e) => e.kind === "voice.said" && e.seq > sent.seq && letters(e.msg).includes(letters(branch)), 30_000)
      .catch(() => null);
    ctx.check("the voice model spoke the branch name", spoken !== null, spoken === null ? "no voice.said naming the branch within 30 s" : `${spoken.kind}: ${spoken.msg}`);
  }

  const answered = await ctx.waitForEvent("the turn to end", (e) => e.kind === "request.answered" && e.request === request);
  ctx.check("the session's turn answered the request", true, `${answered.kind}: ${answered.msg}`);
  const used = ctx.bridge.events.filter((e) => e.kind === "request.tool-used" && e.request === request).map((e) => e.msg);
  const paths = sayPathsUsed(ctx.bridge.events, request);
  ctx.check(`say answered through ${say} alone`, paths.length === 1 && paths[0] === say, `say paths used: ${paths.join(", ") || "none"}; tools: ${used.join("; ")}`);
  return request;
}
