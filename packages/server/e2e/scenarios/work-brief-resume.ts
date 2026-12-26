/**
 * With the user's opt-in to brief terminal work, a returning call must receive the bound session's work in its creation request, before the
 * caller speaks. The setup payload is observable independently of how a caller's question is answered.
 */
import type { Scenario } from "../harness/scenario.js";

/** A recognisable topic that never appears in the caller's question. */
const TOPIC = "the lighthouse color palette";
const QUESTION = "What are we working on?";

const scenario: Scenario = {
  name: "work-brief-resume",
  summary: "A returning call receives the terminal's work in its initial instructions before the first question.",
  tiers: ["A"],
  utterance: QUESTION,
  caller: "companion-page",
  say: "mcp",
  allowedTools: [],
  briefTerminalWork: true,
  timeoutMs: 150_000,
  async run(ctx) {
    const voice = ctx.standIn;
    if (voice === null) throw new Error("work-brief-resume requires Tier A");
    const page = `http://127.0.0.1:${String(ctx.bridge.port)}`;
    await ctx.startCall();
    await ctx.hangUp();
    const typedAfter = ctx.bridge.events.at(-1)?.seq ?? 0;
    // The hook is sufficient evidence of the topic. Submitting a fixture keeps the scenario
    // independent of whether an external terminal service can answer a prompt.
    const hook = await fetch(`${page}/hooks/user-prompt-submit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session_id: ctx.session.sessionId, prompt: `We are working on ${TOPIC}.` }),
      signal: ctx.signal,
    });
    if (!hook.ok) throw new Error(`the work prompt hook returned ${String(hook.status)}`);
    await ctx.waitForEvent("the terminal to receive the work", (e) => e.seq > typedAfter && e.kind === "session.prompt-submitted");

    const afterFirstCall = voice.record.received.length;
    // Hanging up dismisses the companion page, so reopen it as a returning caller would.
    await ctx.chrome.navigate(page);
    await ctx.startCall();
    const creation = voice.record.received.slice(afterFirstCall).find((message) => message.includes('"sdp":"(left out)"'));
    const knowsTopic = creation?.includes(TOPIC) === true;
    ctx.check("the returning call receives the work topic in its creation request", knowsTopic, knowsTopic ? "the initial instructions quote the terminal's work" : "the work topic is absent from initial instructions");
    await ctx.hangUp();
  },
};

export default scenario;
