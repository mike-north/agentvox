/**
 * The bridge's private socket: the Unix domain socket at `~/.agentvox/run/<port>.sock` that the
 * bridge listens on beside its TCP port, so terminal callers can reach it through a directory only
 * the user can enter.
 *
 * Responsibilities: deciding, before the bridge binds, whether the socket can be bound safely —
 * `~/.agentvox` and `~/.agentvox/run` belong to the user and are private, the path fits the
 * platform's limit, and any file already at the path is a stale socket rather than a live bridge
 * or something else — and binding it so the file is created owner-only. Every refusal is a
 * {@link PrivateSocketRefusal} whose message is what the user is told.
 *
 * Not responsible for: which routes the socket serves (the router decides, per listener), or
 * removing the socket when the bridge stops (closing the listener unlinks it).
 *
 * Invariant: the directory, not the socket file's own mode, is the protection. A check that fails
 * is never repaired here: a directory that is not private, or not the user's, is refused with the
 * command that fixes it, and nothing is loosened, narrowed or re-owned on the user's behalf.
 *
 * Windows is not supported: its file modes do not say who may enter a directory, so there is no
 * private directory to rest on, and the bridge runs there without a socket.
 *
 * @see ../../../docs/superpowers/specs/2026-11-09-local-trust.md (Part 1, "Files and permissions"; "Failure modes")
 * @see https://man7.org/linux/man-pages/man7/unix.7.html (sun_path, 108 bytes on Linux)
 * @see https://github.com/apple-oss-distributions/xnu/blob/main/bsd/sys/un.h (sun_path, 104 bytes on macOS)
 */
import { lstatSync, mkdirSync, unlinkSync, type Stats } from "node:fs";
import type { Server } from "node:http";
import { connect } from "node:net";
import { dirname } from "node:path";
import { BRIDGE_RUN_DIR, BRIDGE_STATE_DIR, bridgeSocketPath } from "@agtvox/contracts";
import { PRIVATE_DIR_MODE } from "./private-files.js";

/**
 * The size of `sockaddr_un.sun_path` on each platform, in bytes, counting the terminating NUL. A
 * path whose bytes, plus that NUL, exceed it cannot be bound; Node reports that only as a generic
 * `EINVAL`, so the bridge checks first and says why.
 */
export const SOCKET_PATH_LIMITS: Readonly<Partial<Record<NodeJS.Platform, number>>> = { darwin: 104, linux: 108 };

/** The limit for a POSIX platform not listed in {@link SOCKET_PATH_LIMITS}: the BSDs' 104, the smaller of the two. */
const DEFAULT_SOCKET_PATH_LIMIT = 104;

/** How long the stale-socket check waits for a bridge to answer on an existing socket. */
const LIVENESS_TIMEOUT_MS = 1_000;

/** Bits that grant the group or everyone else anything: read, write or search. */
const GROUP_AND_OTHER = 0o077;

/** Bits that let the group or everyone else create, remove or rename entries. */
const GROUP_AND_OTHER_WRITE = 0o022;

/** Why the bridge will not bind its private socket. */
export type PrivateSocketRefusalReason =
  | "state-dir-not-private"
  | "run-dir-not-private"
  | "path-too-long"
  | "not-a-socket"
  | "already-running";

/** A reason the bridge will not start, worded for the user in `message`. */
export class PrivateSocketRefusal extends Error {
  readonly reason: PrivateSocketRefusalReason;
  constructor(reason: PrivateSocketRefusalReason, message: string) {
    super(message);
    this.name = "PrivateSocketRefusal";
    this.reason = reason;
  }
}

/** Who and where the bridge is, as the checks need it; the real process's values in production. */
export interface PrivateSocketHost {
  /** The user's home directory, under which `.agentvox/run/` lives. */
  readonly home: string;
  readonly platform: NodeJS.Platform;
  /** The uid the bridge runs as, which must own both directories. */
  readonly uid: number;
}

/** Whether `platform` has a private directory the socket can rest on: every platform but Windows. */
export function privateSocketSupported(platform: NodeJS.Platform): boolean {
  return platform !== "win32";
}

/** Whether `path`, with its terminating NUL, fits `platform`'s socket address. Counts UTF-8 bytes, not characters. */
export function socketPathFits(path: string, platform: NodeJS.Platform): boolean {
  const limit = SOCKET_PATH_LIMITS[platform] ?? DEFAULT_SOCKET_PATH_LIMIT;
  return Buffer.byteLength(path, "utf8") + 1 <= limit;
}

/** The refusal for a directory that is not the user's or not private; `shown` is its path as the user knows it. */
function notPrivate(reason: "state-dir-not-private" | "run-dir-not-private", shown: string): PrivateSocketRefusal {
  return new PrivateSocketRefusal(
    reason,
    `Agent Vox won't start: ${shown} must belong to you and be private (chmod 700 ${shown}).`,
  );
}

