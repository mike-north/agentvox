/**
 * `pnpm e2e:call`: runs call-loop scenarios end to end with nobody at the keyboard and reports
 * scenario outcomes and budget skips. A run with only budget skips writes a report and exits 3
 * (no verdict).
 *
 *   pnpm e2e:call                              every Tier A scenario, against this checkout
 *   pnpm e2e:call what-branch                  one scenario file (all its variants)
 *   pnpm e2e:call what-branch-cli              one variant
 *   pnpm e2e:call --tier B what-branch-mcp     the real voice model: named scenarios only, local only, costs money
 *   pnpm e2e:call --list --tier B             list Tier B scenarios without starting a run
 *   pnpm e2e:call --tier B --budget-minutes 6 …  allow more than the default 3 call-minutes for the run
 *   pnpm e2e:call --checkout <repo root>       another checkout's bridge, page, plugin and `vox`
 *   pnpm e2e:call --keep                       keep the run's root, in /tmp (logs, plugin copy, audio); later runs never sweep it
 *   pnpm e2e:call --expect-unpinned phone-link  a checkout older than the pin: the pin check is waived, and says so
 *
 * For each scenario the runner owns, starts and tears down: a probe listener, a bridge on a fresh
 * free port, the voice stand-in (Tier A), a scratch Claude Code session in the run's own directory
 * bound to that bridge, and headless Chrome on the companion page. It proves the session is
 * isolated before the call, makes the checks every run makes after it, stops only what it
 * started (by the pid or terminal id it recorded), and removes the run's traces from the user's
 * Claude Code config. A phone-link scenario also gets a LocalStack bucket of its own for the
 * bridge's mailbox, deleted at teardown, and its Chrome profile (which holds the link) is removed
 * even under `--keep`; it runs only when `VOX_E2E_LOCALSTACK_ENDPOINT` names LocalStack, and is
 * skipped otherwise. `--expect-unpinned` waives its pin check for a checkout older than the pin.
 * One run at a time: a run takes the machine-wide run lock first and waits for a run holding it. The report goes to `scratch/call-loop-reports/<stamp>/` in this checkout.
 * Each scenario has a deadline (10 min, re-armed per scenario): past it the run starts nothing more,
 * kills the commands still running, tears down what it started, releases the lock and exits 2,
 * naming the stage it was in. `VOX_E2E_SCENARIO_DEADLINE_MS=<ms>` shortens it, only to force that.
 *
 * @see ../../../docs/superpowers/specs/2026-11-10-call-test-loop.md
 */
import { errorMessage } from "../src/util/error-message.js";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { LoggedEvent } from "../src/observability/events.js";
import { LIVE_BRIDGE_PORT, startBridge, type RunningBridge } from "./harness/bridge.js";
import { HeadlessChrome } from "./harness/chrome.js";
import { CHROME_PATH, signalGroup } from "./harness/headless-chrome.js";
import { LOCALSTACK_ENDPOINT_ENV, LocalstackMailbox, localstackEndpoint, phoneLinkKey, readPhoneLink } from "./harness/localstack.js";
import { mintPhoneLink } from "./harness/phone-link.js";
import {
  attributeChanges,
  changedProjects,
  findTraces,
  leftoversBySession,
  projectSlug,
  purgeProject,
  removeLeftovers,
  sessionPid,
  snapshotProjects,
  userClaudeHome,
  waitForExit,
  isLoopRunPath,
  type ChangedProject,
  type ClaudeHome,
} from "./harness/claude-traces.js";
import { bridgeHomeTraces, makeBridgeHome, makeProbeSocketDir, removeBridgeHome } from "./harness/bridge-home.js";
import { isRunRootKept, makeRunRoot, markRunRootKept, RUN_ROOT_PREFIX, sweepStaleRunRoots } from "./harness/run-root.js";
import { budgetSkipLine, callFitsBudget } from "./harness/call-budget.js";
import { exitAfterReport } from "./harness/exit-after-report.js";
import { CallCap, callHasEnded, currentCall, dropCheck, hangUp, isCallEnd } from "./harness/call-end.js";
import { callMs, renderReport, type ScenarioResult } from "./harness/report.js";
import { REQUEST_AUDIO, permissionStall, replyTokensIn } from "./harness/run-checks.js";
import { runExitCode, scenarioLine } from "./harness/run-exit.js";
import { RunAbandoned, RunDeadline, RunDeadlineExceeded, SCENARIO_DEADLINE_ENV, scenarioDeadlineMs } from "./harness/run-deadline.js";
import { acquireRunLockTakingOver, describeHolder, type AcquiredRunLock, type RunLockHolder } from "./harness/run-lock.js";
import { cleanUpDeadRun, ManifestWriter, readManifests, type CleanupDeps } from "./harness/run-manifest.js";
import type { Check, PhoneContext, Scenario, ScenarioContext, Tier } from "./harness/scenario.js";
import { classifySessionFailure } from "./harness/session-api-errors.js";
import { settleScenarioFiles } from "./harness/scenario-evidence.js";
import { ScratchSession, stopTerminal } from "./harness/scratch-session.js";
import { countingListener, countingSocket, exec, freePort, invocationDir, isRunning, killRunningCommands, processGroupMembers, scratchCommitArgs, synthesizeSpeech, type CountingListener, type CountingSocket } from "./harness/system.js";
import { VoiceStandIn } from "./harness/voice-stand-in.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const THIS_CHECKOUT = resolve(HERE, "../../..");
/** Tier B's cap on each scenario's call. */
const TIER_B_CALL_CAP_MS = 90_000;
/**
 * How long after the cap's hang-up a Tier B call may still be up before the scenario is stopped
 * outright: teardown then closes the bridge and kills Chrome, which ends the call whether or not
 * the hang-up worked. A call is so bounded by the cap, this grace and teardown's own steps.
 */
