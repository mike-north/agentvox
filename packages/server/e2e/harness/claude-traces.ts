/**
 * What a run leaves in the user's own Claude Code state (`~/.claude.json` and `~/.claude/`), and
 * how the run removes it.
 *
 * The scratch session is a normal Claude Code session in the user's config: it is signed in with
 * the user's own login, which lives with that config and is never copied or moved. So it writes
 * there as any session does: a project entry for its working directory, a transcript, its live
 * registration, its Bash environment, a shell snapshot, file history, and the counters every
 * start bumps. The run confines that to what it can name and then removes it:
 *  - The session runs in the run's own directory, outside every project of the user's, so its
 *    project entry and transcript folder are the run's alone.
 *  - At teardown, once the session has exited, `claude purge <its directory>` removes the project
 *    entry, transcripts, file history and prompt-history lines through Claude Code's own write
 *    path, which locks against the other sessions writing the same files. The loop never edits
 *    `~/.claude.json` itself: another session can rewrite it between a read and a rename.
 *  - Whatever purge leaves that is named by the run's session id (its Bash environment folder,
 *    its registration, the shell snapshot its debug log names) is deleted by that name alone.
 * Then the run asserts what it can: no project entry and no path under `~/.claude` names the run's
 * directory or session id, and every other project's entry is as it was before the run.
 *
 * What stays, and why: the start-up counters and other top-level fields of `~/.claude.json`
 * (every session start changes them, and they are shared with the user's own sessions), and the
 * rotating `~/.claude/backups/` copies of `~/.claude.json` made while the run's entry existed,
 * which Claude Code keeps only a few minutes. The loop deletes neither: both are the user's files.
 *
 * Nothing here prints a value from `~/.claude.json`: results name keys and fields only.
 */
import { existsSync, readdirSync, readFileSync, rmSync, type Dirent } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative, sep } from "node:path";
import { exec, isRunning } from "./system.js";

/** Where a user's Claude Code state lives: the global config file and the config folder. */
export interface ClaudeHome {
  readonly configFile: string;
  readonly dir: string;
}

/** The user's real Claude Code state. Tests pass a scratch {@link ClaudeHome} instead. */
export function userClaudeHome(): ClaudeHome {
  return { configFile: join(homedir(), ".claude.json"), dir: join(homedir(), ".claude") };
}

/** Each project entry of a `~/.claude.json` text, as canonical JSON keyed by project path. */
export function projectEntries(configText: string): Map<string, string> {
  const parsed: unknown = JSON.parse(configText);
  const projects = typeof parsed === "object" && parsed !== null ? (parsed as { projects?: unknown }).projects : undefined;
  const entries = new Map<string, string>();
  if (typeof projects !== "object" || projects === null) return entries;
  for (const [key, value] of Object.entries(projects as Record<string, unknown>)) entries.set(key, canonicalJson(value));
  return entries;
}

function canonicalJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (typeof v !== "object" || v === null) return v;
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, sort((v as Record<string, unknown>)[k])]),
    );
  };
  return JSON.stringify(sort(value));
}

/** The project entries of `home` right now. */
export function snapshotProjects(home: ClaudeHome): Map<string, string> {
  return projectEntries(readFileSync(home.configFile, "utf8"));
}

/** One project entry that differs between two snapshots: its key and the fields that changed. */
export interface ChangedProject {
  readonly project: string;
  readonly change: "added" | "removed" | "changed";
  readonly fields: readonly string[];
}

/** The entries that differ between `before` and `after`, naming fields only, never values. */
export function changedProjects(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): ChangedProject[] {
  const changes: ChangedProject[] = [];
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const was = before.get(key);
    const now = after.get(key);
    if (was === now) continue;
    if (was === undefined) changes.push({ project: key, change: "added", fields: [] });
    else if (now === undefined) changes.push({ project: key, change: "removed", fields: [] });
    else {
      const a = JSON.parse(was) as Record<string, unknown>;
      const b = JSON.parse(now) as Record<string, unknown>;
      const fields = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((f) => JSON.stringify(a[f]) !== JSON.stringify(b[f])).sort();
      changes.push({ project: key, change: "changed", fields });
    }
  }
  return changes;
}

/**
 * Splits changed entries into those the run made and those other sessions made. Claude Code writes
 * a session's `last*` fields together with that session's own `lastSessionId` when it ends, so a
 * changed or added entry that names neither the run's session id nor its directory was written by
 * another session (one of the user's, ending while the run went on). A removed entry was removed
 * by someone else too: the run's only removal is its purge, which names its own folder alone, and
 * the caller leaves the run's own folder out of the comparison.
 *
 * An entry for a path inside another loop run's directory is that run's own, whatever happened to
 * it: a run that overlaps this one (one from a harness without the run lock) adds its entry and
 * purges it while this run goes on. Those always count as others'.
 */
export function attributeChanges(
  changes: readonly ChangedProject[],
  after: ReadonlyMap<string, string>,
  run: RunIdentity,
): { readonly byRun: ChangedProject[]; readonly byOthers: ChangedProject[] } {
  const byRun: ChangedProject[] = [];
  const byOthers: ChangedProject[] = [];
  for (const change of changes) {
    const now = after.get(change.project) ?? "";
    const namesRun = now.includes(run.sessionId) || run.dirs.some((dir) => now.includes(JSON.stringify(dir).slice(1, -1)));
    const anotherRuns = isLoopRunPath(change.project) && !run.dirs.some((dir) => change.project === dir || change.project.startsWith(`${dir}/`));
    const byThisRun = !anotherRuns && change.change !== "removed" && namesRun;
    (byThisRun ? byRun : byOthers).push(change);
  }
  return { byRun, byOthers };
}

