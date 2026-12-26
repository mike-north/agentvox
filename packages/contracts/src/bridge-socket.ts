/**
 * Where a running bridge's private socket lives: the address terminal callers (the plugin's hooks,
 * `vox`, the MCP server) and the bridge agree on, so neither side spells the path on its own.
 *
 * The socket sits in `~/.agentvox/run/`, a directory only the user can enter, so reaching it proves
 * to the caller that it is the user's own bridge, and to the bridge that the caller runs as the
 * user. It is named after the TCP port the run's page is served on, so `VOX_PORT` selects one
 * bridge on either transport. The path is POSIX: Windows is not supported.
 *
 * This module only names the path. Checking the directory, the path's length and a stale file is
 * the bridge's job at start-up.
 *
 * @see ../../../docs/superpowers/specs/2026-11-09-local-trust.md (Part 1, "Files and permissions")
 */

/** The bridge's per-user state directory, relative to the user's home. @public */
export const BRIDGE_STATE_DIR = ".agentvox";

/** The directory of running bridges' sockets, relative to the user's home. @public */
export const BRIDGE_RUN_DIR = `${BRIDGE_STATE_DIR}/run`;

/**
 * The private socket of the bridge whose page is served on `port`, under the home directory
 * `home`: `<home>/.agentvox/run/<port>.sock`. `port` must be a TCP port number, 1 to 65535, so it
 * cannot change the path's shape; anything else throws a `RangeError`. A trailing slash on `home`
 * is dropped.
 *
 * @public
 */
export function bridgeSocketPath(home: string, port: number): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError(`bridgeSocketPath: ${String(port)} is not a TCP port`);
  }
  return `${home.replace(/\/+$/, "")}/${BRIDGE_RUN_DIR}/${String(port)}.sock`;
}