const TIER_B_HANG_UP_GRACE_MS = 15_000;
/** Tier B's default budget of call-minutes for a whole run; more takes `--budget-minutes`. */
const TIER_B_DEFAULT_BUDGET_MINUTES = 3;
/** How long a scratch session may take to show its prompt and appear among Claude's sessions. */
const SESSION_READY_MS = 60_000;
/** Longest any one teardown step may take, so a stuck step cannot hold up the rest. */
const TEARDOWN_STEP_MS = 15_000;
/** How long a run waits for another run's lock before refusing; a long run of scenarios fits. */
const RUN_LOCK_WAIT_MS = 15 * 60_000;

/**
 * Longest one scenario may hold the run lock: its own cap (240 s in Tier A), setup and the checks
 * after it, and teardown, with room to spare. Re-armed for every scenario, so a stall is cut
 * wherever it falls. With {@link DEADLINE_SETTLE_MS} and {@link DEADLINE_TEARDOWN_MS} after it, a
 * stalled scenario frees the lock within about 14.5 minutes of starting, inside the 15 minutes
 * ({@link RUN_LOCK_WAIT_MS}) a waiting run gives the holder. `VOX_E2E_SCENARIO_DEADLINE_MS`
 * shortens it, only to force an expiry.
 */
const SCENARIO_DEADLINE_MS = 10 * 60_000;
/** Longest the clean-up after a dead run (a stale lock taken over) may hold the lock. */
const STALE_CLEANUP_DEADLINE_MS = 5 * 60_000;
/** Once a deadline passes: how long what was being started may take to finish starting, so teardown sees it. */
const DEADLINE_SETTLE_MS = 70_000;
/** Once a deadline passes: how long teardown may take before the lock is released anyway. */
const DEADLINE_TEARDOWN_MS = 3 * 60_000;

/** What the runner started for one scenario, recorded the moment each thing exists. */
interface Owned {
  readonly runDir: string;
  readonly sessionCwd: string;
  /** The bridge's throwaway home (`bridge-home.ts`), outside the run directory. */
  readonly bridgeHome: string;
  readonly home: ClaudeHome;
  readonly projectsBefore: ReadonlyMap<string, string>;
  probe: CountingListener | null;
  /** The probe socket: a Unix socket of the run's own in its bridge home (`bridge-home.ts`). */
  probeSocket: CountingSocket | null;
  chromePid: number | null;
  chrome: HeadlessChrome | null;
  terminal: string | null;
  session: ScratchSession | null;
  sessionPid: number | null;
  bridge: RunningBridge | null;
  standIn: VoiceStandIn | null;
  /** The run's LocalStack bucket, in a phone-link run. */
  mailbox: LocalstackMailbox | null;
  /** Whether a phone link was minted: Chrome's profile then holds it, key fragment and all. */
  linkMinted: boolean;
  /** The teardown, once begun: every caller awaits the same one. */
  finished: Promise<Finished> | null;
}

/** What teardown found: notes, and the checks about the run's traces in the user's config. */
interface Finished {
  readonly notes: string[];
  readonly checks: Check[];
}

/** Runs `step`, giving up after {@link TEARDOWN_STEP_MS}; never throws, notes what went wrong. */
async function bounded(notes: string[], what: string, step: () => Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      step(),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`gave up after ${String(TEARDOWN_STEP_MS)} ms`));
        }, TEARDOWN_STEP_MS);
      }),
    ]);
  } catch (err) {
    notes.push(`teardown: ${what}: ${errorMessage(err)}`);
  } finally {
    clearTimeout(timer);
  }
}

/** The environment for the `claude` commands the runner itself runs, without its own session's markers. */
function cleanEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("CLAUDE")));
}

/**
 * Stops everything in `owned` and never anything else, in the design note's order: the call
 * through the bridge, the bridge, the scratch session (waiting for its process to exit), Chrome,
 * the stand-in, the probe and the run's LocalStack bucket (emptied and deleted). Then removes the run's traces from the user's Claude Code config
 * and checks none remain. Runs once however many paths reach it; never throws.
 */
