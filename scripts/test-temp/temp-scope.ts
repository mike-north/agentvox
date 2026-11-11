/**
 * A test file's private temporary directory: where everything it creates under the OS temp
 * directory lives, and what makes sure none of it outlives the file.
 *
 * A scope owns one directory (its root) and points `TMPDIR` at it, so `os.tmpdir()` (and any child
 * process that inherits the environment) resolves inside it. Removing the root removes whatever the
 * file made there, whether its tests passed, failed or timed out. Directories made through
 * `mkdtemp` anywhere else (a hard-coded `/tmp`, a path captured before the scope started) are
 * outside what the root can reap, so the scope records them and requires the test to have removed
 * them itself.
 *
 * Responsible for: creating and removing the root, recording `mkdtemp` results, reporting what a
 * file leaked. Not responsible for: choosing when to dispose (see `vitest-setup.ts`) or for
 * directories made by a child process that scrubs its environment.
 *
 * Not covered: a SIGKILL of the worker, which no code in the worker can observe; its root stays.
 */
import fs, { chmodSync, existsSync, lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { platform, tmpdir } from "node:os";
import { join, sep } from "node:path";

/**
 * Names the OS temp directory as it was before any scope redirected `TMPDIR`. Fixed paths that
 * must stay the same across processes (the claude guard's home) are built from it, not from
 * `os.tmpdir()`, which inside a scope answers with the scope's root.
 */
export const REAL_TMPDIR_ENV = "VOX_TEST_REAL_TMPDIR";

/** The OS temp directory outside any scope. */
export function realTmpdir(): string {
  const named = process.env[REAL_TMPDIR_ENV];
  return named !== undefined && named !== "" ? named : tmpdir();
}

/**
 * Names a directory some other party removes when the whole run ends (a vitest `globalSetup`
 * teardown). Directories made inside it are not the file's to remove, so the scope does not count
 * them as leaked. Use it only for state that must outlive a test file, such as a guard that stays
 * in place for processes a file left running.
 */
export const REAPED_ROOT_ENV = "VOX_TEST_REAPED_ROOT";

/** Prefix of a scope's root; short because unix socket paths under it are limited to 104 bytes. */
export const SCOPE_PREFIX = "vt-";

/**
 * Names a directory to put scope roots in instead of the OS temp directory. Set by tests of the
 * scope itself, which need the roots to land somewhere they can inspect.
 */
export const SCOPE_BASE_ENV = "VOX_TEST_SCOPE_BASE";

/**
 * Set while a scope is active, to its root, and inherited by child processes. A scope that starts
 * inside another (a vitest run a test launches) nests in the outer root, so the outer scope reaps
 * it even when the inner worker is killed outright.
 */
export const ACTIVE_ROOT_ENV = "VOX_TEST_SCOPE_ROOT";

/**
 * Where scope roots live on macOS: a short, fixed directory, because the OS temp directory there
 * (`$TMPDIR`, about 49 bytes under `/var/folders`) leaves too little of the 104-byte `sun_path`
 * for a test home's `~/.agentvox/run/<port>.sock`. Every root is made with `mkdtemp`, so it is
 * unique, owned by the user and mode 0700 even though `/tmp` is shared.
 *
 * @see https://man7.org/linux/man-pages/man7/unix.7.html (sun_path)
 */
export const MACOS_SCOPE_BASE = "/tmp";

/**
 * The directory a new scope's root is made in: the override if one is named, the enclosing scope's
 * root when this process runs inside one, `/tmp` on macOS, and the OS temp directory elsewhere
 * (Linux's is already short).
 */
export function scopeBase(): string {
  const named = process.env[SCOPE_BASE_ENV];
  if (named !== undefined && named !== "") return named;
  const enclosing = process.env[ACTIVE_ROOT_ENV];
  if (enclosing !== undefined && enclosing !== "") return enclosing;
  return platform() === "darwin" ? MACOS_SCOPE_BASE : tmpdir();
}

/** Whether `path` is `root` or lies inside it. */
function within(root: string, path: string): boolean {
  return path === root || path.startsWith(root + sep);
}

/**
 * Removes `path` and everything under it, including directories a test made unreadable or
 * read-only on purpose (permission tests do). Nothing outside `path` is touched: symlinks are
 * removed, not followed.
 */
export function removeTree(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
    return;
  } catch {
    // A directory with its permissions stripped: restore them, then retry.
  }
  const restore = (entry: string): void => {
    const stat = lstatSync(entry, { throwIfNoEntry: false });
    if (!stat?.isDirectory()) return;
    chmodSync(entry, 0o700);
    for (const name of readdirSync(entry)) restore(join(entry, name));
  };
  restore(path);
  rmSync(path, { recursive: true, force: true });
}

