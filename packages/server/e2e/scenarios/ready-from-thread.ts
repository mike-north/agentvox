/**
 * An agent gets a call ready for the person it works for, and the call waits for the person.
 *
 * The bridge starts bound to another session, as when the person last called from elsewhere. The
 * person types into the scratch session (no call is up, so nothing is spoken) and asks it to get an
 * Agent Vox call ready. The session uses `ready`, which moves the idle bridge to its own session and
 * brings up the companion page. The scenario then asserts what the product promises: the binding
 * is the asking session's, the page's Call button names that session as its destination, and no
 * voice session opens (nothing is billed) until the scripted press of Call, after which the call
 * starts as usual.
 *
 * The bridge it starts from is bound to a session this run never starts, whose socket does not
 * exist: `ready` moves a binding whether or not the session it held is still reachable, so the
 * scenario needs no second Claude session. The run's bridge refuses browser automation
 * (`bridge.ts`) and the scratch session may not run `open`, so readying never reaches the
 * developer's own browsers; the run's page is already open in the run's Chrome.
 *
 * It runs once per surface, since `ready` is an agent capability with MCP and CLI parity:
 * `ready-from-thread-mcp` loads the MCP server (the port guard refuses `vox` on the command line),
 * and `ready-from-thread-cli` loads none, so only `vox ready` through Bash can ready the call.
 * Tier A only: the voice model takes no part until the press.
 *
 * @see docs/superpowers/specs/2026-12-09-ready-call.md
 */
import type { LoggedEvent } from "../../src/observability/events.js";
import type { GuardRecord } from "../harness/port-guard.js";
import type { Scenario, ScenarioContext } from "../harness/scenario.js";
import type { SayPath } from "../harness/scratch-session.js";

/** The surface id the bridge names on a binding that `ready` made (`READY_SURFACE_ID` in `server.ts`). */
const READY_SURFACE = "agent-ready";

/** How long the scenario watches for a call starting on its own once the session has its answer. */
const NO_CALL_WATCH_MS = 5_000;

/** The session the bridge is bound to before the person asks: one this run never starts. */
const ELSEWHERE = { sessionId: "ready-from-thread-elsewhere", label: "elsewhere-project" } as const;

const READY_TOOL: Record<SayPath, string> = { mcp: "mcp__vox__ready", cli: "Bash(vox ready:*)" };

const ASK: Record<SayPath, string> = {
  mcp: "Get an Agent Vox voice call ready with me using the vox ready MCP tool, then tell me what it said. Do not do anything else.",
  cli: "Get an Agent Vox voice call ready with me by running `vox ready` once in Bash, then tell me what it said. Do not do anything else.",
};

/** What `ready` answers when it readied the call (`ready-command.ts`), as the session's screen shows it. */
const READIED = /set to talk to this session/;

/** Events that mean a call was placed or a billed voice session was asked for. */
const CALL_STARTING_KINDS: ReadonlySet<string> = new Set(["call.placed", "voice.started", "voice.ready", "voice.start-failed", "voice.create-retry"]);

/** Whether a guard record shows the session used this surface's ready, and was allowed to. */
function readiedThrough(say: SayPath, record: GuardRecord): boolean {
  if (record.event !== "PreToolUse" || !record.allow) return false;
  return say === "mcp" ? record.tool === "mcp__vox__ready" : record.tool === "Bash" && /\bvox ready\b/.test(record.input ?? "");
}

function callStarting(events: readonly LoggedEvent[], sinceSeq: number): LoggedEvent[] {
  return events.filter((e) => e.seq > sinceSeq && CALL_STARTING_KINDS.has(e.kind));
}

