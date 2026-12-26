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

/** A session's inbox is missing or failed the host's ownership checks. */
export class InboxVerificationError extends Error {
  override readonly name = "InboxVerificationError";

  constructor() { super(REFUSAL); }
}

/** Checks the filesystem, process owner and open socket. Fails closed on unsupported platforms. */
export async function validateSessionSocket(path: string, opts: SocketValidationOptions = {}): Promise<number> {
  if (!(await socketValidationSupported(opts))) throw new SocketValidationUnsupported("Socket ownership checking is unavailable on this platform.");
  const dir = opts.socketDir ?? CLAUDE_SOCKET_DIR;
  const match = /^([1-9][0-9]*)\.sock$/.exec(basename(path));
  if (match?.[1] === undefined || dirname(path) !== dir || path !== join(dir, basename(path))) throw new InboxVerificationError();
  const pid = Number(match[1]);
  if (!Number.isSafeInteger(pid) || process.getuid === undefined) throw new InboxVerificationError();
  try {
    const folder = await lstat(dir);
    if (!folder.isDirectory() || folder.isSymbolicLink() || folder.uid !== process.getuid()) throw new InboxVerificationError();
    const info = await lstat(path);
    if (!info.isSocket() || info.isSymbolicLink() || info.uid !== process.getuid()) throw new InboxVerificationError();
    const listed = await (opts.runCommand ?? execRunCommand)(opts.lsofPath ?? "/usr/sbin/lsof", ["-U", "-a", "-p", String(pid), "-Fpun"]);
    const lines = listed.split("\n");
    if (!lines.includes(`p${String(pid)}`) || !lines.includes(`u${String(process.getuid())}`) || !lines.includes(`n${path}`)) throw new InboxVerificationError();
    const after = await lstat(path);
    if (!after.isSocket() || after.uid !== info.uid || after.ino !== info.ino || after.dev !== info.dev) throw new InboxVerificationError();
    return pid;
  } catch {
    throw new InboxVerificationError();
  }
}

/** Per live socket, a persistent monotonic event order identifies current reports. */
interface SocketReports {
  sequence: number;
  retired: string | null;
}

/**
 * How many sockets without a current report keep their event order. The order exists to refuse an
 * event that arrives late, so only recently ended sessions need it; the bound keeps a bridge that
 * runs for weeks from remembering every session it ever saw.
 */
export const MAX_IDLE_SOCKETS = 256;

/**
 * Reports require a valid socket. A socket's event order survives failed checks, and is forgotten
 * only once it is among the longest idle beyond {@link MAX_IDLE_SOCKETS}.
 */
export class SessionReports {
  readonly #reports = new Map<string, SessionReport>();
  readonly #sockets = new Map<string, SocketReports>();
  /** A report's session generation is independent of counters from its different sockets. */
  readonly #generations = new Map<string, symbol>();
  readonly #pending = new Map<string, { readonly generation: symbol; readonly socketPath: string }>();
  readonly #validate: (path: string) => Promise<number>;
  constructor(validate: (path: string) => Promise<number> = validateSessionSocket) { this.#validate = validate; }

  /** Reserves an event before async validation, so an older slow check cannot win a race. */
  #order(event: { socketPath: string; sequence: number }): SocketReports | null {
    let state = this.#sockets.get(event.socketPath);
    if (state === undefined) {
      state = { sequence: -1, retired: null };
      this.#sockets.set(event.socketPath, state);
    }
    if (event.sequence <= state.sequence) return null;
    state.sequence = event.sequence;
    return state;
  }

