/**
 * The first slice: the user asks which branch the checkout is on, the scratch session answers
 * with `say`, and the reply reaches the voice model to speak.
 *
 * It runs once per `say` path, since the MCP tool and `vox say` are both the product's and must
 * stay at parity: `what-branch-mcp` loads only the `say` MCP tool (the port guard refuses `vox` on
 * the command line), and `what-branch-cli` loads no MCP server, so only `vox say` through Bash can
 * answer. Each asserts, from the bridge's `request.tool-used` events, that its path answered.
 *
 * Tier A scripts the model (the stand-in transcribes the request and delegates it); Tier B asks
 * only what the real model decides: that it delegates the spoken question and receives the reply.
 */
import { exec } from "../harness/system.js";
import { SUSTAINED_VOICED_PACKETS, sayPathsUsed, speechFollowedSilence, sustainedVoiceStart } from "../harness/run-checks.js";
import type { Scenario } from "../harness/scenario.js";
import type { SayPath } from "../harness/scratch-session.js";

const UTTERANCE = "What branch is this checkout on?";

/** Read-only git commands the session may run to answer without a prompt. */
const GIT_READS = ["Bash(git branch:*)", "Bash(git rev-parse:*)", "Bash(git status:*)"];

/** The tool each path needs allowed. */
const SAY_TOOL: Record<SayPath, string> = { mcp: "mcp__vox__say", cli: "Bash(vox say:*)" };

function whatBranch(say: SayPath): Scenario {
  return {
    name: `what-branch-${say}`,
    summary: `A spoken question reaches the session, and its reply through ${say === "mcp" ? "the say MCP tool" : "vox say on the command line"} reaches the voice model.`,
    tiers: ["A", "B"],
    utterance: UTTERANCE,
    say,
    allowedTools: [...GIT_READS, SAY_TOOL[say]],
    timeoutMs: 180_000,
    async run(ctx) {
      const branch = (await exec("git", ["branch", "--show-current"], { cwd: ctx.sessionCwd })).trim();
      ctx.note(`session branch: ${branch}`);
      await ctx.startCall();

      let request: string;
      if (ctx.standIn !== null) {
        // The request's words (about two seconds of speech) must reach the model before it "hears" them.
        const voiced = await ctx.standIn.waitForSpeech(50, 30_000);
        ctx.check("the request's speech reached the voice model over WebRTC", voiced >= 50, `${String(voiced)} voiced RTP packets received`);
        const audio = ctx.standIn.record.audio;
        ctx.check(
          "the voiced audio is the request's file, not Chrome's own fake tone",
          speechFollowedSilence(audio),
          `first packet at ${String(audio.firstPacketMs)} ms, sound (${String(SUSTAINED_VOICED_PACKETS)} voiced packets in a row) from ${String(sustainedVoiceStart(audio.voicedAt)?.ms ?? "never")} ms, first single voiced packet at ${String(audio.firstVoicedMs)} ms (the file's words start 12 s in)`,
        );
        ctx.standIn.userSays(UTTERANCE);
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
      ctx.check("say was accepted for this call", outcome === "sent", `${said.kind} ${request}: outcome ${String(outcome)}`);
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
      await ctx.hangUp();
    },
  };
}

const variants: readonly Scenario[] = [whatBranch("mcp"), whatBranch("cli")];
export default variants;