/** One file's temporary directory; see the module comment. */
export interface TempScope {
  /** The directory `TMPDIR` points at while the scope is active. */
  readonly root: string;
  /**
   * Removes the root and returns the directories made outside it that were still present, each
   * removed too. An empty list means the file left nothing behind.
   */
  dispose(): string[];
}

/** The scope currently installed in this process, if any. */
let active: TempScope | undefined;

/**
 * Starts a scope: creates the root under the real temp directory, points `TMPDIR` at it and starts
 * recording `mkdtemp` results. At most one scope is active; a second call returns it.
 */
export function startTempScope(): TempScope {
  if (active !== undefined) return active;
  process.env[REAL_TMPDIR_ENV] = realTmpdir();
  const root = mkdtempSync(join(scopeBase(), SCOPE_PREFIX));
  const originalTmpdir = process.env["TMPDIR"];
  const originalActiveRoot = process.env[ACTIVE_ROOT_ENV];
  process.env["TMPDIR"] = root;
  process.env[ACTIVE_ROOT_ENV] = root;

  const made = new Set<string>();
  const originals = { sync: fs.mkdtempSync, callback: fs.mkdtemp, promise: fsp.mkdtemp };
  const record = (path: string): string => {
    made.add(path);
    return path;
  };
  // `as typeof` keeps the originals' overloads; only the returned path is observed.
  fs.mkdtempSync = ((...args: Parameters<typeof originals.sync>) => record(originals.sync(...args))) as typeof fs.mkdtempSync;
  fs.mkdtemp = ((...args: unknown[]) => {
    const callback = args.pop() as (error: Error | null, path?: string) => void;
    (originals.callback as (...a: unknown[]) => void)(...args, (error: Error | null, path?: string) => {
      if (error === null && path !== undefined) record(path);
      callback(error, path);
    });
  }) as unknown as typeof fs.mkdtemp;
  fsp.mkdtemp = (async (...args: Parameters<typeof originals.promise>) => record((await originals.promise(...args)))) as typeof fsp.mkdtemp;
  syncBuiltinESMExports();

  let disposed = false;
  const scope: TempScope = {
    root,
    dispose() {
      if (disposed) return [];
      disposed = true;
      fs.mkdtempSync = originals.sync;
      fs.mkdtemp = originals.callback;
      fsp.mkdtemp = originals.promise;
      syncBuiltinESMExports();
      const reaped = process.env[REAPED_ROOT_ENV];
      const leaked = [...made].filter(
        (path) => !within(root, path) && !(reaped !== undefined && reaped !== "" && within(reaped, path)) && existsSync(path),
      );
      for (const path of leaked) removeTree(path);
      removeTree(root);
      if (originalActiveRoot === undefined) Reflect.deleteProperty(process.env, ACTIVE_ROOT_ENV);
      else process.env[ACTIVE_ROOT_ENV] = originalActiveRoot;
      if (originalTmpdir === undefined) delete process.env["TMPDIR"];
      else process.env["TMPDIR"] = originalTmpdir;
      if (existsSync(root)) throw new Error(`The test's temporary directory ${root} could not be removed.`);
      active = undefined;
      return leaked;
    },
  };
  active = scope;
  return scope;
}
