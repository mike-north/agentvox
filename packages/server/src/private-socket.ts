/**
 * The bridge's private socket: the Unix domain socket at `~/.agentvox/run/<port>.sock` that the
 * bridge listens on beside its TCP port, so terminal callers can reach it through a directory only
 * the user can enter.
 *
 * Responsibilities: deciding, before the bridge binds its socket, whether the socket can be bound safely —
 * `~/.agentvox` and `~/.agentvox/run` belong to the user and are private, the path fits the
 * platform's limit, and any file already at the path is a stale socket rather than a live bridge
 * or something else — and binding it so the file is created owner-only. Every refusal is a
 * {@link PrivateSocketRefusal} whose message is what the user is told. It also holds the read-only
 * form of the same ownership and mode checks, which a client runs before it connects
 * ({@link checkSocketForClient}), so the bridge and its callers trust exactly the same directories.
 *
 * Invariant: no bridge for this port can still be alive once this process holds the port, so the
 * checks run after TCP is bound (see `AgentVoxServer.listen`). The liveness probe below is
 * defense in depth, not the protection: on macOS a live bridge whose listen queue is full refuses
 * connections exactly as a dead one does.
 *
 * Invariant: only a socket that refuses a connection is removed. Any other answer from an existing
 * socket (it accepts, it hangs, or the connect fails for a reason such as `EACCES` or `EPERM`)
 * may be a live bridge this process is not allowed to reach, so the file is left alone and the
 * start is refused.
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
import { accessSync, constants, lstatSync, mkdirSync, unlinkSync, type Stats } from "node:fs";
import type { Server } from "node:http";
import { connect, type Socket } from "node:net";
import { basename, dirname } from "node:path";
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

/** The owner's read, write and search bits, all of which the bridge needs on the run directory to bind there. */
const OWNER_ALL = 0o700;

/** Why the bridge will not bind its private socket. */
export type PrivateSocketRefusalReason =
  | "state-dir-not-private"
  | "run-dir-not-private"
  | "path-too-long"
  | "not-a-socket"
  | "already-running"
  | "port-in-use"
  | "socket-unchecked"
  | "not-permitted";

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
    `Agent Vox won't start: ${privacyRequirement(shown)}`,
  );
}

/** What a directory the socket rests on must be, and the command that makes it so; `shown` is its path as the user knows it. */
function privacyRequirement(shown: string): string {
  return `${shown} must belong to you and be private (chmod 700 ${shown}).`;
}

/** Whether `info`, from `lstat`, is a real directory of `uid`'s that nobody else can write: what `~/.agentvox` must be. */
function isTrustedStateDir(info: Stats, uid: number): boolean {
  return !info.isSymbolicLink() && info.isDirectory() && info.uid === uid && (info.mode & GROUP_AND_OTHER_WRITE) === 0;
}

/**
 * Whether `info`, from `lstat`, is a real directory of `uid`'s that its owner can read, write and
 * enter and that grants the group and others nothing: what `~/.agentvox/run` must be.
 */
function isPrivateRunDir(info: Stats, uid: number): boolean {
  return (
    !info.isSymbolicLink() &&
    info.isDirectory() &&
    info.uid === uid &&
    (info.mode & GROUP_AND_OTHER) === 0 &&
    (info.mode & OWNER_ALL) === OWNER_ALL
  );
}

/**
 * The refusal for a directory the bridge is not allowed to write: the system denied creating it or
 * binding the socket in it (`EPERM` or `EACCES`). The directory may be perfectly private; what
 * stops the bridge is usually a sandbox around the command that started it, such as a coding
 * agent's, so the message names the folder to allow rather than a mode to change.
 */
function notPermitted(shown: string, code: string): PrivateSocketRefusal {
  return new PrivateSocketRefusal(
    "not-permitted",
    `Agent Vox won't start: it is not allowed to write in ${shown} (${code}). If a sandbox runs this command, such as a coding agent's, allow it to write to ~/${BRIDGE_STATE_DIR} and start again.`,
  );
}

/** Whether a file-system error means the system denied the operation, rather than that the path is unusable. */
function isDenied(err: unknown): err is NodeJS.ErrnoException {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === "EPERM" || code === "EACCES";
}