/**
 * Whether `path` is a loop run's directory or inside one: `<temp>/agentvox-e2e-<scenario>-<random>`,
 * where the run's scratch session works in `session/`.
 */
export function isLoopRunPath(path: string): boolean {
  return /\/agentvox-e2e-[^/]+(?:\/|$)/.test(path);
}

/** Claude Code's folder name for a project path under `~/.claude/projects/`. */
export function projectSlug(path: string): string {
  return path.replace(/[^a-zA-Z0-9]/g, "-");
}

/** What identifies one run's traces: its session id and the directories it ran in. */
export interface RunIdentity {
  readonly sessionId: string;
  /** The session's working directory, as given and as resolved (macOS's /var is /private/var). */
  readonly dirs: readonly string[];
}

/**
 * Every trace of the run still in `home`: a project entry for one of its directories, a mention
 * of its session id or directory in `~/.claude.json`, or a path under `~/.claude` whose name holds
 * its session id or its directory's project slug. Empty means no trace.
 */
export function findTraces(home: ClaudeHome, run: RunIdentity): string[] {
  const traces: string[] = [];
  const config = readFileSync(home.configFile, "utf8");
  const entries = projectEntries(config);
  for (const dir of run.dirs) {
    for (const key of entries.keys()) if (key === dir || key.startsWith(`${dir}/`)) traces.push(`~/.claude.json: a project entry for ${key}`);
    if (config.includes(JSON.stringify(dir).slice(1, -1))) traces.push(`~/.claude.json: names ${dir}`);
  }
  if (config.includes(run.sessionId)) traces.push(`~/.claude.json: names session ${run.sessionId}`);
  const slugs = run.dirs.map(projectSlug);
  for (const path of walk(home.dir)) {
    const rel = relative(home.dir, path);
    if (rel.includes(run.sessionId) || slugs.some((slug) => rel.split(sep).some((part) => part.startsWith(slug)))) traces.push(`~/.claude/${rel}`);
  }
  return traces;
}

/** Every path under `dir`, depth first, without following symbolic links. */
function* walk(dir: string): Generator<string> {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    yield path;
    if (entry.isDirectory()) yield* walk(path);
  }
}

/**
 * The paths purge does not remove that belong to the run, found by its session id alone: its Bash
 * environment folder, its registration (`sessions/<pid>.*` whose record names the session), any
 * other path whose name holds the session id, and the shell snapshots its debug log says it made.
 */
export function leftoversBySession(home: ClaudeHome, sessionId: string, debugLog: string): string[] {
  const found = new Set<string>();
  for (const path of walk(home.dir)) if (basename(path).includes(sessionId)) found.add(path);
  const sessions = join(home.dir, "sessions");
  let registry: string[] = [];
  try {
    registry = readdirSync(sessions);
  } catch {
    registry = [];
  }
  for (const name of registry.filter((n) => n.endsWith(".json"))) {
    let record: unknown;
    try {
      record = JSON.parse(readFileSync(join(sessions, name), "utf8"));
    } catch {
      continue;
    }
    if (typeof record !== "object" || record === null || (record as { sessionId?: unknown }).sessionId !== sessionId) continue;
    const pid = name.slice(0, -".json".length);
    for (const other of registry) if (other === name || other.startsWith(`${pid}.`)) found.add(join(sessions, other));
  }
  const snapshots = join(home.dir, "shell-snapshots");
  for (const match of debugLog.matchAll(/Creating snapshot at: (\S+)/g)) {
    const path = match[1] ?? "";
    if (path.startsWith(`${snapshots}${sep}`) && existsSync(path)) found.add(path);
  }
  // Report a folder once, not each file inside it.
  const all = [...found].sort();
  return all.filter((path) => !all.some((other) => other !== path && path.startsWith(`${other}${sep}`)));
}

/** The pid Claude Code registered for `sessionId` under `sessions/`, while it is registered. */
export function sessionPid(home: ClaudeHome, sessionId: string): number | null {
  const sessions = join(home.dir, "sessions");
  let names: string[] = [];
  try {
    names = readdirSync(sessions).filter((n) => /^\d+\.json$/.test(n));
  } catch {
    return null;
  }
  for (const name of names) {
    try {
      const record = JSON.parse(readFileSync(join(sessions, name), "utf8")) as { sessionId?: unknown };
      if (record.sessionId === sessionId) return Number(name.slice(0, -".json".length));
    } catch {
      // A record being written or removed; skip it.
    }
  }
  return null;
}

/** Waits until process `pid` has exited; false if it is still running after `timeoutMs`. */
export async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (isRunning(pid)) {
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 200));
  }
  return true;
}

/** Runs `claude purge` for `dir`, through Claude Code's own locked write path. */
export async function purgeProject(dir: string, env: NodeJS.ProcessEnv): Promise<string> {
  return exec("claude", ["purge", "--yes", dir], { env, cwd: homedir() });
}

/** Removes one run's leftovers; refuses any path outside `home.dir`. Returns what it removed. */
export function removeLeftovers(home: ClaudeHome, paths: readonly string[]): string[] {
  for (const path of paths) {
    if (!path.startsWith(`${home.dir}${sep}`)) throw new Error(`refusing to remove ${path}: not under ${home.dir}`);
  }
  for (const path of paths) rmSync(path, { recursive: true, force: true });
  return paths.map((p) => `~/.claude/${relative(home.dir, p)}`);
}