function finish(owned: Owned): Promise<Finished> {
  owned.finished ??= (async () => {
    const notes: string[] = [];
    const checks: Check[] = [];
    const bridge = owned.bridge;
    if (bridge !== null) {
      await bounded(notes, "hang up through the bridge", () => bridge.server.endVoice());
      await bounded(notes, "close the bridge", () => bridge.close());
    }
    // Once the bridge has closed, nothing listens on its socket any more.
    removeBridgeHome(owned.bridgeHome, dirname(owned.runDir));
    const socketPath = bridge?.socketPath ?? null;
    const leftByBridge = bridgeHomeTraces({ bridgeHome: owned.bridgeHome, userHome: homedir(), port: bridge?.port ?? null, socketPath });
    const listened = socketPath === null ? "its bridge has no private socket" : `its bridge listened privately at ${socketPath}`;
    checks.push({
      name: "the run's bridge left nothing outside its run directory",
      ok: leftByBridge.length === 0,
      evidence: leftByBridge.length === 0 ? `${listened}; its home ${owned.bridgeHome} removed, and the user's ~/.agentvox holds no socket for its port` : leftByBridge.join("; "),
    });
    const terminal = owned.session?.terminal ?? owned.terminal;
    if (terminal !== null) await bounded(notes, "end the scratch terminal", () => stopTerminal(terminal));
    const sessionId = owned.session?.sessionId ?? null;
    const pid = owned.sessionPid ?? (sessionId === null ? null : sessionPid(owned.home, sessionId));
    let exited = true;
    if (pid !== null) {
      exited = await waitForExit(pid, TEARDOWN_STEP_MS);
      if (!exited) notes.push(`teardown: the scratch session (pid ${String(pid)}) had not exited`);
    }
    const chrome = owned.chrome;
    if (chrome !== null) await bounded(notes, "stop Chrome", () => chrome.stop());
    else if (owned.chromePid !== null) signalGroup(owned.chromePid, "SIGKILL");
    if (owned.linkMinted) {
      // Chrome's history and session files hold the whole link, its key fragment included; they
      // go even when the run directory is kept.
      const profile = join(owned.runDir, "chrome");
      await bounded(notes, "remove Chrome's profile, which holds the link", () => rm(profile, { recursive: true, force: true }));
      checks.push({
        name: "the run's Chrome profile, which held the phone link, was removed",
        ok: !existsSync(profile),
        evidence: existsSync(profile) ? `${profile} is still there` : `${profile} is gone`,
      });
    }
    const standIn = owned.standIn;
    if (standIn !== null) await bounded(notes, "close the stand-in", () => standIn.close());
    const probe = owned.probe;
    if (probe !== null) await bounded(notes, "close the probe listener", () => probe.close());
    const probeSocket = owned.probeSocket;
    if (probeSocket !== null) await bounded(notes, "close the probe socket", () => probeSocket.close());
    const mailbox = owned.mailbox;
    if (mailbox !== null) {
      await bounded(notes, "delete the run's LocalStack bucket", () => mailbox.destroy());
      let gone: boolean | string;
      try {
        gone = await Promise.race([
          mailbox.gone(),
          new Promise<string>((resolve) => {
            setTimeout(() => {
              resolve(`HeadBucket gave no answer in ${String(TEARDOWN_STEP_MS)} ms`);
            }, TEARDOWN_STEP_MS).unref();
          }),
        ]);
      } catch (err) {
        gone = errorMessage(err);
      }
      checks.push({
        name: "the run's LocalStack bucket was deleted",
        ok: gone === true,
        evidence: gone === true ? `HeadBucket ${mailbox.bucket}: 404` : gone === false ? `${mailbox.bucket} still exists` : `could not tell: ${gone}`,
      });
      mailbox.close();
    }

    if (sessionId !== null) {
      if (!exited) {
        checks.push({
          name: "the run left no trace in the user's Claude Code config",
          ok: false,
          evidence: "the scratch session was still running, so it could rewrite its entry after a purge; nothing was purged",
        });
      } else {
        await bounded(notes, "purge the run's project", async () => {
          const out = await purgeProject(owned.sessionCwd, cleanEnv());
          notes.push(`purge: ${out.replace(/\s+/g, " ").trim().slice(0, 400)}`);
        });
        let debugLog = "";
        try {
          debugLog = owned.session === null ? "" : readFileSync(owned.session.debugFile, "utf8");
        } catch {
          debugLog = "";
        }
        const removed = removeLeftovers(owned.home, leftoversBySession(owned.home, sessionId, debugLog));
        notes.push(`removed by session id: ${removed.length > 0 ? removed.join(", ") : "nothing"}`);
        const traces = [
          ...findTraces(owned.home, { sessionId, dirs: [owned.runDir, owned.sessionCwd] }),
          // Files named for the run only in its debug log (its shell snapshot) are traces too.
          ...leftoversBySession(owned.home, sessionId, debugLog).map((path) => `left behind: ${path}`),
        ];
        checks.push({
          name: "the run left no trace in the user's Claude Code config",
          ok: traces.length === 0,
          evidence: traces.length === 0 ? `no project entry and no ~/.claude path names session ${sessionId} or ${owned.runDir}` : traces.join("; "),
        });
      }
      const after = snapshotProjects(owned.home);
      const changed = changedProjects(owned.projectsBefore, after).filter((c) => !c.project.startsWith(owned.runDir));
      const { byRun, byOthers } = attributeChanges(changed, after, { sessionId, dirs: [owned.runDir, owned.sessionCwd] });
      const describe = (list: readonly ChangedProject[]): string =>
        list.map((c) => `${c.project} ${c.change}${c.fields.length > 0 ? ` (${c.fields.join(", ")})` : ""}${isLoopRunPath(c.project) ? " (another loop run's own)" : ""}`).join("; ");
      checks.push({
        name: "the run changed no other project's entry in ~/.claude.json",
        ok: byRun.length === 0,
        evidence:
          (byRun.length === 0 ? `${String(owned.projectsBefore.size)} entries compared; none names the run` : `changed by the run: ${describe(byRun)}`) +
          (byOthers.length === 0 ? "" : `; changed meanwhile by other sessions and runs, not naming this run: ${describe(byOthers)}`),
      });
    }
    return { notes, checks };
  })();
  return owned.finished;
}

/** Every run still in flight, so an interrupt or a crash can finish them before exiting. */
const pending = new Set<Owned>();
function exitAfterTeardown(code: number): void {
  void Promise.all([...pending].map(finish)).finally(() => {
    process.exit(code);
  });
}
process.once("SIGINT", () => {
  exitAfterTeardown(130);
});
process.once("SIGTERM", () => {
  exitAfterTeardown(143);
});
process.once("uncaughtException", (err) => {
  process.stderr.write(`e2e:call: uncaught: ${err.stack ?? err.message}\n`);
  exitAfterTeardown(1);
});
process.once("unhandledRejection", (reason) => {
  process.stderr.write(`e2e:call: unhandled rejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}\n`);
  exitAfterTeardown(1);
});

/**
 * Resolves `promise`, or aborts `controller` and rejects with `what` after `ms`. Also rejects as
 * soon as `controller` is aborted from elsewhere (the Tier B call cap), so a scenario stuck in a
 * wait that ignores the signal still stops.
 */
function within<T>(what: string, ms: number, controller: AbortController, promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error(`${what}: timed out after ${String(ms)} ms`);
        controller.abort(err);
        reject(err);
      }, ms);
      onAbort = () => {
        reject(controller.signal.reason instanceof Error ? controller.signal.reason : new Error(`${what}: stopped`));
      };
      controller.signal.addEventListener("abort", onAbort, { once: true });
    }),
  ]).finally(() => {
    clearTimeout(timer);
    if (onAbort !== undefined) controller.signal.removeEventListener("abort", onAbort);
  });
}

