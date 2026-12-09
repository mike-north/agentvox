/**
 * Bug: a false warning as the first thing in the band on a new call. A call in session A ended
 * while Claude there had a spoken request; the user pressed Call in session B, and B's band read
 * "Claude didn't receive your last request" before they had said anything. A's request had crossed
 * the re-bind into B's state, ended "undelivered" though Claude in A had it.
 *
 * Two variants, by where A's request was when the call moved:
 *  - `rebind-last-request`: Claude in A had taken it up and was working on it. After the move B's
 *    state has no last request, nothing in flight and nothing reported from A; the bridge records
 *    the request as no longer followed (`request.stopped-following`), never `request.undelivered`;
 *    and B's band shows no warning.
 *  - `rebind-last-request-handed-over`: A's plugin had claimed it and was holding it for the end of
 *    A's turn, so Claude in A runs it after its current work. After the move B's state reports it
 *    as still with A (`agent.movedFrom`, status `handed-over`), the bridge records it as no longer
 *    followed and never as undelivered, and B's band carries the plain note (📨), with no warning.
 *
 * Session B is the run's scratch Claude Code session. Call there is what pressing Call in its band
 * sends, a `call.place` naming it, or the running bridge's ring capability on a host without
 * the band. Both bind the session and wait for page pickup. Session A plays a second session through the
 * bridge's own routes, as its plugin and hooks would: it attaches and claims the request
 * (`/api/requests/claim`) and, when Claude there takes it up, reports its turn starting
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
import { dirname, join } from "node:path";
import { socketFetch } from "../../src/socket-http.js";
import type { Scenario, ScenarioContext } from "../harness/scenario.js";

const REQUEST = "Build the demo and tell me when it is ready.";
const SESSION_A = "e2e-session-a";

/** Posts `body` as JSON to the run's bridge and returns the parsed answer. */
async function post(ctx: ScenarioContext, path: string, body: unknown): Promise<unknown> {
  return postToBridge(ctx.bridge.port, ctx.bridge.socketPath, path, body);
}

