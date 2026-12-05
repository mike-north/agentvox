/**
 * A run's manifest, and the clean-up after a run that died without its teardown.
 *
 * A run killed outright (SIGKILL, a crash of the machine's Node) never reaches its teardown, so it
 * leaves what it started running and its traces in the user's Claude Code config: the scratch
 * session in its hc terminal, headless Chrome, its project entry and the files named by its session
 * id. So each run writes a manifest into its run directory as each of those starts, naming it the
 * way teardown would: the terminal by the name the run gave it, Chrome by the pid it spawned and
 * the profile directory it gave it, and the session by its id (and pid, once bound).
 *
 * The run that takes over the dead run's lock reads those manifests and cleans up by what they
 * name, and nothing else:
 *  - ends and removes the terminal by its name (`hc kill`, `hc rm`), then waits for the session's
 *    process to exit;
 *  - signals Chrome only after checking that the pid is still a Chrome with that run's profile
 *    directory, since a pid can be reused: a group whose leader has gone is signalled only member by
 *    member, and only the members with that profile directory;
 *  - purges the session's folder with `claude purge` and removes what is named by its session id,
 *    as teardown does (see `claude-traces.ts`), but only once its process has exited;
 *  - removes the bridge's throwaway home, only if it is one (`isBridgeHome`): the bridge died with
 *    the runner, so nothing listens on its socket;
 * and says what it did, so the person running the loop knows.
 *
 * It never signals by name or port, and never touches a process it cannot tie to the manifest.
 */
import { errorMessage } from "../../src/util/error-message.js";
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { removeBridgeHome } from "./bridge-home.js";
import { findTraces, leftoversBySession, removeLeftovers, sessionPid, type ClaudeHome } from "./claude-traces.js";

/** What one scenario's run started, as its manifest records it. */
export interface RunManifest {
  /** The runner's pid: the run lock's holder. */
  readonly runnerPid: number;
  readonly scenario: string;
  readonly runDir: string;
  /** The scratch session's working directory, which `claude purge` takes. */
  readonly sessionCwd: string;
  /** The bridge's throwaway home (`bridge-home.ts`), outside the run directory. */
  readonly bridgeHome: string;
  /** The scratch session's hc terminal: the name this run gave it, and the id hc returned. */
  readonly terminal: { readonly name: string; readonly id: string | null } | null;
  /** The scratch session's id, and its pid once the bridge bound it. */
  readonly session: { readonly id: string; readonly pid: number | null } | null;
  /** The Chrome this run spawned: its pid (its process group's leader), executable and profile directory. */
  readonly chrome: { readonly pid: number; readonly executable: string; readonly profileDir: string } | null;
}

/** The manifest's file name inside a run directory. */
export const MANIFEST_FILE = "manifest.json";

/** Writes a run's manifest and updates it as each thing starts; each write replaces the file whole. */
export class ManifestWriter {
  #manifest: RunManifest;

  constructor(initial: Omit<RunManifest, "terminal" | "session" | "chrome">) {
    this.#manifest = { ...initial, terminal: null, session: null, chrome: null };
    this.#write();
  }

  get manifest(): RunManifest {
    return this.#manifest;
  }

  /** Records `patch` at once, so a run killed the next moment still names it. */
  update(patch: Partial<Pick<RunManifest, "terminal" | "session" | "chrome">>): void {
    this.#manifest = { ...this.#manifest, ...patch };
    this.#write();
  }

  #write(): void {
    const path = join(this.#manifest.runDir, MANIFEST_FILE);
    const draft = `${path}.new`;
    writeFileSync(draft, `${JSON.stringify(this.#manifest, null, 2)}\n`);
    renameSync(draft, path);
  }
}

/** The manifests under `runsDir`, one per run directory that has one; unreadable ones are skipped. */
export function readManifests(runsDir: string): RunManifest[] {
  let names: string[];
  try {
    names = readdirSync(runsDir);
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const path = join(runsDir, name, MANIFEST_FILE);
    if (!existsSync(path)) return [];
    try {
      return [JSON.parse(readFileSync(path, "utf8")) as RunManifest];
    } catch {
      return [];
    }
  });
}

/** A process in a process group: its pid and full command line. */
export interface ProcessRow {
  readonly pid: number;
  readonly command: string;
}

/** What clean-up may do to the machine, injected so tests can stand in for hc, ps and purge. */
export interface CleanupDeps {
  readonly home: ClaudeHome;
  /** The processes in process group `pgid`, with their full command lines (`processGroupMembers`). */
  groupMembers(pgid: number): Promise<readonly ProcessRow[]>;
  isRunning(pid: number): boolean;
  /** Signals one process (`pid` > 0) or a process group (`pid` < 0). */
  signal(pid: number, signal: NodeJS.Signals): void;
  waitForExit(pid: number, timeoutMs: number): Promise<boolean>;
  hcKill(name: string): Promise<void>;
  hcRm(name: string): Promise<void>;
  /** `claude purge --yes <dir>`; returns its output. */
  purge(dir: string): Promise<string>;
  /** Where bridge homes are made; `/tmp` unless a test says otherwise. */
  readonly bridgeHomeParent?: string;
}