/**
 * Checks `~/.agentvox` itself, the run directory's parent: it must be a real directory (not a
 * symlink), owned by `uid`, and writable by nobody else, since anyone who can write it could swap
 * `run/` between the checks and the bind. It may be readable by others; what it holds is narrowed
 * file by file elsewhere. Creates it owner-only when missing.
 */
export function checkStateDir(dir: string, uid: number): void {
  const refusal = notPrivate("state-dir-not-private", `~/${BRIDGE_STATE_DIR}`);
  mkdirIfMissing(dir, refusal);
  const info = inspect(dir, refusal);
  if (info.isSymbolicLink() || !info.isDirectory() || info.uid !== uid || (info.mode & GROUP_AND_OTHER_WRITE) !== 0) {
    throw refusal;
  }
}

/**
 * Creates `~/.agentvox/run` owner-only when missing, then checks it: a real directory, owned by
 * `uid`, granting the group and others nothing at all. One that fails is refused, not repaired.
 */
export function prepareRunDir(dir: string, uid: number): void {
  const refusal = notPrivate("run-dir-not-private", `~/${BRIDGE_RUN_DIR}`);
  mkdirIfMissing(dir, refusal);
  const info = inspect(dir, refusal);
  if (info.isSymbolicLink() || !info.isDirectory() || info.uid !== uid || (info.mode & GROUP_AND_OTHER) !== 0) {
    throw refusal;
  }
}

/** Creates `dir` with mode `0700` (under the umask) unless something is already there. */
function mkdirIfMissing(dir: string, refusal: PrivateSocketRefusal): void {
  try {
    mkdirSync(dir, { mode: PRIVATE_DIR_MODE });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw refusal;
  }
}

/** `lstat` of `dir`, the entry itself and never a symlink's target; a directory that cannot be inspected is refused. */
function inspect(dir: string, refusal: PrivateSocketRefusal): Stats {
  try {
    return lstatSync(dir);
  } catch {
    throw refusal;
  }
}

/** Whether something accepts a connection on the socket at `path` within {@link LIVENESS_TIMEOUT_MS}. */
function answers(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(path);
    const done = (alive: boolean): void => {
      socket.destroy();
      resolve(alive);
    };
    socket.setTimeout(LIVENESS_TIMEOUT_MS, () => {
      // A socket that accepts but never answers is held by something: not a stale file.
      done(true);
    });
    socket.once("connect", () => {
      done(true);
    });
    socket.once("error", () => {
      done(false);
    });
  });
}

/**
 * Makes `path` free for the bridge to bind. Nothing there: nothing to do. A socket that accepts a
 * connection: another bridge is running on this port, refused. A socket nobody listens on: a
 * stale file from a bridge that did not stop cleanly, removed. Anything that is not a socket is
 * the user's own file and is refused rather than deleted.
 */
export async function clearStaleSocket(path: string): Promise<void> {
  let info;
  try {
    info = lstatSync(path);
  } catch {
    return;
  }
  const shown = `~/${BRIDGE_RUN_DIR}/${path.slice(dirname(path).length + 1)}`;
  if (!info.isSocket()) {
    throw new PrivateSocketRefusal("not-a-socket", `Agent Vox won't start: ${shown} is not a socket; move it out of the way.`);
  }
  if (await answers(path)) throw new PrivateSocketRefusal("already-running", "Agent Vox is already running.");
  try {
    unlinkSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

/**
 * Runs every check for the socket of the bridge whose page is on `port`, in the order that makes
 * each one meaningful: the state directory before the run directory inside it, the path's length
 * before touching the path, the stale file last. Resolves with the path to bind.
 */
export async function preparePrivateSocket(host: PrivateSocketHost, port: number): Promise<string> {
  const path = bridgeSocketPath(host.home, port);
  const runDir = dirname(path);
  checkStateDir(dirname(runDir), host.uid);
  prepareRunDir(runDir, host.uid);
  if (!socketPathFits(path, host.platform)) {
    throw new PrivateSocketRefusal(
      "path-too-long",
      "Agent Vox won't start: the socket path in your home folder is too long for this system.",
    );
  }
  await clearStaleSocket(path);
  return path;
}

/**
 * Binds `server` to the socket at `path` and resolves once it listens. The socket file is created
 * under a `077` umask, so it is owner-only from its first instant; the bind happens inside the
 * synchronous `listen` call, so the narrowed umask covers it and nothing else. Where the umask
 * cannot be set (a worker thread), the private directory still protects it.
 */
export function listenPrivately(server: Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error): void => {
      reject(err);
    };
    server.once("error", onError);
    let previous: number | null = null;
    try {
      previous = process.umask(GROUP_AND_OTHER);
    } catch {
      previous = null;
    }
    try {
      server.listen(path, () => {
        server.off("error", onError);
        resolve();
      });
    } finally {
      if (previous !== null) process.umask(previous);
    }
  });
}
