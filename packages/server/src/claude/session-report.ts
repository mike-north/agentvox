/**
 * Private reports of interactive Claude Code sessions and the inboxes they own.
 * Reports are transient, contain credentials, and are never part of published bridge state.
 * A socket must be independently verified each time it is used; a prior report is not proof
 * that a process still owns the same filesystem entry.
 */
import { lstat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { CLAUDE_SOCKET_DIR } from "../config.js";
import { execRunCommand, type RunCommand } from "./run-command.js";

import type { SessionReport } from "@agtvox/contracts";

/** A socket folder override is used by isolated tests; production uses Claude's fixed folder. */
export interface SocketValidationOptions {
  readonly socketDir?: string;
  /** A bridge-owned runner ensures this check ends before its bridge exits. */
  readonly runCommand?: RunCommand;
}

const REFUSAL = "Can't verify this session's inbox. Check that the session is still running.";

/** Checks the filesystem, process owner and open socket. Fails closed on unsupported platforms. */
export async function validateSessionSocket(path: string, opts: SocketValidationOptions = {}): Promise<number> {
  const dir = opts.socketDir ?? CLAUDE_SOCKET_DIR;
  const match = /^([1-9][0-9]*)\.sock$/.exec(basename(path));
  if (match?.[1] === undefined || dirname(path) !== dir || path !== join(dir, basename(path))) throw new Error(REFUSAL);
  const pid = Number(match[1]);
  if (!Number.isSafeInteger(pid) || process.platform !== "darwin" || process.getuid === undefined) throw new Error(REFUSAL);
  try {
    const folder = await lstat(dir);
    if (!folder.isDirectory() || folder.isSymbolicLink() || folder.uid !== process.getuid()) throw new Error(REFUSAL);
    const info = await lstat(path);
    if (!info.isSocket() || info.isSymbolicLink() || info.uid !== process.getuid()) throw new Error(REFUSAL);
    const listed = await (opts.runCommand ?? execRunCommand)("/usr/sbin/lsof", ["-U", "-a", "-p", String(pid), "-Fpun"]);
    const lines = listed.split("\n");
    if (!lines.includes(`p${String(pid)}`) || !lines.includes(`u${String(process.getuid())}`) || !lines.includes(`n${path}`)) throw new Error(REFUSAL);
    const after = await lstat(path);
    if (!after.isSocket() || after.uid !== info.uid || after.ino !== info.ino || after.dev !== info.dev) throw new Error(REFUSAL);
    return pid;
  } catch {
    throw new Error(REFUSAL);
  }
}

/** Keeps only the latest reported conversation for a socket and the latest socket for an id. */
export class SessionReports {
  readonly #reports = new Map<string, SessionReport>();
  /** A cleared conversation must not be resurrected by a delayed report. */
  readonly #retired = new Set<string>();
  readonly #validate: (path: string) => Promise<number>;
  constructor(validate: (path: string) => Promise<number> = validateSessionSocket) { this.#validate = validate; }
  async put(report: SessionReport): Promise<string[]> {
    await this.#validate(report.socketPath);
    if (this.#retired.has(report.sessionId)) throw new Error(REFUSAL);
    const retired: string[] = [];
    for (const [id, existing] of this.#reports) {
      if (id !== report.sessionId && existing.socketPath === report.socketPath) { this.retire(id); retired.push(id); }
    }
    this.#reports.set(report.sessionId, report);
    return retired;
  }
  /** A conversation superseded on its socket cannot be revived by a late report. */
  retire(sessionId: string): void { this.#reports.delete(sessionId); this.#retired.add(sessionId); }
  get(sessionId: string): SessionReport | null { return this.#reports.get(sessionId) ?? null; }
  isRetired(sessionId: string): boolean { return this.#retired.has(sessionId); }
}
