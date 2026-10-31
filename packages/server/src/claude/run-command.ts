/**
 * Process-execution seam for the Claude Code side of the bridge.
 *
 * Session discovery and interrupt detection shell out to `claude`, `tmux`, `ps` and `agtermctl`.
 * Routing every call through a {@link RunCommand} lets tests inject recorded command output
 * instead of touching the real machine (or sending real keystrokes).
 */
import { execFile } from "node:child_process";

/**
 * Runs `file` with `args` (no shell) and resolves with its stdout.
 * Rejects when the binary is missing, exits non-zero, or exceeds the timeout; callers decide
 * whether that failure is fatal or just means "capability unavailable".
 */
export type RunCommand = (file: string, args: readonly string[]) => Promise<string>;

/** Upper bound for any single external command; these are all quick local queries. */
export const COMMAND_TIMEOUT_MS = 10_000;

/** Production {@link RunCommand} backed by `node:child_process` `execFile`. */
export const execRunCommand: RunCommand = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      { timeout: COMMAND_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, encoding: "utf8" },
      (error, stdout) => {
        if (error) reject(new Error(`${file} failed: ${error.message}`, { cause: error }));
        else resolve(stdout);
      },
    );
  });
