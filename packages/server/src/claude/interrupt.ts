/**
 * Interrupting a Claude Code session by sending Escape to the terminal it runs in.
 *
 * The inbox socket can only queue a message; it cannot cancel a running turn. When the session
 * lives in a terminal multiplexer we control (tmux or agterm) a literal Escape keystroke does
 * what the user would do by hand. This module detects which mechanism (if any) reaches a given
 * Claude Code process and uses it. Detection never throws: "cannot interrupt" is a normal
 * outcome, reported as `{ kind: "none" }`.
 */
import type { InterruptCapability } from "../core/contracts.js";
import { execRunCommand, type RunCommand } from "./run-command.js";

/** Options shared by detection and use; both accept a fake command runner for tests. */
export interface InterruptOptions {
  readonly runCommand?: RunCommand;
}

/** Extra options for {@link detectInterruptCapability}. */
export interface DetectOptions extends InterruptOptions {
  /**
   * Environment of a process launched from inside the target session (the `/voice` path). Used
   * only as a hint when the process table does not reveal the hosting terminal.
   */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** Guard against a corrupt process table producing an endless ancestry walk. */
const MAX_ANCESTRY_DEPTH = 64;

/** The ESC control character, the keystroke Claude Code treats as "interrupt". */
const ESCAPE = "\u001b";

const AGTERM_SESSION_ENV = /(?:^|\s)AGTERM_SESSION_ID=([0-9A-Fa-f-]{8,})/;

/**
 * Parses `tmux list-panes -a -F '#{pane_id} #{pane_pid}'` output into a pane_pid -> pane_id map.
 * Malformed lines are skipped.
 */
export function parseTmuxPanes(output: string): Map<number, string> {
  const panes = new Map<number, string>();
  for (const line of output.split("\n")) {
    const match = /^(%\d+)\s+(\d+)$/.exec(line.trim());
    if (match?.[1] !== undefined && match[2] !== undefined) panes.set(Number(match[2]), match[1]);
  }
  return panes;
}

/** Parses `ps -o ppid= -p <pid>` output; returns null for empty/non-numeric output. */
export function parsePpid(output: string): number | null {
  const trimmed = output.trim();
  return /^\d+$/.test(trimmed) ? Number(trimmed) : null;
}

/** Extracts the agterm session id from `ps eww` output (the process environment is appended). */
export function parseAgtermSessionId(psOutput: string): string | null {
  return AGTERM_SESSION_ENV.exec(psOutput)?.[1] ?? null;
}

/** Returns `pid` followed by its ancestors (nearest first), stopping at init, a cycle, or a lookup failure. */
async function ancestry(pid: number, run: RunCommand): Promise<number[]> {
  const chain: number[] = [];
  let current: number | null = pid;
  while (current !== null && current > 1 && chain.length < MAX_ANCESTRY_DEPTH && !chain.includes(current)) {
    chain.push(current);
    try {
      current = parsePpid(await run("ps", ["-o", "ppid=", "-p", String(current)]));
    } catch {
      break; // the process vanished mid-walk; the ancestors gathered so far still count
    }
  }
  return chain;
}

async function detectTmux(pid: number, run: RunCommand): Promise<InterruptCapability | null> {
  const panes = parseTmuxPanes(await run("tmux", ["list-panes", "-a", "-F", "#{pane_id} #{pane_pid}"]));
  if (panes.size === 0) return null;
  for (const candidate of await ancestry(pid, run)) {
    const paneId = panes.get(candidate);
    if (paneId !== undefined) return { kind: "tmux", paneId };
  }
  return null;
}

/** True when agterm is running and its tree contains a session with this id. */
async function agtermKnowsSession(sessionId: string, run: RunCommand): Promise<boolean> {
  const tree = await run("agtermctl", ["tree", "--json"]);
  return tree.includes(`"${sessionId}"`);
}

async function detectAgterm(
  pid: number,
  run: RunCommand,
  env: DetectOptions["env"],
): Promise<InterruptCapability | null> {
  let sessionId: string | null = null;
  // `ps eww` appends the process environment, which carries AGTERM_SESSION_ID for any process
  // started inside an agterm session (`agtermctl tree` exposes cwd but not pids).
  const fromProcess = parseAgtermSessionId(await run("ps", ["eww", "-o", "command=", "-p", String(pid)]));
  sessionId = fromProcess ?? env?.["AGTERM_SESSION_ID"] ?? null;
  if (sessionId === null || sessionId === "") return null;
  return (await agtermKnowsSession(sessionId, run)) ? { kind: "agterm", sessionId } : null;
}

/** Runs a detector, converting any failure (missing binary, no server, bad output) to "no". */
async function attempt(detector: () => Promise<InterruptCapability | null>): Promise<InterruptCapability | null> {
  try {
    return await detector();
  } catch {
    return null;
  }
}

/**
 * Finds a way to send Escape to the terminal hosting the Claude Code process `pid`.
 * Tries tmux (pane ancestry), then agterm (session id from the process environment), and falls
 * back to `{ kind: "none" }`. Never throws.
 */
export async function detectInterruptCapability(pid: number, opts: DetectOptions = {}): Promise<InterruptCapability> {
  const run = opts.runCommand ?? execRunCommand;
  const tmux = await attempt(() => detectTmux(pid, run));
  if (tmux) return tmux;
  const agterm = await attempt(() => detectAgterm(pid, run, opts.env));
  return agterm ?? { kind: "none" };
}

/**
 * Sends a single Escape keystroke to the terminal described by `cap`.
 * Resolves true on success, false when there is no capability or the command failed.
 */
export async function sendEscape(cap: InterruptCapability, opts: InterruptOptions = {}): Promise<boolean> {
  const run = opts.runCommand ?? execRunCommand;
  try {
    switch (cap.kind) {
      case "tmux":
        await run("tmux", ["send-keys", "-t", cap.paneId, "Escape"]);
        return true;
      case "agterm":
        await run("agtermctl", ["session", "type", "--target", cap.sessionId, ESCAPE]);
        return true;
      case "none":
        return false;
    }
  } catch {
    return false;
  }
}