/** Posts as a terminal caller, so the scenario exercises the run's private bridge listener. */
export async function postToBridge(port: number, socketPath: string | null, path: string, body: unknown): Promise<unknown> {
  if (socketPath === null) throw new Error("the run's bridge has no private socket");
  const home = dirname(dirname(dirname(socketPath)));
  const res = await socketFetch(port, home)(`http://127.0.0.1:${String(port)}${path}`, {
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

/** Where A's request is when the call moves: started by Claude there, or claimed and waiting. */
type InA = "taken-up" | "handed-over";

function moveScenario(inA: InA): Scenario {
  return {
    name: inA === "taken-up" ? "rebind-last-request" : "rebind-last-request-handed-over",
    summary:
      inA === "taken-up"
        ? "Moving the call to another session while Claude works on a request shows no warning on the new call."
        : "Moving the call while another session holds a request it has not started says plainly, with no warning, that it is still there.",
    tiers: ["A"],
    utterance: REQUEST,
    say: "mcp",
    caller: "companion-page",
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

        // A call in A, with a request A's plugin claims.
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
        if (inA === "taken-up") {
          // Claude in A starts on it and is still working on it.
          await post(ctx, "/hooks/user-prompt-submit", { session_id: SESSION_A, prompt: typeof claimed?.text === "string" ? claimed.text : "" });
          await ctx.waitForEvent("A takes the request up", (e) => e.kind === "request.taken-up" && e.request === id);
        } else {
          // Claude in A is busy: its plugin holds the claimed request for the end of A's turn.
          const held = agentOf(await ctx.snapshot());
          ctx.check("A holds the request, handed over and not yet started", JSON.stringify(held?.requests) === JSON.stringify([{ id, delivery: "delivered" }]), `agent.requests: ${JSON.stringify(held?.requests)}`);
        }

        // The call in A ends.
        await ctx.hangUp();
        await ctx.waitForEvent("the bridge to note the call ended mid-request", (e) => e.kind === "request.voice-ended" && e.request === id);

        // A band-less ring waits for pickup; the direct Call action authorizes the page to start.
        const ended = ctx.bridge.events.at(-1)?.seq ?? 0;
        const withoutBand = inA === "taken-up";
        const placed = withoutBand
          ? await post(ctx, "/api/tools/ring", { sessionId: ctx.session.sessionId })
          : await post(ctx, "/api/surface/commands", {
            surface: { host: "claude-code", role: "control", id: "band-session-b" },
            command: { type: "command", id: "call-in-b", name: "call.place", args: { sessionId: ctx.session.sessionId } },
          });
        const placedJson = JSON.stringify(placed);
        ctx.check("B requested a call", placedJson.includes(withoutBand ? '"ok":true' : '"outcome":"placing"'), placedJson);
        await ctx.chrome.navigate(`http://127.0.0.1:${String(ctx.bridge.port)}/`);
        if (withoutBand) {
          await ctx.chrome.waitUntil("the visible ring countdown", "document.getElementById('start-hint')?.textContent.startsWith('Ringing')");
          const countdown = await ctx.chrome.page.evaluate("document.getElementById('start-hint').textContent");
          ctx.check("the page shows a pickup countdown", typeof countdown === "string" && /(?:5:00|4:\d\d)/u.test(countdown), String(countdown));
          const beforePickup = await ctx.snapshot();
          ctx.check("the ring is idle before pickup", JSON.stringify(beforePickup).includes('"phase":"idle"'), "bridge state before pressing Call");
          await ctx.startCall(ended);
        } else {
          await ctx.waitForEvent("the direct Call connects without a second press", (e) => e.seq > ended && e.kind === "voice.ready");
        }

        const agent = agentOf(await ctx.snapshot());
        ctx.check("B's state has no request in flight", Array.isArray(agent?.requests) && agent.requests.length === 0, `agent.requests: ${JSON.stringify(agent?.requests)}`);
        ctx.check("B's state has no last request", agent?.lastEnded === null, `agent.lastEnded: ${JSON.stringify(agent?.lastEnded)}`);
        const movedFrom = JSON.stringify(agent?.movedFrom);
        if (inA === "taken-up") {
          // Claude in A had started on it, so nothing is reported from the session it moved from.
          ctx.check("B's state reports nothing from the session it moved from", agent?.movedFrom === null, `agent.movedFrom: ${movedFrom}`);
        } else {
          const expected = JSON.stringify({ label: "session-a", request: id, status: "handed-over" });
          ctx.check("B's state reports the request as still with session A", movedFrom === expected, `agent.movedFrom: ${movedFrom}`);
        }
        const undelivered = ctx.bridge.events.filter((e) => e.kind === "request.undelivered" && e.request === id);
        ctx.check("A's request was never called undelivered", undelivered.length === 0, undelivered.map((e) => e.msg).join("; ") || "no request.undelivered for it");
        const withdrawn = ctx.bridge.events.filter((e) => e.kind === "request.withdrawn" && e.request === id);
        ctx.check("A's request was never withdrawn from A", withdrawn.length === 0, withdrawn.map((e) => e.msg).join("; ") || "no request.withdrawn for it");
        const stopped = ctx.bridge.events.find((e) => e.kind === "request.stopped-following" && e.request === id);
        ctx.check("the bridge recorded that it stopped following A's request", stopped !== undefined, stopped?.msg ?? "no request.stopped-following for it");

        // B's band, as the scratch session's terminal draws it on the new call.
        const screen = await ctx.session.waitForScreen("B's band on the live call", /Voice active/u, 30_000, ctx.signal);
        // The band polls about once a second; give it a few polls of the live call's state.
        await new Promise((resolve) => setTimeout(resolve, 3_000));
        const settled = await ctx.session.read();
        const band = settled.split("\n").filter((line) => line.includes("Voice active")).join(" | ") || screen.split("\n").filter((line) => line.includes("Voice active")).join(" | ");
        ctx.check("B's band shows no warning on the new call", !/⚠️|didn't receive/u.test(settled), `band: ${band.trim()}`);
        if (inA === "handed-over") ctx.check("B's band carries the plain note that the request is still in A", band.includes("📨"), `band: ${band.trim()}`);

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
}

const scenarios: readonly Scenario[] = [moveScenario("taken-up"), moveScenario("handed-over")];

export default scenarios;
