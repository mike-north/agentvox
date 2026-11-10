/**
 * The first slice: the user asks which branch the checkout is on, the scratch session answers
 * with `say`, and the reply reaches the voice model to speak.
 *
 * Tier A scripts the model (the stand-in transcribes the request and delegates it); Tier B asks
 * only what the real model decides: that it delegates the spoken question and receives the reply.
 */
import { exec } from "../harness/system.js";
import type { Scenario } from "../harness/scenario.js";

const UTTERANCE = "What branch is this checkout on?";

const scenario: Scenario = {
  name: "what-branch",
  summary: "A spoken question reaches the session, and its `say` reply reaches the voice model.",
  tiers: ["A", "B"],
  utterance: UTTERANCE,
  allowedTools: ["Bash(git branch:*)", "Bash(git rev-parse:*)", "Bash(git status:*)", "mcp__vox__say"],
  timeoutMs: 180_000,
  async run(ctx) {
    const branch = (await exec("git", ["branch", "--show-current"], { cwd: ctx.sessionCwd })).trim();
    ctx.note(`checkout branch: ${branch}`);
    await ctx.startCall();

    let request: string;
    if (ctx.standIn !== null) {
      // The request's words (about two seconds of speech) must reach the model before it "hears" them.
      const voiced = await ctx.standIn.waitForSpeech(50, 30_000);
      ctx.check("the request's speech reached the voice model over WebRTC", voiced >= 50, `${String(voiced)} voiced RTP packets received`);
      ctx.standIn.userSays(UTTERANCE);
      request = ctx.standIn.delegate();
    } else {
      const delegated = await ctx.waitForEvent("the model to delegate the request", (e) => e.kind === "request.handed-over", 75_000);
      request = delegated.request ?? "";
    }

    const handedOver = await ctx.waitForEvent("the request handed over", (e) => e.kind === "request.handed-over" && e.request === request);
    ctx.check("the bridge handed the request to the session", true, `${handedOver.kind} ${request}: ${handedOver.msg}`);
    const entered = await ctx.waitForEvent("the session to take the request up", (e) => (e.kind === "request.entered" || e.kind === "request.delivered") && e.request === request);
    ctx.check("the session confirmed the request entered", true, `${entered.kind} ${request}: ${entered.msg}`);

    const tag = `[agentvox · request ${request}]`;
    const screen = await ctx.session.waitForScreen("the tagged request on the terminal", new RegExp(tag.replace(/[[\]]/g, "\\$&")));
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
      const sent = await ctx.waitForEvent("the reply sent to the model", (e) => e.kind === "voice.command.sent" && (e.data as { kind?: unknown }).kind === "commentary" && e.request === request);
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
    // Either setup path is the product's (the `say` MCP tool or `vox say` through Bash); say which ran.
    const used = ctx.bridge.events.filter((e) => e.kind === "request.tool-used" && e.request === request).map((e) => e.msg);
    ctx.note(`tools used for ${request}: ${used.join("; ")}`);
    await ctx.hangUp();
  },
};

export default scenario;
