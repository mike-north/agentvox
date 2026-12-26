/** A LocalStack phone call replaces its media after a real reload of the signed page. */
import type { Scenario } from "../harness/scenario.js";

const phoneRejoin: Scenario = {
  name: "phone-rejoin",
  summary: "Reloading the signed phone page restores the same call with fresh media.",
  tiers: ["A"],
  utterance: "Can you hear me?",
  say: "mcp",
  caller: "phone-link",
  allowedTools: [],
  timeoutMs: 180_000,
  async run(ctx) {
    if (ctx.phone === null) throw new Error("phone-rejoin needs a LocalStack mailbox");
    const link = await ctx.phone.mint();
    const before = ctx.bridge.events.at(-1)?.seq ?? 0;
    await link.open();
    await ctx.startCall(before);
    const first = await ctx.waitForEvent("initial phone ownership", (event) =>
      event.seq > before && event.kind === "mailbox.answered");
    const firstMedia = await ctx.waitForEvent("initial phone media", (event) =>
      event.seq > before && event.kind === "voice.started");
    await ctx.chrome.waitUntil("the phone to adopt its signed reload address",
      "location.hash === '' && [...Object.keys(sessionStorage)].some((key) => key.startsWith('agentvox.rejoin.'))");
    await ctx.chrome.page.evaluate("setTimeout(() => location.reload(), 0)");
    const dropped = await ctx.waitForEvent("the phone's old media to be dropped", (event) =>
      event.seq > first.seq && event.kind === "voice.ended" && event.call === firstMedia.call);
    const rejoined = await ctx.waitForEvent("replacement phone media to commit", (event) =>
      event.seq > dropped.seq && event.kind === "call.phone-rejoined", 60_000);
    ctx.check("the reloaded page resumed the original call and mailbox",
      rejoined.call === firstMedia.call && rejoined.mailbox === first.mailbox,
      "The drop and replacement events use the original call and mailbox identifiers.");
    await ctx.chrome.waitUntil("the restored call to be controllable",
      "document.getElementById('status-text').textContent !== 'Reconnecting…' && !document.getElementById('end').disabled");
    await ctx.chrome.page.evaluate("document.getElementById('end').click()");
    await ctx.waitForEvent("the restored call to end", (event) => event.seq > rejoined.seq && event.kind === "voice.ended");
  },
};

export default phoneRejoin;
