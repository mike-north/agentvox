/**
 * Where a `vox` client finds the local bridge, and what it says when nothing listens there.
 *
 * Shared by the Node programs that call a running bridge (the stdio MCP server and `vox link`), so
 * they read `VOX_PORT` the same way and name the port in the same words. `bin/vox` repeats both
 * rules in bash for `vox say`, which runs without Node. It loads nothing heavy, so a command can
 * import it without paying for the MCP SDK.
 */
import { DEFAULT_PORT } from "./config.js";

/**
 * The bridge's port from `VOX_PORT`: a whole number from 1 to 65535, else the default port, as
 * `bin/vox` falls back for `vox say`.
 */
export function bridgePortFromEnv(env: NodeJS.ProcessEnv): number {
  const parsed = Number.parseInt(env["VOX_PORT"] ?? "", 10);
  return Number.isInteger(parsed) && parsed > 0 && parsed < 65536 ? parsed : DEFAULT_PORT;
}

/**
 * What a client says when nothing is listening on `port`. The `say` tool returns it without
 * `isError` (Claude just carries on) and `vox say` prints the same text (MCP and CLI parity);
 * `vox link` reports it as its error.
 */
export function bridgeNotRunningMessage(port: number): string {
  return `voice bridge is not running on port ${String(port)}; start it with /vox:voice`;
}

/**
 * True when a `fetch` rejection means the bridge could not be reached at all. Node's fetch
 * (undici) reports every network-level failure, including ECONNREFUSED, as `TypeError: fetch failed`.
 */
export function isConnectionFailure(err: unknown): boolean {
  return err instanceof TypeError && err.message === "fetch failed";
}
