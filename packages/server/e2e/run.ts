/**
 * `pnpm e2e:call`: runs call-loop scenarios end to end with nobody at the keyboard and reports
 * pass or fail for each.
 *
 *   pnpm e2e:call                         every Tier A scenario, against this checkout
 *   pnpm e2e:call what-branch             one scenario
 *   pnpm e2e:call --tier B what-branch    the real voice model (local only; costs money)
 *   pnpm e2e:call --checkout <repo root>  another checkout's bridge, plugin and `vox mcp`
 *   pnpm e2e:call --session-cwd <dir>     the scratch session's working directory (default: the checkout)
 *   pnpm e2e:call --keep                  keep each run directory (logs, plugin copy, audio)
 *
 * For each scenario the runner owns, starts and tears down: a bridge on a fresh free port, the
 * voice stand-in (Tier A), a scratch Claude Code session bound to that bridge, and headless Chrome
 * on the companion page. It proves the session is isolated before the call, and on any outcome
 * stops only what it started, by the pid or terminal id it recorded. The report goes to
 * `scratch/call-loop-reports/<stamp>/` in this checkout (and is printed).
 *
 * @see ../../../docs/superpowers/specs/2026-11-10-call-test-loop.md
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { LoggedEvent } from "../src/observability/events.js";
import { LIVE_BRIDGE_PORT, startBridge, type RunningBridge } from "./harness/bridge.js";
import { HeadlessChrome, signalGroup } from "./harness/chrome.js";
import { renderReport, type ScenarioResult } from "./harness/report.js";
import type { Check, Scenario, ScenarioContext, Tier } from "./harness/scenario.js";
import { classifyStartScreen, ScratchSession, stopTerminal } from "./harness/scratch-session.js";
import { freePort, synthesizeSpeech } from "./harness/system.js";
import { VoiceStandIn } from "./harness/voice-stand-in.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const THIS_CHECKOUT = resolve(HERE, "../../..");
/** Tier B's cap on each scenario's call, set by the run's cost limit. */
const TIER_B_CALL_CAP_MS = 90_000;
/** How long a scratch session may take to show its prompt and appear among Claude's sessions. */
const SESSION_READY_MS = 60_000;

/** What the runner started for one scenario, recorded the moment each thing exists. */
interface Owned {
  chromePid: number | null;
  chrome: HeadlessChrome | null;
  terminal: string | null;
  session: ScratchSession | null;
  bridge: RunningBridge | null;
  standIn: VoiceStandIn | null;
}

/** Stops everything in `owned`, newest first, and never anything else. Never throws. */
async function teardown(owned: Owned): Promise<void> {
  if (owned.chrome !== null) await owned.chrome.stop().catch(() => undefined);
  else if (owned.chromePid !== null) signalGroup(owned.chromePid, "SIGKILL");
  if (owned.session !== null) await owned.session.stop().catch(() => undefined);
  else if (owned.terminal !== null) await stopTerminal(owned.terminal).catch(() => undefined);
  if (owned.bridge !== null) await owned.bridge.close().catch(() => undefined);
  if (owned.standIn !== null) await owned.standIn.close().catch(() => undefined);
}

/** Every teardown still pending, so an interrupt can run them before exiting. */
const pending = new Set<Owned>();
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void Promise.all([...pending].map(teardown)).finally(() => {
      process.exit(130);
    });
  });
}

/** Resolves `promise`, or rejects with `what` after `ms`. */
function within<T>(what: string, ms: number, promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`${what}: timed out after ${String(ms)} ms`));
      }, ms);
    }),
  ]).finally(() => {
    clearTimeout(timer);
  });
}

