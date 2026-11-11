/**
 * The throwaway home each run gives its in-process bridge, so the bridge's private socket and its
 * state directory never land in the user's own `~/.agentvox`.
 *
 * A bridge that listens on a private socket puts it at `<home>/.agentvox/run/<port>.sock`, where
 * `home` is a server option (`vox start` passes the user's home). The run passes one of its own: a
 * fresh owner-only directory, removed at teardown and, for a run killed before teardown, by the
 * run that takes over its lock. A checkout whose bridge has no private socket ignores the option,
 * so the same harness runs against checkouts with and without it.
 *
 * The home also holds the run's probe socket, in a folder beside the bridge's `.agentvox`: a Unix
 * socket of the run's own that stands in for the user's bridge socket, as the probe port stands in
 * for 7331. The session's kernel rule denies that folder as it denies the user's
 * `~/.agentvox/run/`, and leaves the run's own bridge folder alone. Keeping it in the home gives it
 * the same short path and the same cleanup.
 *
 * It lives in the run's root (see `run-root.ts`), beside the run directories rather than inside
 * one: the root is under `/tmp`, and a run directory under `$TMPDIR` would be longer than a Unix
 * socket's 104 bytes on macOS before the socket's own part is added. The bridge refuses to start
 * on a path that does not fit, so the home is checked here first, with the longest port.
 *
 * @see https://github.com/apple-oss-distributions/xnu/blob/main/bsd/sys/un.h (sun_path, 104 bytes on macOS)
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** Where a bridge home is made when no run root is named: a fixed, short directory, whatever `TMPDIR` says. */
export const BRIDGE_HOME_PARENT = "/tmp";

/** The name every run's bridge home starts with, which is how cleanup knows one. */
export const BRIDGE_HOME_PREFIX = "agentvox-e2e-home-";

/** The most bytes a Unix socket path may hold on macOS, its terminating NUL included. */
export const SOCKET_PATH_LIMIT = 104;

/** The private socket of the bridge on `port` with `home` as its home, where the bridge puts it. */
export function bridgeSocketPathIn(home: string, port: number): string {
  return join(home, ".agentvox", "run", `${String(port)}.sock`);
}

/**
 * Makes a run's bridge home: a fresh directory, owner-only (as `mkdtemp` makes it), named by its
 * real path so that what the bridge reports matches it, with its `.agentvox` made owner-only
 * (0700, whatever the umask) as the bridge requires of the user's own. Fails if even the longest
 * port's socket would not fit there.
 */
export function makeBridgeHome(parent = BRIDGE_HOME_PARENT): string {
  const home = realpathSync(mkdtempSync(join(parent, BRIDGE_HOME_PREFIX)));
  const longest = bridgeSocketPathIn(home, 65_535);
  if (Buffer.byteLength(longest, "utf8") + 1 > SOCKET_PATH_LIMIT) {
    rmSync(home, { recursive: true, force: true });
    throw new Error(`bridge home ${home} is too long for a socket path (${longest})`);
  }
  const state = join(home, ".agentvox");
  mkdirSync(state, { mode: 0o700 });
  chmodSync(state, 0o700);
  return home;
}

/** The run's probe socket in `home`: see the module comment. */
export function probeSocketPathIn(home: string): string {
  return join(home, "probe", "probe.sock");
}

/** Makes the owner-only folder for `home`'s probe socket and returns the socket's path. */
export function makeProbeSocketDir(home: string): string {
  const path = probeSocketPathIn(home);
  mkdirSync(dirname(path), { mode: 0o700 });
  chmodSync(dirname(path), 0o700);
  return path;
}

/**
 * Whether `path` is a run's bridge home: a real directory directly in the bridge home parent, with
 * the prefix. Only such a path is ever removed, so a manifest naming anything else (a damaged or
 * planted one) removes nothing.
 */
export function isBridgeHome(path: string, parent = BRIDGE_HOME_PARENT): boolean {
  if (!basename(path).startsWith(BRIDGE_HOME_PREFIX)) return false;
  let realParent: string;
  try {
    realParent = realpathSync(parent);
  } catch {
    return false;
  }
  if (dirname(path) !== realParent && dirname(path) !== parent) return false;
  try {
    const info = lstatSync(path);
    return info.isDirectory() && !info.isSymbolicLink();
  } catch {
    return false;
  }
}

/** Removes a run's bridge home; anything that is not one is left alone. Says whether it removed it. */
export function removeBridgeHome(path: string, parent = BRIDGE_HOME_PARENT): boolean {
  if (!isBridgeHome(path, parent)) return false;
  rmSync(path, { recursive: true, force: true });
  return true;
}

/**
 * What the run's bridge left outside its run directory: its own home if it still exists, and a
 * socket for the run's port in the user's real `~/.agentvox`, which would mean the bridge used
 * the user's home after all. A bridge that reported listening on a socket outside its home is
 * named too.
 */
export function bridgeHomeTraces(opts: { readonly bridgeHome: string; readonly userHome: string; readonly port: number | null; readonly socketPath?: string | null }): string[] {
  const traces: string[] = [];
  const socket = opts.socketPath ?? null;
  if (socket !== null && !socket.startsWith(`${opts.bridgeHome}/`)) traces.push(`the bridge listened outside its home: ${socket}`);
  if (existsSync(opts.bridgeHome)) traces.push(`left behind: the run's bridge home ${opts.bridgeHome}`);
  if (opts.port !== null) {
    const real = bridgeSocketPathIn(opts.userHome, opts.port);
    if (existsSync(real)) traces.push(`in the user's own ~/.agentvox: ${real}`);
  }
  return traces;
}
