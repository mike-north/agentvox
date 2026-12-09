/** A terminal note produces a local ding in standby and is available on speech wake. */
import { join } from "node:path";
import { replyTokenAnswerSchema, SAY_RESULT_TEXT } from "@agtvox/contracts";
import { socketFetch } from "../../src/socket-http.js";
import { LIVE_BRIDGE_PORT } from "../harness/bridge.js";
import type { Scenario } from "../harness/scenario.js";
import { deviceTrapScript } from "../harness/lost-microphone.js";
import { exec } from "../harness/system.js";

const NOTE = "The latest build is ready.";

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
  summary: "A quiet opted-in call pauses, dings for a terminal note and resumes when the caller speaks.",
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
    const note = await standIn.waitFor("the terminal note to reach the paused call", () =>
      standIn.record.commands.find((command) => command.type === "session.commentary.append" && command.content === NOTE), 3_000);
    ctx.check("the waiting note reached the call", true, NOTE);
    await ctx.chrome.waitUntil("a waiting note", "document.getElementById('standby-status')?.textContent === 'Note waiting. Speak to hear it.'");
    await ctx.chrome.waitUntil("a two-pitch cue", "window.__cueFrequencies?.length === 2");
    const observed = await ctx.chrome.page.evaluate("window.__cueFrequencies");
    const tones = Array.isArray(observed) ? observed.filter((value: unknown): value is number => typeof value === "number") : [];
    ctx.check("one rising ding while the note waits", tones.length === 2 && (tones[0] ?? 0) < (tones[1] ?? 0), JSON.stringify(tones));
    ctx.check("the call is still paused before speech", !standIn.record.sent.includes("session.resumed"), "no resume during the cue");
    standIn.userSays("Go ahead.");
    await ctx.chrome.waitUntil("the call resumed", "document.getElementById('standby-status')?.textContent?.startsWith('Standby on')");
    if (note?.content != null) standIn.voiceSays(note.content);
    ctx.check("speech resumed the call", standIn.record.sent.includes("session.resumed"), "speech triggered a resume");
    await ctx.chrome.waitUntil("the delivered note in the page transcript", `document.getElementById('transcript')?.textContent?.includes(${JSON.stringify(NOTE)})`);
    ctx.check("the page received the note after wake", true, NOTE);
    await ctx.hangUp();
  },
};

export default scenario;