/** Waits for the first event in `events` (a live array) matching `match`. */
async function waitForEvent(events: readonly LoggedEvent[], what: string, match: (e: LoggedEvent) => boolean, timeoutMs = 60_000): Promise<LoggedEvent> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = events.find(match);
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`timed out after ${String(timeoutMs)} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Binds the bridge to the scratch session once Claude Code lists it, retrying until then. */
async function bindWhenListed(bridge: RunningBridge, session: ScratchSession): Promise<void> {
  const deadline = Date.now() + SESSION_READY_MS;
  for (;;) {
    try {
      await bridge.bind(session.sessionId);
      return;
    } catch (err) {
      if (Date.now() > deadline) throw new Error(`could not bind the scratch session: ${err instanceof Error ? err.message : String(err)}`);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

async function runScenario(scenario: Scenario, tier: Tier, checkout: string, sessionCwd: string, keep: boolean): Promise<ScenarioResult> {
  const runDir = mkdtempSync(join(tmpdir(), `agentvox-e2e-${scenario.name}-`));
  const owned: Owned = { chromePid: null, chrome: null, terminal: null, session: null, bridge: null, standIn: null };
  pending.add(owned);
  const checks: Check[] = [];
  const notes: string[] = [];
  const started = Date.now();
  let error: string | null = null;
  let screen = "";
  try {
    const port = await freePort();
    // Any `vox` this run starts (the scratch session's MCP server, a Bash `vox say`) uses the test port.
    process.env["VOX_PORT"] = String(port);
    notes.push(`port ${String(port)}, run directory ${runDir}`);
    const wav = join(runDir, "request.wav");
    await synthesizeSpeech(scenario.utterance, join(runDir, "request.aiff"), wav);

    owned.standIn = tier === "A" ? new VoiceStandIn() : null;
    owned.bridge = await startBridge({ checkout, port, eventsDir: join(runDir, "events"), liveSessionDeps: owned.standIn?.deps ?? null });
    const bridge = owned.bridge;

    owned.session = await ScratchSession.start({
      checkout,
      cwd: sessionCwd,
      port,
      runDir,
      allowedTools: scenario.allowedTools,
      onTerminal: (id) => {
        owned.terminal = id;
      },
    });
    const session = owned.session;
    const ready = await session.waitForScreen("the scratch session's prompt", { test: (screen: string) => classifyStartScreen(screen) !== null }, SESSION_READY_MS);
    if (classifyStartScreen(ready) === "trust") {
      throw new Error(`Claude Code asks whether to trust ${sessionCwd}; the loop does not answer it. Use a folder Claude Code already trusts (--session-cwd), or trust it yourself in a normal session.`);
    }
    for (const line of session.proveIsolated(port)) notes.push(`isolation: ${line}`);
    await bindWhenListed(bridge, session);
    const bound = await waitForEvent(bridge.events, "the session bound", (e) => e.kind === "session.bound");
    notes.push(`bound: ${bound.msg}`);
    // A user's session has its plugin polling long before they speak; start the call only once
    // this one's is, so the request takes the plugin's path every run instead of racing it.
    const attached = await waitForEvent(bridge.events, "the session's plugin to poll for requests", (e) => e.kind === "request.plugin-attached", SESSION_READY_MS);
    notes.push(`plugin: ${attached.msg}`);

    owned.chrome = await HeadlessChrome.launch({
      profileDir: join(runDir, "chrome"),
      wav,
      url: `http://127.0.0.1:${String(port)}/`,
      onSpawn: (pid) => {
        owned.chromePid = pid;
      },
    });
    const chrome = owned.chrome;

    const ctx: ScenarioContext = {
      tier,
      standIn: owned.standIn,
      bridge,
      chrome,
      session,
      checkout,
      sessionCwd,
      startCall: async () => {
        await chrome.waitUntil("the Start call button", "!document.getElementById('start').hidden");
        await chrome.page.evaluate("document.getElementById('start').click()");
        await waitForEvent(bridge.events, "the voice session ready", (e) => e.kind === "voice.ready", 45_000);
      },
      hangUp: async () => {
        await chrome.waitUntil("the End button", "!document.getElementById('end').disabled");
        await chrome.page.evaluate("document.getElementById('end').click()");
        await waitForEvent(bridge.events, "the call to end", (e) => e.kind === "call.ended" || e.kind === "voice.ended" || e.kind === "voice.closed", 30_000);
      },
      waitForEvent: (what, match, timeoutMs) => waitForEvent(bridge.events, what, match, timeoutMs),
      snapshot: async () => {
        const res = await fetch(`http://127.0.0.1:${String(port)}/api/surface/snapshot?host=cli&role=launcher&surfaceId=call-loop`);
        return res.json();
      },
      check: (name, ok, evidence) => {
        checks.push({ name, ok, evidence });
      },
      note: (line) => {
        notes.push(line);
      },
    };
    const cap = tier === "B" ? Math.min(scenario.timeoutMs, TIER_B_CALL_CAP_MS + 60_000) : scenario.timeoutMs;
    const callCap =
      tier === "B"
        ? setTimeout(() => {
            notes.push("Tier B call cap reached: hanging up");
            void chrome.page.evaluate("document.getElementById('end').click()").catch(() => undefined);
          }, TIER_B_CALL_CAP_MS)
        : undefined;
    try {
      await within(scenario.name, cap, scenario.run(ctx));
    } finally {
      clearTimeout(callCap);
    }
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  // Every path reaches here (the catch above takes any failure), so teardown always runs.
  screen = owned.session === null ? "" : await owned.session.read().catch(() => "");
  // The page's captions are what the voice model heard and said, as the user would read them.
  const captions = owned.chrome === null ? "" : await owned.chrome.page.evaluate("document.getElementById('transcript')?.innerText ?? ''").catch(() => "");
  if (typeof captions === "string" && captions.trim() !== "") notes.push(`page captions: ${captions.replace(/\s+/g, " ").slice(0, 600)}`);
  const events = owned.bridge?.events ?? [];
  await teardown(owned);
  pending.delete(owned);
  const result: ScenarioResult = {
    name: scenario.name,
    summary: scenario.summary,
    tier,
    ok: error === null && checks.length > 0 && checks.every((c) => c.ok),
    durationMs: Date.now() - started,
    checks,
    error,
    notes,
    events: [...events],
    screenTail: screen.split("\n").slice(-40).join("\n"),
    audio: owned.standIn?.record.audio ?? null,
  };
  if (!keep) rmSync(runDir, { recursive: true, force: true });
  return result;
}

