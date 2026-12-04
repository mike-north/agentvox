/**
 * Checks liveness for harness-owned processes. A Linux process that already exited may still
 * have a PID until its parent reaps it.
 */
import { readFileSync } from "node:fs";

/** Whether a positive process ID is still running (one owned by another user counts as running). */
export function isRunning(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    if (process.platform === "linux") {
      try {
        const stat = readFileSync(`/proc/${String(pid)}/stat`, "utf8");
        const state = stat.slice(stat.lastIndexOf(") ") + 2, stat.lastIndexOf(") ") + 3);
        if (state === "Z" || state === "X") return false;
      } catch {
        // Process inspection may be restricted even when signal permission confirms liveness.
      }
    }
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