/** Waits for the first event in `events` (a live array) matching `match`. */
async function waitForEvent(events: readonly LoggedEvent[], what: string, match: (e: LoggedEvent) => boolean, timeoutMs = 60_000, signal?: AbortSignal): Promise<LoggedEvent> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    signal?.throwIfAborted();
    const found = events.find(match);
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`timed out after ${String(timeoutMs)} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Binds the bridge to the scratch session once Claude Code lists it, retrying until then; returns its pid. */
async function bindWhenListed(bridge: RunningBridge, session: ScratchSession): Promise<number> {
  const deadline = Date.now() + SESSION_READY_MS;
  for (;;) {
    try {
      return await bridge.bind(session.sessionId);
    } catch (err) {
      if (Date.now() > deadline) throw new Error(`could not bind the scratch session: ${errorMessage(err)}`);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

/**
 * Makes the scratch session's working directory: a git repository of the run's own with one empty
 * commit. Its fixed `call-loop` branch gives every checkout the same short, speakable answer and
 * distinguishes it from an answer read from `main`. The directory sits outside every project of
 * the user's, so the session's project entry and transcripts are the run's alone and purge removes
 * them whole.
 */
async function makeSessionCwd(runDir: string): Promise<string> {
  const cwd = join(runDir, "session");
  mkdirSync(cwd);
  await exec("git", ["init", "--quiet", "-b", "call-loop"], { cwd });
  const env = { ...process.env, GIT_AUTHOR_NAME: "call loop", GIT_AUTHOR_EMAIL: "call-loop@invalid", GIT_COMMITTER_NAME: "call loop", GIT_COMMITTER_EMAIL: "call-loop@invalid" };
  await exec("git", scratchCommitArgs(process.env["VOX_E2E_COMMIT_AUTHOR"] ?? "call loop <call-loop@invalid>"), { cwd, env });
  return cwd;
}

/** The prefix of the directory a whole `pnpm e2e:call` run keeps its run directories in. */
const RUNS_DIR_PREFIX = RUN_ROOT_PREFIX;

/** Clean-up after a dead run, through the real machine: hc, ps, signals and `claude purge`. */
function cleanupDeps(home: ClaudeHome, bridgeHomeParent?: string): CleanupDeps {
  return {
    home,
    ...(bridgeHomeParent === undefined ? {} : { bridgeHomeParent }),
    groupMembers: processGroupMembers,
    isRunning,
    signal: (pid, signal) => {
      try {
        process.kill(pid, signal);
      } catch {
        // Already gone.
      }
    },
    waitForExit,
    hcKill: async (name) => {
      await exec("hc", ["kill", name]).catch(() => "");
    },
    hcRm: async (name) => {
      await exec("hc", ["rm", name]).catch(() => "");
    },
    purge: (dir) => purgeProject(dir, cleanEnv()),
  };
}

/**
 * Cleans up after a run whose stale lock this run took over, from the manifests in its runs
 * directory, then removes that directory unless it was kept (`--keep`). Returns what it did, for the person running the loop.
 */
async function cleanUpAfter(stale: RunLockHolder | null): Promise<string[]> {
  if (stale === null) return ["took over an unreadable stale run lock; nothing in it names a run to clean up after"];
  const lines = [`took over a stale run lock from ${describeHolder(stale)}, which is no longer running`];
  if (stale.runsDir === null) return [...lines, "its lock names no runs directory (a harness older than the run manifest), so nothing was cleaned up after it"];
  const manifests = readManifests(stale.runsDir);
  if (manifests.length === 0) lines.push(`no manifest in ${stale.runsDir}: it had started nothing`);
  for (const manifest of manifests) {
    lines.push(`its run of ${manifest.scenario} (${manifest.runDir}):`);
    for (const line of await cleanUpDeadRun(manifest, cleanupDeps(userClaudeHome(), stale.runsDir))) lines.push(`  ${line}`);
  }
  if (isRunRootKept(stale.runsDir)) {
    lines.push(`left its runs directory ${stale.runsDir} in place: it was run with --keep`);
  } else if (basename(stale.runsDir).startsWith(RUNS_DIR_PREFIX)) {
    rmSync(stale.runsDir, { recursive: true, force: true });
    lines.push(`removed its runs directory ${stale.runsDir}`);
  }
  return lines;
}

/** How the command line asked every scenario of the run to be run. */
interface RunOptions {
  /** Keep each run directory (`--keep`); a minted link's Chrome profile is removed regardless. */
  readonly keep: boolean;
  /** The checkout mints unpinned links (`--expect-unpinned`): waive the phone-link pin check. */
  readonly expectUnpinned: boolean;
}

/**
 * Runs one scenario and its teardown. `deadline` names each stage and refuses every stage and
 * every start once the run is abandoned, so a scenario cut off by its deadline starts nothing more.
 */
async function runScenario(scenario: Scenario, tier: Tier, checkout: string, options: RunOptions, runsDir: string, reportDir: string, deadline: RunDeadline): Promise<ScenarioResult> {
  deadline.enter(`${scenario.name}: setup`);
  const runDir = realpathSync(mkdtempSync(join(runsDir, `agentvox-e2e-${scenario.name}-`)));
  const sessionCwd = join(runDir, "session");
  // Written before anything starts, and updated as each thing does, for a run that cleans up after this one.
  const bridgeHome = makeBridgeHome(runsDir);
  const manifest = new ManifestWriter({ runnerPid: process.pid, scenario: scenario.name, runDir, sessionCwd, bridgeHome });
  try {
    await makeSessionCwd(runDir);
  } catch (err) {
    removeBridgeHome(bridgeHome, runsDir);
    throw err;
  }
  const home = userClaudeHome();
  const owned: Owned = {
    runDir,
    sessionCwd,
    bridgeHome,
    home,
    projectsBefore: snapshotProjects(home),
    probe: null,
    probeSocket: null,
    chromePid: null,
    chrome: null,
    terminal: null,
    session: null,
    sessionPid: null,
    bridge: null,
    standIn: null,
    mailbox: null,
    linkMinted: false,
    finished: null,
  };
  pending.add(owned);
  const checks: Check[] = [];
  const notes: string[] = [];
  const started = Date.now();
  const controller = new AbortController();
  const stopAborting = deadline.onAbandon(() => {
    controller.abort(new RunAbandoned(deadline.abandoned ?? "the run was abandoned"));
  });
  let error: string | null = null;
  const callCap = tier === "B" ? new CallCap(TIER_B_CALL_CAP_MS) : null;
  let screen = "";
  // The keys of the phone links minted this run: secret, so the run checks none was recorded.
  const linkKeys: string[] = [];
  try {
    owned.probe = await countingListener();
    const probe = owned.probe;
    owned.probeSocket = await countingSocket(makeProbeSocketDir(bridgeHome));
    const probeSocket = owned.probeSocket;
    let port = await freePort();
    while (port === probe.port) port = await freePort();
    // Any `vox` this run starts uses the test port.
    process.env["VOX_PORT"] = String(port);
    notes.push(`port ${String(port)}, probe port ${String(probe.port)}, probe socket ${probeSocket.path}, run directory ${runDir}`);
    const wav = join(runDir, "request.wav");
    await synthesizeSpeech(scenario.utterance, join(runDir, "request.aiff"), wav, REQUEST_AUDIO[scenario.caller].leadMs);

    owned.standIn = tier === "A" ? new VoiceStandIn() : null;
    if (scenario.caller === "phone-link") {
      const endpoint = localstackEndpoint(process.env);
      if (endpoint === null) throw new Error(`${scenario.name} places its call from a phone link: export ${LOCALSTACK_ENDPOINT_ENV}`);
      owned.mailbox = await deadline.create("the run's LocalStack bucket", () => LocalstackMailbox.create(checkout, endpoint));
      notes.push(`mailbox: LocalStack bucket ${owned.mailbox.bucket} at ${endpoint.host}, the ${owned.mailbox.storeKind === "product" ? "checkout's own store" : "harness's store (the checkout's takes no client)"}`);
      const { swept, failed } = owned.mailbox.sweep;
      notes.push(`mailbox: swept ${swept.length === 0 ? "no stale run bucket" : `stale run buckets ${swept.join(", ")}`}${failed.length === 0 ? "" : `; could not sweep ${failed.join("; ")}`}`);
    }
    const mailbox = owned.mailbox;
    owned.bridge = await deadline.create("the bridge", () =>
      startBridge({
        checkout,
        port,
        eventsDir: join(runDir, "events"),
        home: bridgeHome,
        liveSessionDeps: owned.standIn?.deps ?? null,
        ...(scenario.voiceInstructions === undefined ? {} : { voiceInstructions: scenario.voiceInstructions }),
        ...(scenario.standbyProbe === undefined ? {} : { standbyProbe: scenario.standbyProbe }),
        ...(scenario.standbyEnabled === undefined ? {} : { standbyEnabled: scenario.standbyEnabled }),
        ...(scenario.logTranscript === undefined ? {} : { logTranscript: scenario.logTranscript }),
        ...(scenario.recordVoiceTimeline === true ? { recordVoiceTimeline: true } : {}),
        ...(mailbox === null ? {} : { mailbox: { config: mailbox.config, store: mailbox.store } }),
      }),
    );
    const bridge = owned.bridge;

    owned.session = await deadline.create("the scratch session", () =>
      ScratchSession.start({
        checkout,
        cwd: sessionCwd,
        port,
        guardedPorts: [probe.port],
        guardedSocketDirs: [dirname(probeSocket.path)],
        runDir,
        bridgeHome,
        guardHome: dirname(home.configFile),
        allowedTools: scenario.allowedTools,
        say: scenario.say,
        holdSay: scenario.holdSay === true,
        settledDelivery: scenario.settledDelivery === true,
        onTerminal: (terminal, sessionId) => {
          owned.terminal = terminal.id ?? terminal.name;
          manifest.update({ terminal, session: { id: sessionId, pid: null } });
        },
      }),
    );
    const session = owned.session;
    for (const line of await session.waitUntilReady(SESSION_READY_MS)) notes.push(line);
    for (const line of await session.proveBeforeCall()) notes.push(`isolation: ${line}`);
    owned.sessionPid = await bindWhenListed(bridge, session);
    manifest.update({ session: { id: session.sessionId, pid: owned.sessionPid } });
    const bound = await waitForEvent(bridge.events, "the session bound", (e) => e.kind === "session.bound");
    notes.push(`bound: ${bound.msg}`);
    // A user's session has its plugin polling long before they speak; start the call only once
    // this one's is, so the request takes the plugin's path every run instead of racing it.
    const attached = await waitForEvent(bridge.events, "the session's plugin to poll for requests", (e) => e.kind === "request.plugin-attached", SESSION_READY_MS);
    notes.push(`plugin: ${attached.msg}`);

    owned.chrome = await deadline.create("Chrome", () =>
      HeadlessChrome.launch({
        profileDir: join(runDir, "chrome"),
        wav,
        // A phone-link scenario opens its link in this tab once it has minted one.
        url: scenario.caller === "phone-link" ? "about:blank" : `http://127.0.0.1:${String(port)}/`,
        onSpawn: (pid) => {
          owned.chromePid = pid;
          manifest.update({ chrome: { pid, executable: CHROME_PATH, profileDir: join(runDir, "chrome") } });
        },
      }),
    );
    const chrome = owned.chrome;

    const phone: PhoneContext | null =
      mailbox === null
        ? null
        : {
            mailbox,
            expectUnpinned: options.expectUnpinned,
            mint: async () => {
              // `vox link`'s own mint, called in-process: the link never reaches a terminal.
              const { mintLink } = (await import(pathToFileURL(join(checkout, "packages/server/src/link-command.ts")).href)) as {
                mintLink: (port: number, user: string | null, fetchImpl?: typeof fetch) => Promise<{ code: number; stdout: string; stderr: string }>;
              };
              const outcome = await mintPhoneLink(mintLink, port, bridgeHome);
              if (outcome.code !== 0) throw new Error(`minting the phone link failed: ${outcome.stderr.trim()}`);
              const link = outcome.stdout.split("\n")[0] ?? "";
              const key = phoneLinkKey(link);
              if (key === null) throw new Error("the minted link has no #m= fragment carrying a key");
              linkKeys.push(key);
              owned.linkMinted = true;
              return {
                ...readPhoneLink(link, mailbox.bucket),
                open: () => chrome.navigate(link),
              };
            },
          };

    const ctx: ScenarioContext = {
      tier,
      standIn: owned.standIn,
      bridge,
      chrome,
      session,
      phone,
      requestAudio: REQUEST_AUDIO[scenario.caller],
      checkout,
      sessionCwd,
      probe: { port: probe.port, connections: () => probe.connections() },
      probeSocket: { path: probeSocket.path, connections: () => probeSocket.connections() },
      signal: controller.signal,
      startCall: async (sinceSeq = bridge.events.at(-1)?.seq ?? 0) => {
        if (scenario.caller === "companion-page") {
          // The companion page places a call only when Start call is pressed; a call it placed
          // without one would be a regression, so the press is required.
          await chrome.waitUntil("the Start call button", "!document.getElementById('start').hidden");
          await chrome.page.evaluate("document.getElementById('start').click()");
        } else {
          // A phone page dials as it loads, and shows Start call only when the browser wants a
          // gesture first; either way the call is placed once.
          const deadline = Date.now() + 30_000;
          for (;;) {
            if (bridge.events.some((e) => e.seq > sinceSeq && e.kind === "voice.started")) break;
            if ((await chrome.page.evaluate("!document.getElementById('start').hidden").catch(() => false)) === true) {
              await chrome.page.evaluate("document.getElementById('start').click()");
              break;
            }
            if (Date.now() > deadline) throw new Error("page: timed out waiting for the Start call button or a call the phone page placed itself");
            controller.signal.throwIfAborted();
            await new Promise((r) => setTimeout(r, 200));
          }
        }
        await waitForEvent(bridge.events, "the voice session ready", (e) => e.seq > sinceSeq && e.kind === "voice.ready", 45_000, controller.signal);
      },
      hangUp: async () => {
        const how = await hangUp({
          events: bridge.events,
          capReached: () => callCap?.reached ?? false,
          pressEnd: async () => {
            await chrome.waitUntil("the End button", "!document.getElementById('end').disabled");
            await chrome.page.evaluate("document.getElementById('end').click()");
          },
          waitForEnd: async () => {
            await waitForEvent(bridge.events, "the call to end", isCallEnd, 30_000, controller.signal);
          },
        });
        if (how === "already over") notes.push("hang-up: the call was already over");
      },
      waitForEvent: (what, match, timeoutMs) => waitForEvent(bridge.events, what, match, timeoutMs, controller.signal),
      snapshot: async () => {
        const res = await fetch(`http://127.0.0.1:${String(port)}/api/surface/snapshot?host=cli&role=launcher&surfaceId=call-loop`);
        return res.json();
      },
      check: (name, ok, evidence) => {
        checks.push({ name, ok, evidence });
      },
      noVerdict: (name, why, evidence) => {
        checks.push({ name, ok: false, evidence, noVerdict: why });
      },
      capReached: () => callCap?.reached ?? false,
      endCallAsPageLost: async () => {
        const since = bridge.events.at(-1)?.seq ?? 0;
        await bridge.server.endVoice(null, "page-lost");
        await waitForEvent(bridge.events, "the call to end as its page was lost", (e) => e.seq > since && isCallEnd(e), 30_000, controller.signal);
      },
      note: (line) => {
        notes.push(line);
      },
    };
    const cap = tier === "B" ? Math.min(scenario.timeoutMs, TIER_B_CALL_CAP_MS + 60_000) : scenario.timeoutMs;
    // The cap ends the call through the bridge (as the terminal's hang-up does) and on the page.
    let hardStop: ReturnType<typeof setTimeout> | undefined;
    const capTimer =
      callCap !== null
        ? setTimeout(() => {
            callCap.reach();
            notes.push("Tier B call cap reached: hanging up");
            void bridge.server.endVoice().catch(() => false);
            void chrome.page.evaluate("document.getElementById('end').click()").catch(() => undefined);
            hardStop = setTimeout(() => {
              if (!callHasEnded(currentCall(bridge.events))) controller.abort(new Error(`Tier B call cap: the call was still up ${String(TIER_B_HANG_UP_GRACE_MS / 1000)} s after hanging up; stopping the scenario so teardown ends it`));
            }, TIER_B_HANG_UP_GRACE_MS);
          }, callCap.limitMs)
        : undefined;
    try {
      deadline.enter(`${scenario.name}: scenario`);
      await within(scenario.name, cap, controller, scenario.run(ctx));
    } finally {
      clearTimeout(capTimer);
      clearTimeout(hardStop);
    }
  } catch (err) {
    error = errorMessage(err);
  }
  const scenarioEnded = Date.now();
  controller.abort(new Error("the scenario is over"));
  stopAborting();
  // Every path reaches here (the catch above takes any failure), so teardown always runs.
  deadline.enter(`${scenario.name}: reading the session's screen after the scenario`);
  screen = owned.session === null ? "" : await owned.session.read().catch(() => "");
  // The page's captions are what the voice model heard and said, as the user would read them.
  deadline.enter(`${scenario.name}: reading the page's captions after the scenario`);
  const captions = owned.chrome === null ? "" : await owned.chrome.page.evaluate("document.getElementById('transcript')?.innerText ?? ''").catch(() => "");
  if (typeof captions === "string" && captions.trim() !== "") notes.push(`page captions: ${captions.replace(/\s+/g, " ").slice(0, 600)}`);

  // Checks every run makes, whatever the scenario asserted.
  if (error !== null && owned.session !== null) {
    // A run that stalls on a permission prompt says so, quoting the call, rather than only timing out.
    const stall = permissionStall(owned.bridge?.events ?? [], owned.session.guardRecords());
    if (stall !== null) {
      checks.push({
        name: "the session did not stop at a permission prompt nobody answers",
        ok: false,
        evidence: `it asked permission for ${stall.tool}${stall.input === null ? "" : `: ${stall.input}`}`,
      });
    }
  }
  deadline.enter(`${scenario.name}: proving the session after the run`);
  if (owned.session !== null) {
    const name = "every tool call passed the port guard, and the session's Bash runs the checkout's vox on the run's port";
    try {
      checks.push({ name, ok: true, evidence: (await owned.session.proveAfterRun()).join("; ") });
    } catch (err) {
      checks.push({ name, ok: false, evidence: errorMessage(err) });
    }
  }
  if (owned.standIn !== null) {
    const found = replyTokensIn(owned.standIn.record.received);
    checks.push({
      name: "no reply token reached the voice model",
      ok: found.length === 0,
      evidence: found.length === 0 ? `${String(owned.standIn.record.received.length)} messages to the stand-in hold no vrt_ token` : found.join("; "),
    });
  }

  const events = owned.bridge?.events ?? [];
  // A call that fell away is a failure, whenever it happened; teardown's own hang-up comes after this.
  const dropped = dropCheck(events);
  if (dropped !== null) checks.push(dropped);
  // Read only this run's transcript before teardown purges its project.
  const transcriptPath = owned.session === null ? null : join(home.dir, "projects", projectSlug(sessionCwd), `${owned.session.sessionId}.jsonl`);
  const transcript = transcriptPath !== null && existsSync(transcriptPath) ? readFileSync(transcriptPath, "utf8") : "";
  deadline.enter(`${scenario.name}: teardown`);
  const finished = await finish(owned);
  pending.delete(owned);
  notes.push(...finished.notes);
  notes.push(...(owned.bridge?.standby?.reportNotes() ?? []));
  checks.push(...finished.checks);
  if (linkKeys.length > 0) {
    // Everything the report keeps, and what the run directory keeps once teardown has removed the
    // Chrome profile (whose history holds the whole link): none may hold a link's key.
    const recorded = [JSON.stringify(events), screen, ...notes, ...checks.map((c) => c.evidence), JSON.stringify(owned.standIn?.record.received ?? [])];
    const leaked = linkKeys.filter((key) => recorded.some((text) => text.includes(key)));
    checks.push({
      name: "no phone link's key appears in the run's events, notes, screen or messages to the voice model",
      ok: leaked.length === 0,
      evidence: leaked.length === 0 ? `${String(linkKeys.length)} minted key(s) searched for in ${String(events.length)} events and the run's other records` : `${String(leaked.length)} key(s) found (not quoted here)`,
    });
  }
  const classification = classifySessionFailure(error, checks, transcript, started, scenarioEnded);
  if (classification.evidence !== undefined) notes.push(classification.evidence);
  const result: ScenarioResult = {
    name: scenario.name,
    summary: scenario.summary,
    tier,
    outcome: classification.outcome,
    ok: classification.outcome === "PASS",
    durationMs: Date.now() - started,
    checks,
    error,
    capEnd: callCap?.reportLine(events) ?? null,
    notes,
    events: [...events],
    screenTail: screen.split("\n").slice(-40).join("\n"),
    audio: owned.standIn?.record.audio ?? null,
  };
  const evidenceDir = settleScenarioFiles({ runDir, reportDir, outcome: result.outcome, keep: options.keep, events: result.events, transcript, screen });
  if (evidenceDir !== null) notes.push(`local evidence directory (private; never upload): ${evidenceDir}`);
  return result;
}

