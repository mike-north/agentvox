/** A terminal note produces a local ding in standby and is available on speech wake. */
import { join } from "node:path";
import type { Scenario } from "../harness/scenario.js";
import { deviceTrapScript } from "../harness/lost-microphone.js";
import { exec } from "../harness/system.js";

const NOTE = "The latest build is ready.";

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
    await exec(join(ctx.checkout, "packages/server/bin/vox"), ["say", NOTE], {
      cwd: ctx.sessionCwd,
      env: { ...process.env, HOME: ctx.session.bridgeHome, VOX_PORT: String(ctx.bridge.port), CLAUDE_CODE_SESSION_ID: "" },
      timeoutMs: 3_000,
    });
    await ctx.chrome.waitUntil("a waiting note", "document.getElementById('standby-status')?.textContent === 'Note waiting. Speak to hear it.'");
    await ctx.chrome.waitUntil("a two-pitch cue", "window.__cueFrequencies?.length === 2");
    const observed = await ctx.chrome.page.evaluate("window.__cueFrequencies");
    const tones = Array.isArray(observed) ? observed.filter((value: unknown): value is number => typeof value === "number") : [];
    ctx.check("one rising ding while the note waits", tones.length === 2 && (tones[0] ?? 0) < (tones[1] ?? 0), JSON.stringify(tones));
    const note = standIn.record.commands.find((command) => command.type === "session.commentary.append" && command.content === NOTE);
    ctx.check("the waiting note reached the call", note !== undefined, note?.content ?? "no matching commentary");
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
