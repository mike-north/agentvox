/**
 * Private reports of interactive Claude Code sessions and the inboxes they own.
 * Reports are transient, contain credentials, and are never part of published bridge state.
 * A socket must be independently verified each time it is used; a prior report is not proof
 * that a process still owns the same filesystem entry.
 */
import { access, lstat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { CLAUDE_SOCKET_DIR } from "../config.js";
import { execRunCommand, type RunCommand } from "./run-command.js";

import type { SessionReport, SessionRetirement } from "@agtvox/contracts";

/** A socket folder override is used by isolated tests; production uses Claude's fixed folder. */
export interface SocketValidationOptions {
  readonly socketDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly lsofPath?: string;
  /** A bridge-owned runner ensures this check ends before its bridge exits. */
  readonly runCommand?: RunCommand;
}

const REFUSAL = "Can't verify this session's inbox. Check that the session is still running.";

/** Whether this host has the facilities needed to prove socket ownership. */
export async function socketValidationSupported(opts: SocketValidationOptions = {}): Promise<boolean> {
  if ((opts.platform ?? process.platform) !== "darwin" || process.getuid === undefined) return false;
  try { await access(opts.lsofPath ?? "/usr/sbin/lsof"); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Ownership cannot be established here; listing discovery remains available. */
export class SocketValidationUnsupported extends Error {
  override readonly name = "SocketValidationUnsupported";
}

/** Checks the filesystem, process owner and open socket. Fails closed on unsupported platforms. */
export async function validateSessionSocket(path: string, opts: SocketValidationOptions = {}): Promise<number> {
  if (!(await socketValidationSupported(opts))) throw new SocketValidationUnsupported("Socket ownership checking is unavailable on this platform.");
  const dir = opts.socketDir ?? CLAUDE_SOCKET_DIR;
  const match = /^([1-9][0-9]*)\.sock$/.exec(basename(path));
  if (match?.[1] === undefined || dirname(path) !== dir || path !== join(dir, basename(path))) throw new Error(REFUSAL);
  const pid = Number(match[1]);
  if (!Number.isSafeInteger(pid) || process.getuid === undefined) throw new Error(REFUSAL);
  try {
    const folder = await lstat(dir);
    if (!folder.isDirectory() || folder.isSymbolicLink() || folder.uid !== process.getuid()) throw new Error(REFUSAL);
    const info = await lstat(path);
    if (!info.isSocket() || info.isSymbolicLink() || info.uid !== process.getuid()) throw new Error(REFUSAL);
    const listed = await (opts.runCommand ?? execRunCommand)(opts.lsofPath ?? "/usr/sbin/lsof", ["-U", "-a", "-p", String(pid), "-Fpun"]);
    const lines = listed.split("\n");
    if (!lines.includes(`p${String(pid)}`) || !lines.includes(`u${String(process.getuid())}`) || !lines.includes(`n${path}`)) throw new Error(REFUSAL);
    const after = await lstat(path);
    if (!after.isSocket() || after.uid !== info.uid || after.ino !== info.ino || after.dev !== info.dev) throw new Error(REFUSAL);
    return pid;
  } catch {
    throw new Error(REFUSAL);
  }
}

/** Per live socket, a module load and its monotonic event order identify current reports. */
interface SocketReports {
  instance: string;
  sequence: number;
  readonly seen: Set<string>;
  retired: string | null;
}

/** Reports and ordering are kept only for sockets that can still be validated. */
export class SessionReports {
  readonly #reports = new Map<string, SessionReport>();
  readonly #sockets = new Map<string, SocketReports>();
  readonly #validate: (path: string) => Promise<number>;
  constructor(validate: (path: string) => Promise<number> = validateSessionSocket) { this.#validate = validate; }

  /** Reserves an event before async validation, so an older slow check cannot win a race. */
  #order(event: { socketPath: string; instance: string; sequence: number }): SocketReports | null {
    let state = this.#sockets.get(event.socketPath);
    if (state === undefined) {
      state = { instance: event.instance, sequence: -1, seen: new Set(), retired: null };
      this.#sockets.set(event.socketPath, state);
    }
    if (state.instance !== event.instance) {
      if (state.seen.has(event.instance)) return null;
      state.seen.add(state.instance);
      state.instance = event.instance;
      state.sequence = -1;
    }
    if (event.sequence <= state.sequence) return null;
    state.sequence = event.sequence;
    return state;
  }

  async #validated(event: { socketPath: string; instance: string; sequence: number }): Promise<SocketReports | null> {
    const state = this.#order(event);
    if (state === null) return null;
    try { await this.#validate(event.socketPath); }
    catch (error) {
      if (this.#sockets.get(event.socketPath) === state && state.instance === event.instance && state.sequence === event.sequence) this.forget(event.socketPath);
      throw error;
    }
    return this.#sockets.get(event.socketPath) === state && state.instance === event.instance && state.sequence === event.sequence ? state : null;
  }

  async put(report: SessionReport): Promise<string[]> {
    const state = await this.#validated(report);
    if (state === null) throw new Error(REFUSAL);
    const retired: string[] = [];
    for (const [id, existing] of this.#reports) {
      if (id !== report.sessionId && existing.socketPath === report.socketPath) {
        this.#reports.delete(id); state.retired = id; retired.push(id);
      }
    }
    for (const other of this.#sockets.values()) if (other.retired === report.sessionId) other.retired = null;
    this.#reports.set(report.sessionId, report);
    return retired;
  }

  /** Marks an ending id only if its ordered event still names the current socket generation. */
  async end(event: SessionRetirement): Promise<boolean> {
    const state = await this.#validated(event);
    if (state === null) return false;
    const report = this.#reports.get(event.sessionId);
    if (report !== undefined && report.socketPath !== event.socketPath) return false;
    this.#reports.delete(event.sessionId);
    state.retired = event.sessionId;
    return true;
  }

  /** Records a superseded initial binding that may not yet have reported. */
  retire(sessionId: string, socketPath: string): void {
    this.#reports.delete(sessionId);
    const state = this.#sockets.get(socketPath);
    if (state !== undefined) state.retired = sessionId;
  }
  /** Drops credentials and ordering state after a socket ceases to be verifiable. */
  forget(socketPath: string): void {
    this.#sockets.delete(socketPath);
    for (const [id, report] of this.#reports) if (report.socketPath === socketPath) this.#reports.delete(id);
  }
  /** Prunes vanished sockets; a failed validation cannot leave a permanent retirement. */
  async prune(): Promise<void> {
    await Promise.all([...this.#sockets.keys()].map(async (path) => {
      const state = this.#sockets.get(path);
      try { await this.#validate(path); }
      catch { if (this.#sockets.get(path) === state) this.forget(path); }
    }));
  }
  get(sessionId: string): SessionReport | null { return this.#reports.get(sessionId) ?? null; }
  isRetired(sessionId: string): boolean { return [...this.#sockets.values()].some((state) => state.retired === sessionId); }
}