/** Loads every scenario in `scenarios/`, or the named ones, in the order named. */
async function loadScenarios(names: readonly string[]): Promise<Scenario[]> {
  const dir = join(HERE, "scenarios");
  const available = readdirSync(dir).filter((f) => f.endsWith(".ts")).map((f) => f.slice(0, -3));
  const wanted = names.length > 0 ? names : available;
  const unknown = wanted.filter((n) => !available.includes(n));
  if (unknown.length > 0) throw new Error(`no such scenario: ${unknown.join(", ")} (have ${available.join(", ")})`);
  const loaded: Scenario[] = [];
  for (const name of wanted) {
    const mod = (await import(pathToFileURL(join(dir, `${name}.ts`)).href)) as { default: Scenario };
    loaded.push(mod.default);
  }
  return loaded;
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      tier: { type: "string", default: "A" },
      checkout: { type: "string" },
      "session-cwd": { type: "string" },
      keep: { type: "boolean", default: false },
    },
  });
  const tier = values.tier === "B" ? "B" : values.tier === "A" ? "A" : null;
  if (tier === null) throw new Error(`--tier must be A or B, not ${values.tier}`);
  if (process.env["VOX_PORT"] === String(LIVE_BRIDGE_PORT)) throw new Error(`VOX_PORT is ${String(LIVE_BRIDGE_PORT)}, the live bridge's port; unset it or pick another`);
  const checkout = resolve(values.checkout ?? THIS_CHECKOUT);
  const sessionCwd = resolve(values["session-cwd"] ?? checkout);
  for (const built of ["packages/server/public/main.js", "packages/contracts/dist/index.js", "packages/server/dist/cli.js"]) {
    if (!existsSync(join(checkout, built))) throw new Error(`${checkout} is not built (no ${built}); run pnpm build there first`);
  }
  const scenarios = (await loadScenarios(positionals)).filter((s) => s.tiers.includes(tier));
  if (scenarios.length === 0) throw new Error(`no scenario runs in Tier ${tier}`);

  const results: ScenarioResult[] = [];
  for (const scenario of scenarios) {
    process.stdout.write(`… ${scenario.name} (Tier ${tier})\n`);
    const result = await runScenario(scenario, tier, checkout, sessionCwd, values.keep);
    process.stdout.write(`${result.ok ? "PASS" : "FAIL"} ${scenario.name} (${(result.durationMs / 1000).toFixed(1)} s)\n`);
    results.push(result);
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outDir = join(THIS_CHECKOUT, "scratch", "call-loop-reports", `${stamp}-tier-${tier}`);
  mkdirSync(outDir, { recursive: true });
  const rate = Number(process.env["VOX_E2E_USD_PER_MINUTE"] ?? "");
  const { markdown, json } = renderReport({ tier, checkout, sessionCwd, results, ...(Number.isFinite(rate) && rate > 0 ? { ratePerMinute: rate } : {}) });
  writeFileSync(join(outDir, "report.md"), markdown);
  writeFileSync(join(outDir, "report.json"), json);
  process.stdout.write(`\n${markdown}\nreport: ${join(outDir, "report.md")}\n`);
  process.exitCode = results.every((r) => r.ok) ? 0 : 1;
}

main().catch((err: unknown) => {
  process.stderr.write(`e2e:call: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 2;
});
