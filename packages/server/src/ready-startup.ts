/**
 * Starts the installed bridge for Ready using the same `vox start --no-open` path as the band.
 * The child owns its lifetime and logs bridge events as usual. The startup channel carries only
 * the outcome of opening the listeners. Session discovery and page opening belong to Ready.
 */
import { fork } from "node:child_process";
import { mkdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { bridgeSocketPath } from "@agtvox/contracts";
import { missingVoiceSettings } from "./config.js";
import { readUserEnvFile, resolveSettings, voiceSettingsFrom } from "./env-file.js";
import { isRecord } from "./util/record.js";

/**
 * Why a bridge started now, with this process's environment and the user's settings file, would
 * refuse to run, or null when it has what it needs. The started bridge applies the same rule.
 */
export function readyStartupRefusal(shell: Readonly<Record<string, string | undefined>> = process.env): string | null {
  const missing = missingVoiceSettings(voiceSettingsFrom(resolveSettings(shell, readUserEnvFile().values)));
  return missing.length === 0 ? null : `Set ${missing.join(" and ")} in ~/.agentvox/.env or your shell, then try again.`;
}

/** A restart lock older than this belongs to a caller that died mid-restart and is broken. */
const RESTART_LOCK_STALE_MS = 90_000;
/** How often a waiting caller looks at the lock again. */
const RESTART_LOCK_POLL_MS = 100;

/**
 * Runs `work` while holding the per-port restart lock beside the bridge's socket, so two `ready`
 * callers never both decide to stop the bridge: the second re-checks after the first is done.
 * The lock is a directory, created atomically; one left by a dead caller expires.
 */
export async function withRestartLock<T>(port: number, work: () => Promise<T>, home: string = homedir()): Promise<T> {
  const lock = `${bridgeSocketPath(home, port)}.restart`;
  for (;;) {
    try {
      mkdirSync(lock, { mode: 0o700 });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      try {
        if (Date.now() - statSync(lock).mtimeMs > RESTART_LOCK_STALE_MS) rmSync(lock, { recursive: true, force: true });
      } catch {
        // Released between the two looks; try again.
      }
      await sleep(RESTART_LOCK_POLL_MS);
    }
  }
  try {
    return await work();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

/** The parent waits only for listeners, with no session discovery or browser in the startup path. */
const STARTUP_TIMEOUT_MS = 10_000;

/** Preserves unbound startup even when the caller has already closed the startup channel. */
export const READY_STARTUP_ENV = "VOX_READY_STARTUP";

/** Message exchanged by the installed CLI and its local Ready caller. */
export interface ReadyStartupResult {
  readonly type: "ready-startup";
  /** A user-facing startup refusal, or null once the private socket is listening. */
  readonly refusal: string | null;
}

/**
 * Starts a detached bridge and waits for its startup result. Dropping the channel leaves a
 * listening bridge available to other callers, including a concurrent Ready.
 */
export async function startBridgeForReady(cli: string, port: number, caller: AbortSignal): Promise<string | null> {
  caller.throwIfAborted();
  if (process.platform === "win32") return "Agent Vox ready requires a private socket, which is unavailable on Windows.";
  const signal = AbortSignal.any([caller, AbortSignal.timeout(STARTUP_TIMEOUT_MS)]);
  return new Promise((resolve) => {
    const child = fork(cli, ["start", "--port", String(port), "--no-open"], {
      detached: true,
      execArgv: [],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: { ...process.env, [READY_STARTUP_ENV]: "1", VOX_PORT: String(port) },
    });
    const failed = `Agent Vox did not start on port ${String(port)}. Run vox doctor to check the bridge.`;
    const finish = (refusal: string | null): void => {
      signal.removeEventListener("abort", abandon);
      child.off("disconnect", abandon);
      if (child.connected) child.disconnect();
      child.unref();
      resolve(refusal);
    };
    const abandon = (): void => { finish(failed); };
    child.on("message", (message: unknown) => {
      if (isRecord(message) && message["type"] === "ready-startup" &&
          (message["refusal"] === null || typeof message["refusal"] === "string")) {
        finish(message["refusal"]);
      }
    });
    child.once("error", abandon);
    child.once("disconnect", abandon);
    signal.addEventListener("abort", abandon, { once: true });
  });
}
