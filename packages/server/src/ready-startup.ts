/**
 * Starts the installed bridge for Ready using the same `vox start --no-open` path as the band.
 * The child owns its lifetime and logs bridge events as usual. The startup channel carries only
 * the outcome of opening the listeners. Session discovery and page opening belong to Ready.
 */
import { fork } from "node:child_process";
import { isRecord } from "./util/record.js";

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
