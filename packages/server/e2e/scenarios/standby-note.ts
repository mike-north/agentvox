/** A waiting terminal note is confirmed by speech after wake or reported unconfirmed. */
import { join } from "node:path";
import { replyTokenAnswerSchema, SAY_RESULT_TEXT } from "@agtvox/contracts";
import { socketFetch } from "../../src/socket-http.js";
import { LIVE_BRIDGE_PORT } from "../harness/bridge.js";
import type { Scenario } from "../harness/scenario.js";
import { deviceTrapScript } from "../harness/lost-microphone.js";
import { exec } from "../harness/system.js";

const NOTE = "The latest build is ready.";
const UNSPOKEN = "The maintenance window starts tomorrow.";

/** Sends a terminal note using the scratch call's own reply token and the packaged CLI. */
export async function sendTerminalNote(
  call: { readonly checkout: string; readonly cwd: string; readonly home: string; readonly port: number; readonly sessionId: string },
  text: string,
): Promise<void> {
  if (call.port === LIVE_BRIDGE_PORT) throw new Error("A standby scenario requires its own bridge port.");
  const fetchReplyToken = socketFetch(call.port, call.home);
  const response = await fetchReplyToken("http://127.0.0.1/api/reply-token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: call.sessionId }),
    signal: AbortSignal.timeout(3_000),
  });
  const reply = replyTokenAnswerSchema.safeParse(await response.json());
  if (!response.ok || !reply.success || reply.data.token === null) {
    throw new Error("The scratch session did not receive its call's reply token.");
  }
  const output = await exec(join(call.checkout, "packages/server/bin/vox"), ["say", "--reply-token", reply.data.token, "--", text], {
    cwd: call.cwd,
    env: { ...process.env, HOME: call.home, VOX_PORT: String(call.port), CLAUDE_CODE_SESSION_ID: "", VOX_SESSION: "" },
    timeoutMs: 3_000,
  }).catch(() => {
    // A subprocess error can include its arguments, including the reply token.
    throw new Error("The scratch call's terminal note command failed.");
  });
  // A refusal can exit successfully, so require the CLI's delivery result.
  if (output.trim() !== SAY_RESULT_TEXT.sent) throw new Error("The bridge did not accept the terminal note.");
}

const scenario: Scenario = {
  name: "standby-note",
  summary: "A quiet call dings for waiting notes and reports any note that was not confirmed after wake.",
  tiers: ["A"],
  standbyEnabled: true,
  utterance: "Hello, can you hear me?",
  say: "mcp",
  caller: "companion-page",
  allowedTools: ["mcp__vox__say"],
  timeoutMs: 150_000,
  async run(ctx) {
    const standIn = ctx.standIn;
    if (standIn === null) throw new Error("standby-note runs in Tier A only");
    await ctx.chrome.waitUntil("the Start call button", "!document.getElementById('start').hidden");
    await ctx.chrome.page.evaluate(deviceTrapScript("mid-call"));
    await ctx.startCall();
    await ctx.chrome.waitUntil("standby after quiet", "document.getElementById('standby-status')?.textContent === 'Standby. Speak to resume.'", 72_000);
    await sendTerminalNote({
      checkout: ctx.checkout,
      cwd: ctx.sessionCwd,
      home: ctx.session.bridgeHome,
      port: ctx.bridge.port,
      sessionId: ctx.session.sessionId,
    }, NOTE);
    await standIn.waitFor("the terminal note to reach the paused call", () =>
      standIn.record.commands.find((command) => command.type === "session.commentary.append" && command.content === NOTE), 3_000);
    ctx.check("the waiting note reached the call", true, NOTE);
    await ctx.chrome.waitUntil("a waiting note", "document.getElementById('standby-status')?.textContent === 'Note waiting. Speak to resume.'");
    await ctx.chrome.waitUntil("a two-pitch cue", "window.__cueFrequencies?.length === 2");
    const observed = await ctx.chrome.page.evaluate("window.__cueFrequencies");
    const tones = Array.isArray(observed) ? observed.filter((value: unknown): value is number => typeof value === "number") : [];
    ctx.check("one rising ding while the note waits", tones.length === 2 && (tones[0] ?? 0) < (tones[1] ?? 0), JSON.stringify(tones));
    ctx.check("the call is still paused before speech", !standIn.record.sent.includes("session.resumed"), "no resume during the cue");
    await sendTerminalNote({
      checkout: ctx.checkout, cwd: ctx.sessionCwd, home: ctx.session.bridgeHome,
      port: ctx.bridge.port, sessionId: ctx.session.sessionId,
    }, UNSPOKEN);
    await standIn.waitForCommand("the second standby note", (command) => command.type === "session.commentary.append" && command.content === UNSPOKEN);
    standIn.userSays("Go ahead.");
    standIn.voiceSays("Hello again.");
    await ctx.chrome.waitUntil("the resumed call still waiting for its notes", "document.getElementById('standby-status')?.textContent === 'Waiting for a note to be spoken.'");
    ctx.check("speech resumed the call", standIn.record.sent.includes("session.resumed"), "speech triggered a resume");
    for (const text of [NOTE, UNSPOKEN]) {
      await standIn.waitForCommand("a note to be reoffered after it was omitted", (command) =>
        command.type === "session.commentary.append" && command.content !== text && (command.content?.includes(text) ?? false), 15_000);
    }
    standIn.voiceSays(NOTE + " ");
    await ctx.chrome.waitUntil("the delivered note in the page transcript", `document.getElementById('transcript')?.textContent?.includes(${JSON.stringify(NOTE)})`);
    await ctx.chrome.waitUntil("the omitted note to be reported on the page", "document.getElementById('standby-not-delivered')?.textContent === 'Couldn’t confirm a note was spoken.'", 15_000);
    await ctx.chrome.waitUntil("both notes to settle", "document.getElementById('standby-status')?.textContent?.startsWith('Standby on')");
    const omittedFromTranscript = await ctx.chrome.page.evaluate(`!document.getElementById('transcript')?.textContent?.includes(${JSON.stringify(UNSPOKEN)})`);
    ctx.check("the page reported exactly the omitted note after wake", omittedFromTranscript === true, UNSPOKEN);
    await ctx.hangUp();
  },
};

export default scenario;