/**
 * Loads the scenarios in `scenarios/`: all of them, or those named. A name selects a file (every
 * variant it exports) or one variant by its own name. Order follows the names given.
 */
async function loadScenarios(names: readonly string[]): Promise<Scenario[]> {
  const dir = join(HERE, "scenarios");
  const byFile = new Map<string, Scenario[]>();
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts")).sort()) {
    const mod = (await import(pathToFileURL(join(dir, file)).href)) as { default: Scenario | readonly Scenario[] };
    const exported = mod.default;
    byFile.set(file.slice(0, -3), isScenarioList(exported) ? [...exported] : [exported]);
  }
  const all = [...byFile.values()].flat();
  if (names.length === 0) return all;
  return names.flatMap((name) => {
    const found = byFile.get(name) ?? all.filter((s) => s.name === name);
    if (found.length === 0) throw new Error(`no such scenario: ${name} (have ${[...byFile.keys(), ...all.map((s) => s.name)].join(", ")})`);
    return found;
  });
}

function isScenarioList(value: Scenario | readonly Scenario[]): value is readonly Scenario[] {
  return Array.isArray(value);
}

async function main(): Promise<void> {
  // pnpm passes a `--` through to the script; it separates nothing here.
  const args = process.argv.slice(2).filter((arg) => arg !== "--");
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      tier: { type: "string", default: "A" },
      checkout: { type: "string" },
      keep: { type: "boolean", default: false },
      "expect-unpinned": { type: "boolean", default: false },
      "budget-minutes": { type: "string" },
      list: { type: "boolean", default: false },
    },
  });
  const tier = values.tier === "B" ? "B" : values.tier === "A" ? "A" : null;
  if (tier === null) throw new Error(`--tier must be A or B, not ${values.tier}`);
  if (values.list) {
    for (const scenario of await loadScenarios(positionals)) {
      if (scenario.tiers.includes(tier)) process.stdout.write(`${scenario.name}\n`);
    }
    return;
  }
  if (process.env["VOX_PORT"] === String(LIVE_BRIDGE_PORT)) throw new Error(`VOX_PORT is ${String(LIVE_BRIDGE_PORT)}, the live bridge's port; unset it or pick another`);
  if (tier === "B" && positionals.length === 0) throw new Error("Tier B costs money per call-minute: name the scenarios to run");
  const budgetMinutes = values["budget-minutes"] === undefined ? TIER_B_DEFAULT_BUDGET_MINUTES : Number(values["budget-minutes"]);
  if (!Number.isFinite(budgetMinutes) || budgetMinutes <= 0) throw new Error(`--budget-minutes must be a positive number, not ${String(values["budget-minutes"])}`);
  const checkout = values.checkout === undefined ? THIS_CHECKOUT : resolve(invocationDir(process.env, process.cwd()), values.checkout);
  for (const built of ["packages/server/public/main.js", "packages/contracts/dist/index.js", "packages/server/dist/cli.js"]) {
    if (!existsSync(join(checkout, built))) throw new Error(`${checkout} is not built (no ${built}); run pnpm build there first`);
  }
  const inTier = (await loadScenarios(positionals)).filter((s) => s.tiers.includes(tier));
  // A phone link needs a mailbox, and the loop's mailbox is LocalStack's or none.
  const haveLocalstack = localstackEndpoint(process.env) !== null;
  for (const s of inTier.filter((s) => s.caller === "phone-link" && !haveLocalstack)) {
    process.stdout.write(`SKIP ${s.name}: it calls from a phone link, which needs ${LOCALSTACK_ENDPOINT_ENV} set to a LocalStack endpoint\n`);
  }
  const scenarios = inTier.filter((s) => s.caller !== "phone-link" || haveLocalstack);
  if (scenarios.length === 0) throw new Error(`no scenario runs in Tier ${tier}${inTier.length > 0 ? ` without ${LOCALSTACK_ENDPOINT_ENV}` : ""}`);

  // Only for reproducing what overlapping runs do to each other; never for an ordinary run.
  const unlocked = process.env["VOX_E2E_SKIP_RUN_LOCK"] === "1";
  if (unlocked) process.stdout.write("VOX_E2E_SKIP_RUN_LOCK=1: not taking the run lock (its caller holds it, or this reproduces overlapping runs, which may fail other runs)\n");
  // Every run directory of this run goes in here, which the lock names, so that a run taking over
  // this one's lock after it was killed finds the manifests of what it started.
  const { root: runsDir, tmp: runTmp } = makeRunRoot();
  // Everything the run creates, scenarios' and Chrome's own temp directories included, lands in this one root.
  process.env["TMPDIR"] = runTmp;
  if (values.keep) markRunRootKept(runsDir);
  // Registered before the lock wait, so an interrupt or a timeout while queued behind another run
  // removes the root too. The lock is released only if this run took it.
  let acquired: AcquiredRunLock | null = null;
  process.once("exit", () => {
    acquired?.lock.release();
    if (!values.keep) rmSync(runsDir, { recursive: true, force: true });
  });
  if (!unlocked) {
    acquired = await acquireRunLockTakingOver({
      checkout,
      scenarios: scenarios.map((s) => s.name),
      runsDir,
      waitMs: RUN_LOCK_WAIT_MS,
      onWait: (holder) => {
        process.stdout.write(`waiting for ${describeHolder(holder)} to finish; one call loop run at a time\n`);
      },
    });
  }
  const held = acquired;
  // Bounds every stretch of the run from here on; past one, the run is torn down and unlocked, and
  // `main()`'s caller exits at once.
  const deadline = new RunDeadline({
    teardown: () => Promise.all([...pending].map(finish)),
    killCommands: (final) => killRunningCommands({ refuseNew: final }),
    release: () => held?.lock.release(),
    settleMs: DEADLINE_SETTLE_MS,
    teardownMs: DEADLINE_TEARDOWN_MS,
  });
  const perScenarioMs = scenarioDeadlineMs(process.env, SCENARIO_DEADLINE_MS);
  if (perScenarioMs !== SCENARIO_DEADLINE_MS) process.stdout.write(`${SCENARIO_DEADLINE_ENV}=${String(perScenarioMs)}: each scenario's deadline is shortened, to force an expiry\n`);
  for (const stale of held?.tookOverFrom ?? []) {
    deadline.enter("cleaning up after a dead run");
    for (const line of await deadline.within(STALE_CLEANUP_DEADLINE_MS, "the clean-up after a dead run", () => cleanUpAfter(stale))) process.stdout.write(`${line}\n`);
  }

  // Roots left by runs killed outright, which no live run owns and which are older than any run can last.
  const swept = sweepStaleRunRoots({ now: Date.now(), minAgeMs: SCENARIO_DEADLINE_MS, isRunning, keep: [runsDir] });
  if (swept.length > 0) process.stdout.write(`removed ${String(swept.length)} stale run root${swept.length === 1 ? "" : "s"}: ${swept.join(", ")}\n`);

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outDir = join(THIS_CHECKOUT, "scratch", "call-loop-reports", `${stamp}-tier-${tier}`);
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const results: ScenarioResult[] = [];
  const budgetSkips: string[] = [];
  let usedMinutes = 0;
  const capMinutes = TIER_B_CALL_CAP_MS / 60_000;
  for (const scenario of scenarios) {
    if (tier === "B" && !callFitsBudget(usedMinutes, capMinutes, budgetMinutes)) {
      budgetSkips.push(scenario.name);
      process.stdout.write(`${budgetSkipLine(scenario.name, usedMinutes, capMinutes, budgetMinutes)}\n`);
      continue;
    }
    process.stdout.write(`… ${scenario.name} (Tier ${tier})\n`);
    // A deadline that passes throws out of this loop, so no later scenario starts.
    const result = await deadline.within(perScenarioMs, `scenario ${scenario.name}`, () =>
      runScenario(scenario, tier, checkout, { keep: values.keep, expectUnpinned: values["expect-unpinned"] }, runsDir, outDir, deadline),
    );
    usedMinutes += callMs(result.events) / 60_000;
    process.stdout.write(`${scenarioLine(scenario.name, result.outcome, result.durationMs)}\n`);
    results.push(result);
  }
  const rate = Number(process.env["VOX_E2E_USD_PER_MINUTE"] ?? "");
  const { markdown, json } = renderReport({
    tier,
    checkout,
    results,
    ...(budgetSkips.length > 0 ? { budgetSkips } : {}),
    ...(tier === "B" ? { budgetMinutes } : {}),
    ...(Number.isFinite(rate) && rate > 0 ? { ratePerMinute: rate } : {}),
  });
  writeFileSync(join(outDir, "report.md"), markdown);
  writeFileSync(join(outDir, "report.json"), json);
  process.stdout.write(`\n${markdown}\nreport: ${join(outDir, "report.md")}\n`);
  process.exitCode = runExitCode(
    results.map((r) => r.outcome),
    budgetSkips.length,
  );
}

main().then(
  () => {
    exitAfterReport(typeof process.exitCode === "number" ? process.exitCode : 0);
  },
  (err: unknown) => {
    process.stderr.write(`e2e:call: ${errorMessage(err)}\n`);
    process.exitCode = 2;
    // A run past its deadline has had its bounded teardown, its commands killed (none can start
    // again) and its lock released; nothing is left for the grace to wait for, so it exits now.
    if (err instanceof RunDeadlineExceeded) process.exit(2);
    exitAfterReport(2);
  },
);