  async #validated(event: { socketPath: string; sequence: number }, reserved?: () => void): Promise<SocketReports | null> {
    const state = this.#order(event);
    if (state === null) return null;
    reserved?.();
    try { await this.#validate(event.socketPath); }
    catch (error) {
      if (this.#sockets.get(event.socketPath) === state && state.sequence === event.sequence) this.dropReports(event.socketPath);
      throw error;
    }
    return this.#sockets.get(event.socketPath) === state && state.sequence === event.sequence ? state : null;
  }

  async put(report: SessionReport): Promise<string[]> {
    const reservation: { generation: symbol | null } = { generation: null };
    try {
      const state = await this.#validated(report, () => {
        reservation.generation = Symbol("session report");
        this.#generations.set(report.sessionId, reservation.generation);
        this.#pending.set(report.sessionId, { generation: reservation.generation, socketPath: report.socketPath });
      });
      const generation = reservation.generation;
      if (state === null || generation === null || this.#generations.get(report.sessionId) !== generation) throw new Error(REFUSAL);
      const retired: string[] = [];
      for (const [id, existing] of this.#reports) {
        if (id !== report.sessionId && existing.socketPath === report.socketPath) {
          this.#reports.delete(id);
          this.#invalidateGeneration(id, existing.socketPath);
          state.retired = id;
          retired.push(id);
        }
      }
      for (const other of this.#sockets.values()) if (other.retired === report.sessionId) other.retired = null;
      this.#reports.set(report.sessionId, report);
      return retired;
    } finally {
      const generation = reservation.generation;
      if (generation !== null && this.#pending.get(report.sessionId)?.generation === generation) {
        this.#pending.delete(report.sessionId);
        if (!this.#reports.has(report.sessionId)) this.#generations.delete(report.sessionId);
      }
    }
  }

  /** Invalidate a socket's selection without cancelling a newer report on another socket. */
  #invalidateGeneration(sessionId: string, socketPath: string): void {
    const pending = this.#pending.get(sessionId);
    if (pending === undefined || pending.socketPath === socketPath) this.#generations.delete(sessionId);
  }

  /** Marks an ending id only if its ordered event still names the current socket generation. */
  async end(event: SessionRetirement): Promise<boolean> {
    const state = await this.#validated(event);
    if (state === null) return false;
    const report = this.#reports.get(event.sessionId);
    if (report !== undefined && report.socketPath !== event.socketPath) return false;
    this.#reports.delete(event.sessionId);
    this.#invalidateGeneration(event.sessionId, event.socketPath);
    state.retired = event.sessionId;
    // Kept in the order sessions ended, which is the order `prune` forgets them in.
    this.#sockets.delete(event.socketPath);
    this.#sockets.set(event.socketPath, state);
    return true;
  }

  /** Records a superseded initial binding that may not yet have reported. */
  retire(sessionId: string, socketPath: string): void {
    const report = this.#reports.get(sessionId);
    if (report !== undefined && report.socketPath !== socketPath) return;
    this.#reports.delete(sessionId);
    this.#invalidateGeneration(sessionId, socketPath);
    const state = this.#sockets.get(socketPath);
    if (state !== undefined) state.retired = sessionId;
  }
  /** Removes unverified credentials while retaining the ordering and retirement high-water mark. */
  dropReports(socketPath: string): void {
    for (const [id, report] of this.#reports) if (report.socketPath === socketPath) {
      this.#reports.delete(id);
      this.#invalidateGeneration(id, socketPath);
    }
  }
  /**
   * Rechecks the sockets that hold a report and discards credentials when ownership can no longer be
   * established. Of the others, which have no credential to discard and are not checked, the longest idle
   * beyond {@link MAX_IDLE_SOCKETS} are forgotten.
   */
  async prune(): Promise<void> {
    const reported = new Set([...this.#reports.values()].map((report) => report.socketPath));
    const pending = new Set([...this.#pending.values()].map(({ socketPath }) => socketPath));
    const idle = [...this.#sockets.keys()].filter((path) => !reported.has(path) && !pending.has(path));
    for (const path of idle.slice(0, Math.max(0, idle.length - MAX_IDLE_SOCKETS))) this.#sockets.delete(path);
    await Promise.all([...reported].map(async (path) => {
      const state = this.#sockets.get(path);
      const sequence = state?.sequence;
      try { await this.#validate(path); }
      catch { if (this.#sockets.get(path) === state && state?.sequence === sequence) this.dropReports(path); }
    }));
  }
  /** The current socket revision, used to keep a late failed check from discarding newer reports. */
  sequence(socketPath: string): number | null { return this.#sockets.get(socketPath)?.sequence ?? null; }
  /** Captures the current selection; a later report reservation invalidates it immediately. */
  generation(sessionId: string): symbol | null { return this.#generations.get(sessionId) ?? null; }
  /** A selection is current only while its exact report and generation remain in force. */
  isCurrent(report: SessionReport, generation: symbol | null): boolean {
    return generation !== null && this.#generations.get(report.sessionId) === generation &&
      this.#reports.get(report.sessionId) === report && !this.isRetired(report.sessionId) && !this.#pending.has(report.sessionId);
  }
  get(sessionId: string): SessionReport | null { return this.#reports.get(sessionId) ?? null; }
  isRetired(sessionId: string): boolean { return [...this.#sockets.values()].some((state) => state.retired === sessionId); }
}