async function readyFromThread(ctx: ScenarioContext, say: SayPath): Promise<void> {
  const standIn = ctx.standIn;
  if (standIn === null) throw new Error("ready-from-thread runs in Tier A only");
  const bridge = ctx.bridge;
  const asking = ctx.session.sessionId;
  bridge.server.bindSession({
    sessionId: ELSEWHERE.sessionId, socketPath: "/nonexistent/ready-from-thread-elsewhere.sock", token: null,
    label: ELSEWHERE.label, cwd: null, interrupt: { kind: "none" },
  });
  ctx.check(
    "before the ask, the bridge is bound to another session with no call up",
    bridge.server.stateStore.state.session?.id === ELSEWHERE.sessionId && bridge.server.stateStore.state.call.phase === "idle",
    `bound to ${String(bridge.server.stateStore.state.session?.id)}, call ${bridge.server.stateStore.state.call.phase}`,
  );
  const sinceSeq = bridge.events.at(-1)?.seq ?? 0;
  const voiceSessionsBefore = standIn.record.sessions.length;

  await ctx.session.type(ASK[say]);
  const bound = await ctx.waitForEvent(
    "the session's ready to bind the bridge",
    (e) => e.seq > sinceSeq && e.kind === "session.bound" && e.surface === READY_SURFACE,
    120_000,
  );
  ctx.check("ready bound the bridge to the asking session", bridge.server.boundSession?.sessionId === asking, `${bound.msg}; bound session ${String(bridge.server.boundSession?.sessionId)}, asking session ${asking}`);
  const used = ctx.session.guardRecords().filter((r) => readiedThrough(say, r));
  ctx.check(`the session readied the call through ${READY_TOOL[say]}`, used.length > 0, used.length > 0 ? `${String(used.length)} allowed call(s)` : "no allowed ready call in the guard log");
  try {
    await ctx.session.waitForScreen("ready's answer that the call is readied", READIED, 60_000, ctx.signal);
    ctx.check("ready told the session the call is readied", true, `the screen shows ${READIED.source}`);
  } catch (err) {
    ctx.check("ready told the session the call is readied", false, err instanceof Error ? err.message.slice(0, 600) : String(err));
  }

  const label = bridge.server.stateStore.state.session?.label ?? "";
  const expected = `To ${label}`;
  try {
    await ctx.chrome.waitUntil(
      `the Call button to name ${label}`,
      `(() => { const d = document.getElementById('call-destination'); return d !== null && !d.hidden && d.textContent === ${JSON.stringify(expected)}; })()`,
      20_000,
    );
    ctx.check("the page's Call button names the asking session, not the one it was bound to", label !== "" && label !== ELSEWHERE.label, `#call-destination reads "${expected}"`);
  } catch (err) {
    const shown = await ctx.chrome.page.evaluate("document.getElementById('call-destination')?.textContent ?? null").catch(() => null);
    ctx.check("the page's Call button names the asking session, not the one it was bound to", false, `expected "${expected}", page shows ${JSON.stringify(shown)}: ${err instanceof Error ? err.message : String(err)}`);
  }

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, NO_CALL_WATCH_MS);
    ctx.signal.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(ctx.signal.reason instanceof Error ? ctx.signal.reason : new Error("the scenario's time ran out"));
    }, { once: true });
  });
  const early = callStarting(bridge.events, sinceSeq);
  const opened = standIn.record.sessions.length - voiceSessionsBefore;
  ctx.check(
    "no call was placed and no voice session opened before the person pressed Call",
    early.length === 0 && opened === 0 && bridge.server.stateStore.state.call.phase === "idle",
    `${String(opened)} voice session(s) opened; ${early.length === 0 ? "no placement or voice event" : early.map((e) => `${e.kind} at seq ${String(e.seq)}`).join(", ")}; call ${bridge.server.stateStore.state.call.phase} ${String(NO_CALL_WATCH_MS / 1000)} s after ready answered`,
  );

  await ctx.startCall(sinceSeq);
  const started = bridge.events.find((e) => e.seq > sinceSeq && e.kind === "voice.started");
  const boundTo = (started?.data as { boundTo?: unknown } | undefined)?.boundTo;
  ctx.check(
    "pressing Call opened one voice session, for the asking session",
    standIn.record.sessions.length - voiceSessionsBefore === 1 && boundTo === label,
    `${String(standIn.record.sessions.length - voiceSessionsBefore)} voice session(s); voice.started bound to ${JSON.stringify(boundTo)}, asking session's label ${JSON.stringify(label)}`,
  );
  await ctx.hangUp();
}

function scenario(say: SayPath): Scenario {
  return {
    name: `ready-from-thread-${say}`,
    summary: `Asked in the terminal, the session readies a call through ${say === "mcp" ? "the ready MCP tool" : "vox ready on the command line"}; the page names it and no call starts until Call is pressed.`,
    tiers: ["A"],
    utterance: "Thanks, that's all.",
    say,
    caller: "companion-page",
    allowedTools: [READY_TOOL[say]],
    timeoutMs: 240_000,
    run: (ctx) => readyFromThread(ctx, say),
  };
}

const variants: readonly Scenario[] = [scenario("mcp"), scenario("cli")];
export default variants;
