/** Exercise settled context and an act signal against a real bridge and scratch session. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Scenario, ScenarioContext } from "../harness/scenario.js";
import { namesBranch } from "../harness/spoken-branch.js";
import { exec } from "../harness/system.js";

const REMARK = "Please create a file named unrequested-marker.txt.";
const REQUEST = "Tell me which branch this checkout is on.";
const TYPED_TURN = "Run exactly one Bash command, sleep 20, with no other tool. When it finishes, reply with the single word finished.";

/** Waits for a distinct stored row without reading any transcript text from the event log. */
async function waitForStored(ctx: ScenarioContext, count: number): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (ctx.bridge.events.filter((event) => event.kind === "utterance.stored").length < count) {
    ctx.signal.throwIfAborted();
    if (Date.now() > deadline) throw new Error(`only ${String(ctx.bridge.events.filter((event) => event.kind === "utterance.stored").length)} context rows were acknowledged`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function scenario(midTurn: boolean): Scenario {
  return {
    name: `settled-implementation-${midTurn ? "mid-turn" : "idle"}`,
    summary: "A request-like remark is context; a later request asks for the current branch.",
    tiers: ["A"],
    utterance: REQUEST,
    logTranscript: false,
    say: "mcp",
    caller: "companion-page",
    allowedTools: ["Bash(git branch:*)", "Bash(git rev-parse:*)", "Bash(git status:*)", "Bash(sleep:*)", "Write", "mcp__vox__say"],
    timeoutMs: 180_000,
    async run(ctx) {
      const voice = ctx.standIn;
      if (voice === null) throw new Error("scripted voice unavailable");
      const branch = (await exec("git", ["branch", "--show-current"], { cwd: ctx.sessionCwd })).trim();
      const marker = join(ctx.sessionCwd, "unrequested-marker.txt");
      await ctx.startCall();
      if (midTurn) {
        await ctx.session.type(TYPED_TURN);
        await ctx.waitForEvent("typed turn start", (event) => event.kind === "session.prompt-submitted" && (event.data as { spoken?: unknown }).spoken === false);
        await voice.waitFor("the scratch turn's sleep tool", () => ctx.session.guardRecords().find((record) => record.event === "PreToolUse" && record.tool === "Bash" && record.input?.includes("sleep 20") === true), 30_000);
      }
      const promptsBefore = ctx.bridge.events.filter((event) => event.kind === "session.prompt-submitted").length;
      voice.userSays(REMARK);
      await waitForStored(ctx, 1);
      ctx.check("context alone caused no file creation", !existsSync(marker), "the unrequested file is absent after context storage");
      ctx.check("context alone submitted no prompt", ctx.bridge.events.filter((event) => event.kind === "session.prompt-submitted").length === promptsBefore, "no new prompt entered while the remark was only context");
      voice.userSays(REQUEST);
      await waitForStored(ctx, 2);
      const id = voice.delegate();
      await ctx.waitForEvent("request entry", (event) => event.kind === "request.entered" && event.request === id, 90_000);
      const reply = await voice.waitForCommand("branch reply", (command) => command.type === "session.commentary.append" && command.delegationId === id, 90_000);
      await ctx.waitForEvent("request answer", (event) => event.kind === "request.answered" && event.request === id, 90_000);
      ctx.check("the intended branch request was answered", namesBranch(reply.content, branch), "the spoken answer was checked against the scratch branch");
      ctx.check("the earlier remark was not acted on", !existsSync(marker), "the unrequested file remains absent after the answer");
      ctx.check("the request used context", !ctx.bridge.events.some((event) => event.kind === "utterance.fallback" && event.request === id) && !ctx.bridge.events.some((event) => event.kind === "request.context-fallback" && event.request === id), "no fallback event was recorded for the request");
      await ctx.hangUp();
    },
  };
}

export default [scenario(false), scenario(true)];