/**
 * Checks `~/.agentvox` itself, the run directory's parent: it must be a real directory (not a
 * symlink), owned by `uid`, and writable by nobody else, since anyone who can write it could swap
 * `run/` between the checks and the bind. It may be readable by others; what it holds is narrowed
 * file by file elsewhere. Creates it owner-only when missing.
 */
export function checkStateDir(dir: string, uid: number): void {
  const shown = `~/${BRIDGE_STATE_DIR}`;
  const refusal = notPrivate("state-dir-not-private", shown);
  mkdirIfMissing(dir, shown, refusal);
  const info = inspect(dir, refusal);
  if (!isTrustedStateDir(info, uid)) throw refusal;
}

/**
 * Creates `~/.agentvox/run` owner-only when missing, then checks it: a real directory, owned by
 * `uid`, that its owner can read, write and enter (so the bind can create the socket there) and
 * that grants the group and others nothing at all: exactly `0700`. One that fails is refused, not
 * repaired.
 */
export function prepareRunDir(dir: string, uid: number): void {
  const shown = `~/${BRIDGE_RUN_DIR}`;
  const refusal = notPrivate("run-dir-not-private", shown);
  mkdirIfMissing(dir, shown, refusal);
  const info = inspect(dir, refusal);
  if (!isPrivateRunDir(info, uid)) throw refusal;
}

/** The socket, or a directory it rests on, is not the user's alone, so whatever listens there may not be their bridge. */
export class UntrustedSocketError extends Error {
  /** The message names what is wrong and, for a directory, the command that fixes it. */
  constructor(message: string) {
    super(message);
    this.name = "UntrustedSocketError";
  }
}

/**
 * Decides, before a client connects, whether whatever listens at `path` (a bridge's socket,
 * `<home>/.agentvox/run/<port>.sock`) can only be the user's own bridge. It applies the
 * checks the bridge applies when binding, changes nothing, and returns when they hold.
 *
 * Throws {@link UntrustedSocketError} when a directory or the socket fails them. When an entry
 * cannot be inspected it throws the system's own error, so a caller still tells a bridge that never
 * ran (`ENOENT`) from one it may not reach (`EACCES`). The directories above `~/.agentvox` are not
 * checked, by the bridge or here.
 */
export function checkSocketForClient(path: string, uid: number | undefined = process.getuid?.()): void {
  if (uid === undefined) throw new UntrustedSocketError("This platform cannot say who owns the socket.");
  const runDir = dirname(path);
  if (!isTrustedStateDir(lstatSync(dirname(runDir)), uid)) {
    throw new UntrustedSocketError(privacyRequirement(`~/${BRIDGE_STATE_DIR}`));
  }
  // A directory this process may not enter is out of reach, not evidence of tampering: a sandbox
  // or another account's private directory. Its own error keeps that distinct for the caller.
  accessSync(runDir, constants.X_OK);
  if (!isPrivateRunDir(lstatSync(runDir), uid)) {
    throw new UntrustedSocketError(privacyRequirement(`~/${BRIDGE_RUN_DIR}`));
  }
  const socket = lstatSync(path);
  if (!socket.isSocket() || socket.uid !== uid) {
    throw new UntrustedSocketError(`~/${BRIDGE_RUN_DIR}/${basename(path)} must be a socket that belongs to you.`);
  }
}

/**
 * Creates `dir` with mode `0700` (under the umask) unless something is already there. A creation
 * the system denies is refused as {@link notPermitted}; any other failure as `refusal`.
 */
