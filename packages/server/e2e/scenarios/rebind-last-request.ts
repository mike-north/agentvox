/**
 * Bug: a false warning as the first thing in the band on a new call. A call in session A ended
 * while Claude there was working on a spoken request; the user pressed Call in session B, and B's
 * band read "Claude didn't receive your last request" before they had said anything. A's request
 * had crossed the re-bind into B's state, ended "undelivered" though Claude in A had it.
 *
 * The requirement: after the re-bind, B's state has no last request and nothing in flight, the
 * bridge records the request as no longer followed (`request.stopped-following`) and never as
 * `request.undelivered`, and B's band shows no warning on the new call.
 *
 * Session B is the run's scratch Claude Code session. Call there is what pressing Call in its band
 * sends, a `call.place` naming it, which re-binds the bridge and places the call; the page then
 * starts the placed call, as it does for the user. Session A plays a second session through the bridge's own routes, as its plugin and hooks
 * would: it attaches and claims the request (`/api/requests/claim`) and reports its turn starting
 * (`/hooks/user-prompt-submit`). Its inbox is a socket of the scenario's own, so the bridge sees a
 * live session; nothing is ever written to it, since the plugin's path carries the request. Tier A
 * only: what is under test is the bridge's state across a re-bind, not what the model says.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-10-call-test-loop.md
 * @see https://code.claude.com/docs/en/hooks (UserPromptSubmit payload)
 */
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Scenario, ScenarioContext } from "../harness/scenario.js";

const REQUEST = "Build the demo and tell me when it is ready.";
const SESSION_A = "e2e-session-a";

/** Posts `body` as JSON to the run's bridge and returns the parsed answer. */
async function post(ctx: ScenarioContext, path: string, body: unknown): Promise<unknown> {
  const res = await fetch(`http://127.0.0.1:${String(ctx.bridge.port)}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

/** A listening socket standing in for session A's inbox, so the bridge finds the session alive. */
async function inboxForA(): Promise<{ readonly path: string; readonly server: Server }> {
  const path = join(mkdtempSync(join(tmpdir(), "vox-e2e-a-")), "a.sock");
  const server = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve) => {
    server.listen(path, resolve);
  });
  return { path, server };
}

/** The `agent` part of the bridge's snapshot, or null when it has none. */
function agentOf(snapshot: unknown): { requests?: unknown; lastEnded?: unknown; movedFrom?: unknown } | null {
  if (typeof snapshot !== "object" || snapshot === null || !("state" in snapshot)) return null;
  const state = snapshot.state;
  if (typeof state !== "object" || state === null || !("agent" in state)) return null;
  const agent = state.agent;
  return typeof agent === "object" && agent !== null ? agent : null;
}

const scenario: Scenario = {
  name: "rebind-last-request",
  summary: "Moving the call to another session while Claude works on a request shows no warning on the new call.",
  tiers: ["A"],
  utterance: REQUEST,
  say: "mcp",
  allowedTools: [],
  timeoutMs: 180_000,
  async run(ctx) {
    const standIn = ctx.standIn;
    if (standIn === null) throw new Error("rebind-last-request runs in Tier A only");
    const inbox = await inboxForA();
    try {
      // Session A: the bridge follows it, and its plugin is polling for spoken requests.
      ctx.bridge.server.bindSession({ sessionId: SESSION_A, socketPath: inbox.path, token: null, label: "session-a", cwd: null, interrupt: { kind: "none" } });
      await post(ctx, "/api/requests/claim", { sessionId: SESSION_A });

      // A call in A, with a request Claude there takes up and is still working on.
      await ctx.startCall();
      await standIn.waitForSpeech(50, 30_000);
      standIn.userSays(REQUEST);
      const id = standIn.delegate();
      let claimed: { id?: unknown; text?: unknown } | null = null;
      for (let i = 0; i < 100 && claimed === null; i += 1) {
        const answer = (await post(ctx, "/api/requests/claim", { sessionId: SESSION_A })) as { request?: { id?: unknown; text?: unknown } | null };
        claimed = answer.request ?? null;
        if (claimed === null) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      ctx.check("session A's plugin claimed the request", claimed?.id === id, `claimed ${JSON.stringify(claimed?.id ?? null)}, delegated ${id}`);
      await post(ctx, "/hooks/user-prompt-submit", { session_id: SESSION_A, prompt: typeof claimed?.text === "string" ? claimed.text : "" });
      await ctx.waitForEvent("A takes the request up", (e) => e.kind === "request.taken-up" && e.request === id);

      // The call in A ends while Claude is still working there.
      await ctx.hangUp();
      await ctx.waitForEvent("the bridge to note the call ended mid-request", (e) => e.kind === "request.voice-ended" && e.request === id);

      // Call in session B: its band's call.place re-binds the bridge and places the call, which the
      // page starts.
      const ended = ctx.bridge.events.at(-1)?.seq ?? 0;
      const placed = await post(ctx, "/api/surface/commands", {
        surface: { host: "claude-code", role: "control", id: "band-session-b" },
        command: { type: "command", id: "call-in-b", name: "call.place", args: { sessionId: ctx.session.sessionId } },
      });
      ctx.check("Call in B was placed", JSON.stringify(placed).includes('"outcome":"placing"'), JSON.stringify(placed));
      await ctx.waitForEvent("the new call in B to be ready", (e) => e.kind === "voice.ready" && e.seq > ended, 45_000);

      const agent = agentOf(await ctx.snapshot());
      ctx.check("B's state has no request in flight", Array.isArray(agent?.requests) && agent.requests.length === 0, `agent.requests: ${JSON.stringify(agent?.requests)}`);
      ctx.check("B's state has no last request", agent?.lastEnded === null, `agent.lastEnded: ${JSON.stringify(agent?.lastEnded)}`);
      // Claude in A had the request, so nothing is reported as lost in the session it was moved from.
      ctx.check("B's state reports no request lost in the session it moved from", agent?.movedFrom === null, `agent.movedFrom: ${JSON.stringify(agent?.movedFrom)}`);
      const undelivered = ctx.bridge.events.filter((e) => e.kind === "request.undelivered" && e.request === id);
      ctx.check("A's request was never called undelivered", undelivered.length === 0, undelivered.map((e) => e.msg).join("; ") || "no request.undelivered for it");
      const stopped = ctx.bridge.events.find((e) => e.kind === "request.stopped-following" && e.request === id);
      ctx.check("the bridge recorded that it stopped following A's request", stopped !== undefined, stopped?.msg ?? "no request.stopped-following for it");

      // B's band, as the scratch session's terminal draws it on the new call.
      const screen = await ctx.session.waitForScreen("B's band on the live call", /Voice active/u, 30_000, ctx.signal);
      // The band polls about once a second; give it a few polls of the live call's state.
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      const settled = await ctx.session.read();
      const band = settled.split("\n").filter((line) => line.includes("Voice active")).join(" | ") || screen.split("\n").filter((line) => line.includes("Voice active")).join(" | ");
      ctx.check("B's band shows no warning on the new call", !/⚠️|didn't receive/u.test(settled), `band: ${band.trim()}`);

      await ctx.hangUp();
    } finally {
      await new Promise<void>((resolve) => {
        inbox.server.close(() => {
          resolve();
        });
      });
    }
  },
};

export default scenario;
