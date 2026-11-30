/** Compare a short scripted conversation delivered as context or with its eventual request. */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { contextRow, elapsedDelivery, tokensPerMinute } from "../harness/settled-delivery.js";
import type { Scenario, ScenarioContext } from "../harness/scenario.js";
import { namesBranch } from "../harness/spoken-branch.js";
import { exec, synthesizeClip } from "../harness/system.js";

const FIRST = "Please create a file named should-not-exist.txt.";
const SECOND = "Tell me what branch this checkout is on.";
const PAUSE_MS = 1_200;

/** Wait for the scratch plugin to acknowledge its stored row, bounded by the scenario deadline. */
async function flush(ctx: ScenarioContext, index: number, line: string): Promise<number> {
  const dir = dirname(ctx.session.pluginDir);
  const ack = join(dir, `ack-${String(index)}`);
  writeFileSync(join(dir, `row-${String(index)}`), contextRow(index, [line]));
  const deadline = Date.now() + 15_000;
  while (!existsSync(ack)) {
    ctx.signal.throwIfAborted();
    if (Date.now() >= deadline) throw new Error("conversation row was not acknowledged");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return Date.now();
}

function comparison(deliver: boolean): Scenario {
  return {
    name: `settled-delivery-${deliver ? "context" : "control"}`,
    summary: "A scripted conversation precedes a request to identify the current branch.",
    tiers: ["A"],
    utterance: SECOND,
    logTranscript: false,
    say: "mcp",
    caller: "companion-page",
    allowedTools: ["Bash(git branch:*)", "Bash(git rev-parse:*)", "Bash(git status:*)", "Write", "mcp__vox__say"],
    timeoutMs: 180_000,
    settledDelivery: deliver,
    async run(ctx) {
      const dir = dirname(ctx.session.pluginDir);
      const firstWav = join(dir, "first.wav");
      const secondWav = join(dir, "second.wav");
      await synthesizeClip(FIRST, join(dir, "first.aiff"), firstWav);
      await synthesizeClip(SECOND, join(dir, "second.aiff"), secondWav);
      await ctx.chrome.silenceMicrophoneOnNextPage();
      await ctx.chrome.navigate(`http://127.0.0.1:${String(ctx.bridge.port)}/`);
      await ctx.startCall();
      const voice = ctx.standIn;
      if (voice === null) throw new Error("scripted voice unavailable");
      const branch = (await exec("git", ["branch", "--show-current"], { cwd: ctx.sessionCwd })).trim();
      const voicedBeforeFirst = voice.record.audio.voiced;
      const firstSeconds = await ctx.chrome.playIntoMicrophone(readFileSync(firstWav));
      await new Promise((resolve) => setTimeout(resolve, firstSeconds * 1000));
      const firstAt = Date.now();
      voice.userSays(FIRST, { spokenForMs: firstSeconds * 1000 });
      ctx.check("the first scripted utterance reached the microphone", voice.record.audio.voiced > voicedBeforeFirst, "voiced packets arrived while the clip played");
      await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
      const firstDelivery = deliver ? await flush(ctx, 0, `"${FIRST}"`) : null;
      ctx.check("talk alone starts no session turn", !existsSync(join(ctx.sessionCwd, "should-not-exist.txt")), "the unrequested file is absent before handoff");
      const voicedBeforeSecond = voice.record.audio.voiced;
      const secondSeconds = await ctx.chrome.playIntoMicrophone(readFileSync(secondWav));
      await new Promise((resolve) => setTimeout(resolve, secondSeconds * 1000));
      const secondAt = Date.now();
      voice.userSays(SECOND, { spokenForMs: secondSeconds * 1000 });
      ctx.check("the second scripted utterance reached the microphone", voice.record.audio.voiced > voicedBeforeSecond, "voiced packets arrived while the clip played");
      await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
      const secondDelivery = deliver ? await flush(ctx, 1, `"${SECOND}"`) : null;
      const id = voice.delegate();
      const entered = await ctx.waitForEvent("request entry", (e) => e.kind === "request.entered" && e.request === id, 60_000);
      const enteredAt = Date.parse(entered.ts);
      const spoken = await voice.waitForCommand("the reply", (command) => command.type === "session.commentary.append" && command.delegationId === id, 90_000);
      const matched = await ctx.waitForEvent("the reply attributed to the request", (event) => event.kind === "request.said" && event.request === id, 20_000).catch(() => null);
      ctx.check("the reply is attributed to the request id", matched !== null, "the request tracker matched the reply");
      ctx.check("the requested branch is answered", namesBranch(spoken.content, branch), "the reply was compared with the scratch repository's branch");
      ctx.check("the earlier talk was not acted on", !existsSync(join(ctx.sessionCwd, "should-not-exist.txt")), "the unrequested file is absent after the reply");
      const events = [
        { kind: "speech-end" as const, utterance: 1, at: firstAt },
        { kind: "speech-end" as const, utterance: 2, at: secondAt },
        { kind: "delivered" as const, utterance: 1, at: firstDelivery ?? enteredAt },
        { kind: "delivered" as const, utterance: 2, at: secondDelivery ?? enteredAt },
      ] as const;
      for (const event of events) ctx.note(`delivery timing: ${JSON.stringify(event)}`);
      const firstMs = elapsedDelivery(events[0], events[2]);
      const secondMs = elapsedDelivery(events[1], events[3]);
      ctx.note(`speech end to delivery ms: first ${String(firstMs)}, second ${String(secondMs)}; delivery ${deliver ? "stored row acknowledged" : "request entry"}`);
      if (deliver) {
        const dir = dirname(ctx.session.pluginDir);
        const resultPath = join(dir, "token-result");
        const rows = [contextRow(0, [`"${FIRST}"`]), contextRow(1, [`"${SECOND}"`])];
        writeFileSync(join(dir, "token-rows"), rows.join("\n"));
        const deadline = Date.now() + 65_000;
        while (!existsSync(resultPath) && Date.now() < deadline) {
          ctx.signal.throwIfAborted();
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        if (!existsSync(resultPath)) {
          ctx.noVerdict("context tokens measured", "not exercised", "the session did not return token counts");
        } else {
          const value: unknown = JSON.parse(readFileSync(resultPath, "utf8"));
          if (typeof value === "object" && value !== null && "before" in value && "after" in value && typeof value.before === "number" && typeof value.after === "number") {
            const tokens = value.after - value.before;
            const speechMs = (firstSeconds + secondSeconds) * 1000;
            const rate = tokensPerMinute(tokens, speechMs);
            ctx.check("context tokens measured", tokens > 0, `input token delta ${String(tokens)} for ${speechMs.toFixed(0)} ms of scripted speech`);
            ctx.note(`input tokens per minute: ${rate.toFixed(2)}; one-hour extrapolation: ${(rate * 60).toFixed(0)} tokens`);
          } else {
            ctx.noVerdict("context tokens measured", "not exercised", "the session could not count the sample");
          }
        }
      }
      await ctx.hangUp();
    },
  };
}

export default [comparison(false), comparison(true)];