function mkdirIfMissing(dir: string, shown: string, refusal: PrivateSocketRefusal): void {
  try {
    mkdirSync(dir, { mode: PRIVATE_DIR_MODE });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return;
    throw isDenied(err) ? notPermitted(shown, err.code ?? "EPERM") : refusal;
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

/** Opens a connection to the Unix socket at `path`; `node:net`'s `connect` in production, a fake in tests. */
export type ConnectToSocket = (path: string) => Socket;

/**
 * What connecting to an existing socket file says about it:
 * - `live`: something accepted the connection, or held it without failing for
 *   {@link LIVENESS_TIMEOUT_MS}. Another bridge is there.
 * - `stale`: the connection was refused (`ECONNREFUSED`). Nothing listens, so the file is a
 *   leftover.
 * - `gone`: the file vanished before the connect (`ENOENT`).
 * - `unchecked`: the connect failed for any other reason (`EACCES`, `EPERM`, `EAGAIN`, ...).
 *   That says nothing about whether a bridge is listening; `code` names the reason.
 */
type SocketLiveness =
  | { readonly kind: "live" }
  | { readonly kind: "stale" }
  | { readonly kind: "gone" }
  | { readonly kind: "unchecked"; readonly code: string };

/** Connects to the socket at `path` and reports what that says about it (see {@link SocketLiveness}). */
function probeLiveness(path: string, connectTo: ConnectToSocket): Promise<SocketLiveness> {
  return new Promise((resolve) => {
    const socket = connectTo(path);
    const done = (liveness: SocketLiveness): void => {
      socket.destroy();
      resolve(liveness);
    };
    socket.setTimeout(LIVENESS_TIMEOUT_MS, () => {
      // A socket that accepts but never answers is held by something: not a stale file.
      done({ kind: "live" });
    });
    socket.once("connect", () => {
      done({ kind: "live" });
    });
    socket.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ECONNREFUSED") done({ kind: "stale" });
      else if (err.code === "ENOENT") done({ kind: "gone" });
      else done({ kind: "unchecked", code: err.code ?? err.message });
    });
  });
}

/** The refusal for a socket file the bridge could neither confirm stale nor reach; `why` is the failure's code. */
function unchecked(shown: string, why: string): PrivateSocketRefusal {
  return new PrivateSocketRefusal(
    "socket-unchecked",
    `Agent Vox won't start: it can't tell whether a running Agent Vox owns ${shown} (${why}), so it left the file alone.`,
  );
}

/**
 * Makes `path` free for the bridge to bind. Nothing there: nothing to do. A socket that accepts a
 * connection: another bridge is running on this port, refused. A socket that refuses the
 * connection: a stale file from a bridge that did not stop cleanly, removed. A socket that cannot
 * be checked, because the connect or the inspection fails for any other reason: refused and left
 * in place, since it may belong to a live bridge. Anything that is not a socket is the user's own
 * file and is refused rather than deleted. Call only while holding the bridge's TCP port.
 */
export async function clearStaleSocket(path: string, connectTo: ConnectToSocket = connect): Promise<void> {
  const shown = `~/${BRIDGE_RUN_DIR}/${path.slice(dirname(path).length + 1)}`;
  let info;
  try {
    info = lstatSync(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return;
    throw unchecked(shown, code ?? String(err));
  }
  if (!info.isSocket()) {
    throw new PrivateSocketRefusal("not-a-socket", `Agent Vox won't start: ${shown} is not a socket; move it out of the way.`);
  }
  const liveness = await probeLiveness(path, connectTo);
  switch (liveness.kind) {
    case "gone":
      return;
    case "live":
      throw new PrivateSocketRefusal("already-running", "Agent Vox is already running.");
    case "unchecked":
      throw unchecked(shown, liveness.code);
    case "stale":
      break;
  }
  try {
    unlinkSync(path);
  } catch (err) {
    if (isDenied(err)) throw notPermitted(`~/${BRIDGE_RUN_DIR}`, err.code ?? "EPERM");
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

/**
 * Refuses with "already running" when something accepts a connection on the socket at `path`;
 * otherwise returns. Read-only: it never removes anything. For a start whose TCP port is taken, so
 * that a second bridge in the same home names the live one instead of a raw `EADDRINUSE`.
 */
export async function refuseIfBridgeAnswers(path: string, connectTo: ConnectToSocket = connect): Promise<void> {
  if ((await probeLiveness(path, connectTo)).kind === "live") {
    throw new PrivateSocketRefusal("already-running", "Agent Vox is already running.");
  }
}

/**
 * Runs every check for the socket of the bridge whose page is on `port`, in the order that makes
 * each one meaningful: the state directory before the run directory inside it, the path's length
 * before touching the path, the stale file last. Resolves with the path to bind. Call only while
 * holding the bridge's TCP port.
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
 * cannot be set (a worker thread), the private directory still protects it. A bind the system
 * denies is refused as {@link notPermitted}; any other failure rejects with the error itself.
 */
export function listenPrivately(server: Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error): void => {
      reject(isDenied(err) ? notPermitted(`~/${BRIDGE_RUN_DIR}`, err.code ?? "EPERM") : err);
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