/** How long a dead run's session may take to exit once its terminal is ended, and Chrome after SIGTERM. */
const EXIT_WAIT_MS = 15_000;

/** Whether `row` is the Chrome a manifest names: same executable (for the leader) and that profile directory. */
function isTheRunsChrome(row: ProcessRow, chrome: NonNullable<RunManifest["chrome"]>, leader: boolean): boolean {
  const profile = `--user-data-dir=${chrome.profileDir}`;
  const hasProfile = ` ${row.command} `.includes(` ${profile} `);
  return hasProfile && (!leader || row.command.startsWith(chrome.executable));
}

/** Stops the dead run's Chrome, only as far as its processes can be tied to the manifest. */
async function stopChrome(chrome: NonNullable<RunManifest["chrome"]>, deps: CleanupDeps): Promise<string> {
  const rows = await deps.groupMembers(chrome.pid);
  const leader = rows.find((r) => r.pid === chrome.pid);
  const members = rows.filter((r) => r.pid !== chrome.pid);
  // A live pid outside its own group, or leading it with another command line, was reused.
  if ((leader === undefined && deps.isRunning(chrome.pid)) || (leader !== undefined && !isTheRunsChrome(leader, chrome, true))) {
    return `left pid ${String(chrome.pid)} alone: it is no longer that run's Chrome (another program reused the pid)`;
  }
  if (leader !== undefined) {
    deps.signal(-chrome.pid, "SIGTERM");
    if (!(await deps.waitForExit(chrome.pid, EXIT_WAIT_MS / 3))) deps.signal(-chrome.pid, "SIGKILL");
    // Helpers the leader left behind in its group go with it.
    deps.signal(-chrome.pid, "SIGKILL");
    return `stopped its Chrome (process group ${String(chrome.pid)}, profile ${chrome.profileDir})`;
  }
  const ours = members.filter((r) => isTheRunsChrome(r, chrome, false));
  if (ours.length === 0) return `its Chrome (pid ${String(chrome.pid)}) had already exited`;
  for (const r of ours) deps.signal(r.pid, "SIGKILL");
  return `its Chrome's leader had exited; killed ${String(ours.length)} of its helpers by pid (${ours.map((r) => String(r.pid)).join(", ")}), each with its profile ${chrome.profileDir}`;
}

/**
 * Cleans up after the dead run whose manifest is `manifest`, in teardown's order, and returns what
 * it did, one line per step. Never throws: a step that fails is reported and the rest still run.
 */
export async function cleanUpDeadRun(manifest: RunManifest, deps: CleanupDeps): Promise<string[]> {
  const did: string[] = [];
  const attempt = async (what: string, step: () => Promise<string | null>): Promise<void> => {
    try {
      const line = await step();
      if (line !== null) did.push(line);
    } catch (err) {
      did.push(`${what}: failed: ${errorMessage(err)}`);
    }
  };
  const terminal = manifest.terminal;
  if (terminal !== null) {
    await attempt("end its terminal", async () => {
      await deps.hcKill(terminal.name);
      await deps.hcRm(terminal.name);
      return `ended and removed its terminal ${terminal.name}`;
    });
  }
  const session = manifest.session;
  const pid = session === null ? null : (session.pid ?? sessionPid(deps.home, session.id));
  let exited = true;
  if (pid !== null && deps.isRunning(pid)) {
    exited = await deps.waitForExit(pid, EXIT_WAIT_MS);
    did.push(exited ? `its scratch session (pid ${String(pid)}) exited` : `its scratch session (pid ${String(pid)}) is still running`);
  }
  const chrome = manifest.chrome;
  if (chrome !== null) await attempt("stop its Chrome", () => stopChrome(chrome, deps));
  // A manifest from before the bridge had a home of its own names none.
  const bridgeHome = (manifest as Partial<RunManifest>).bridgeHome;
  if (typeof bridgeHome === "string") {
    await attempt("remove its bridge home", () =>
      Promise.resolve(removeBridgeHome(bridgeHome, deps.bridgeHomeParent) ? `removed its bridge home ${bridgeHome}` : null),
    );
  }
  if (session !== null) {
    if (!exited) {
      did.push(`did not purge ${manifest.sessionCwd}: its session still runs and would write its entry again; purge it once that session has ended`);
    } else {
      await attempt("purge its folder", async () => {
        await deps.purge(manifest.sessionCwd);
        return `purged ${manifest.sessionCwd} with claude purge`;
      });
      await attempt("remove what its session id names", () => {
        let debugLog = "";
        try {
          debugLog = readFileSync(join(manifest.runDir, "claude-debug.log"), "utf8");
        } catch {
          debugLog = "";
        }
        const removed = removeLeftovers(deps.home, leftoversBySession(deps.home, session.id, debugLog));
        return Promise.resolve(`removed by its session id: ${removed.length > 0 ? removed.join(", ") : "nothing"}`);
      });
      await attempt("look for traces left", () => {
        const traces = findTraces(deps.home, { sessionId: session.id, dirs: [manifest.runDir, manifest.sessionCwd] });
        return Promise.resolve(traces.length === 0 ? "no trace of it remains in the user's Claude Code config" : `still left: ${traces.join("; ")}`);
      });
    }
  }
  return did;
}
