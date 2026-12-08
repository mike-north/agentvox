/**
 * Checks whether the process that accepted a stop is still executing. An exited process can
 * retain its PID until reaped, and a subsequent process can reuse the PID.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/** Sends the accepting process's start identity without changing the stop response body. */
export const BRIDGE_PROCESS_START_HEADER = "x-agentvox-process-start";

interface ProcessState {
  readonly state: string;
  readonly identity?: string;
}

/** Reads process state and start identity from the same OS snapshot. */
export function readProcess(pid: number): ProcessState | undefined {
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${String(pid)}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(") ") + 2).trim().split(/\s+/);
      const [state] = fields;
      const start = fields[19]; // starttime (field 22) is measured in ticks since boot.
      if (state !== undefined && start !== undefined) return { state, identity: start };
    } else if (process.platform === "darwin") {
      const output = execFileSync("/bin/ps", ["-p", String(pid), "-o", "state=", "-o", "lstart="], {
        encoding: "utf8", env: { LC_ALL: "C", TZ: "UTC" }, timeout: 500, stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      const match = /^(\S+)(?:\s+(.+))?$/.exec(output);
      if (match?.[1] !== undefined) {
        return match[2] === undefined ? { state: match[1] } : { state: match[1], identity: match[2] };
      }
    }
  } catch {
    // Restricted inspection can still leave a PID check available.
  }
  return undefined;
}

/** Whether a PID still belongs to a running process with the expected start identity, if known. */
export function isRunning(pid: number, identity?: string, inspect = readProcess): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  const current = inspect(pid);
  if (current === undefined) return true;
  if (current.state.startsWith("Z") || current.state === "X") return false;
  return identity === undefined || current.identity === undefined || current.identity === identity;
}
