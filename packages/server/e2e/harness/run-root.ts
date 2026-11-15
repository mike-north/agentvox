/**
 * The one directory a `pnpm e2e:call` run keeps everything it creates in, and the sweep of roots
 * that runs killed outright left behind.
 *
 * A run's root holds its run directories (logs, plugin copy, fake-mic audio, Chrome profile,
 * scratch session), the bridges' throwaway homes, and a `tmp/` directory that the runner points
 * `TMPDIR` at, so a scenario's `os.tmpdir()` directories and the ones Chrome and the session make
 * land inside too. Removing the root removes all of it, on a pass, a failure, a deadline or an
 * interrupt. Before removal, the runner copies non-passing scenarios' evidence to the local
 * report directory. A run that dies before it can remove it (SIGKILL) leaves only that one root.
 *
 * The root lives under `/tmp`, not `$TMPDIR`: a Unix socket's path must fit in 104 bytes on macOS,
 * and the bridge's socket sits several levels below the root (see `bridge-home.ts`).
 *
 * Responsible for: making a root, naming its owner, deciding which roots are stale and removing
 * them. Not responsible for: what goes in a root, or when a run removes its own (the runner does).
 *
 * @see https://github.com/apple-oss-distributions/xnu/blob/main/bsd/sys/un.h (sun_path, 104 bytes on macOS)
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Where every run's root is made: a fixed, short directory, whatever `TMPDIR` says. */
export const RUN_ROOT_PARENT = "/tmp";

/**
 * Names a directory to make roots in instead of {@link RUN_ROOT_PARENT}. Set only by the proof that
 * a run leaves nothing behind (`prove-no-temp-leaks.ts`), which needs the root where it can count
 * what is left; the directory must be short enough for the bridge's socket path.
 */
export const RUN_ROOT_PARENT_ENV = "VOX_E2E_RUN_ROOT_PARENT";

/** The directory a run makes its root in: the named override, else {@link RUN_ROOT_PARENT}. */
export function runRootParent(env: NodeJS.ProcessEnv = process.env): string {
  const named = env[RUN_ROOT_PARENT_ENV];
  return named !== undefined && named !== "" ? named : RUN_ROOT_PARENT;
}

/** The name every run's root starts with, which is how a sweep knows one. */
export const RUN_ROOT_PREFIX = "agentvox-e2e-run-";

/** The file in a root that names the run that made it. */
const OWNER_FILE = "owner.json";

/** The file whose presence marks a root the owner deliberately kept (`--keep`): a sweep never removes it. */
const KEPT_FILE = "kept";

/** Whether `root` was marked kept by a `--keep` run: no sweep and no takeover clean-up removes it. */
export function isRunRootKept(root: string): boolean {
  return existsSync(join(root, KEPT_FILE));
}

/** Marks `root` as kept on purpose, so no later run sweeps it however old it is. */
export function markRunRootKept(root: string): void {
  writeFileSync(join(root, KEPT_FILE), "", { mode: 0o600 });
}

/** A run's root: where its directories go, and the `TMPDIR` its processes get. */
export interface RunRoot {
  readonly root: string;
  /** The directory the runner points `TMPDIR` at; inside {@link RunRoot.root}. */
  readonly tmp: string;
}

/**
 * Makes a run's root: owner-only, named by its real path, holding a file that names `pid` as its
 * owner and the `tmp/` directory for `TMPDIR`.
 */
export function makeRunRoot(pid: number = process.pid, parent: string = runRootParent()): RunRoot {
  const root = realpathSync(mkdtempSync(join(parent, RUN_ROOT_PREFIX)));
  writeFileSync(join(root, OWNER_FILE), JSON.stringify({ pid }), { mode: 0o600 });
  const tmp = join(root, "tmp");
  mkdirSync(tmp, { mode: 0o700 });
  chmodSync(tmp, 0o700);
  return { root, tmp };
}

/** What a sweep may ask of the machine, injected so a test can stand in for the clock and the process table. */
export interface SweepDeps {
  readonly parent?: string;
  readonly now: number;
  /** A root younger than this is never swept: the longest a live run can take, so one cannot be mistaken for dead. */
  readonly minAgeMs: number;
  isRunning(pid: number): boolean;
  /** Roots to leave alone: the sweeping run's own, and the one the run lock names for a live holder. */
  readonly keep: readonly string[];
}

/** The pid a root's owner file names; null when the file is missing or damaged. */
function ownerOf(root: string): number | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(root, OWNER_FILE), "utf8"));
    if (typeof parsed === "object" && parsed !== null && "pid" in parsed && typeof parsed.pid === "number") return parsed.pid;
  } catch {
    // Missing or damaged: no owner can be named.
  }
  return null;
}

/**
 * Removes the roots no live run owns: a real directory (never a symlink) under the parent with the
 * prefix, not marked kept, older than `minAgeMs`, not in `keep`, and whose owner pid is not running. A root with no
 * readable owner is removed on age alone. Returns the roots removed.
 */
export function sweepStaleRunRoots(deps: SweepDeps): string[] {
  const parent = deps.parent ?? runRootParent();
  const removed: string[] = [];
  for (const name of readdirSync(parent)) {
    if (!name.startsWith(RUN_ROOT_PREFIX)) continue;
    const root = join(parent, name);
    if (deps.keep.includes(root) || isRunRootKept(root)) continue;
    const info = lstatSync(root, { throwIfNoEntry: false });
    if (info === undefined || !info.isDirectory() || info.isSymbolicLink()) continue;
    if (deps.now - info.mtimeMs < deps.minAgeMs) continue;
    const owner = ownerOf(root);
    if (owner !== null && deps.isRunning(owner)) continue;
    rmSync(root, { recursive: true, force: true });
    removed.push(root);
  }
  return removed;
}
