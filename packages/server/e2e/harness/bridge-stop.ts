/**
 * Stops the run's bridge the way `vox stop` does: the checkout's own stop command, run in-process,
 * through the bridge's private socket in the run's home.
 *
 * The run's bridge lives in the runner's process, so it cannot be stopped by the shipped `vox
 * stop`, which waits for the process that accepted the stop to exit. Here that process's
 * liveness, and its socket's, is the bridge's own close: the command's request, the bridge's
 * answer (and what it says the caller may not have heard), its output and exit status are all the
 * checkout's, and only "is it gone yet" is answered by the bridge object. It never reaches the
 * user's home or port 7331.
 *
 * @see ../../src/stop-command.ts
 */
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { socketFetch } from "../../src/socket-http.js";
import type { stopBridge as StopBridge } from "../../src/stop-command.js";
import type { RunningBridge } from "./bridge.js";
import type { CommandOutcome } from "./system.js";

/** Runs the checkout's `vox stop` (`--hang-up` when `hangUp`) against the run's bridge. */
export async function stopRunBridge(checkout: string, bridge: RunningBridge, home: string, hangUp: boolean): Promise<CommandOutcome> {
  const { stopBridge } = (await import(pathToFileURL(join(checkout, "packages/server/src/stop-command.ts")).href)) as { stopBridge: typeof StopBridge };
  return stopBridge(bridge.port, hangUp, {
    fetchImpl: socketFetch(bridge.port, home),
    isListening: () => Promise.resolve(!bridge.closed),
    isRunning: () => !bridge.closed,
    // No agent-tool environment: a refused connection is never read as a sandbox's doing.
    env: {},
  });
}
