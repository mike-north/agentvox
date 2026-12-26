/**
 * Where a `vox` client finds the local bridge, and what it says when nothing listens there.
 *
 * Shared by the Node programs that call a running bridge (the stdio MCP server and `vox link`), so
 * they read `VOX_PORT` the same way and name the port in the same words. `bin/vox` implements the
 * port rule in bash and uses generated messages so `vox say` runs without Node. It loads nothing heavy, so a command can
 * import it without paying for the MCP SDK.
 */
import { DEFAULT_PORT } from "./config.js";

/** A value made only of decimal digits; no sign, space, or trailing text. */
export const PORT_DIGITS = /^[0-9]+$/;

/** Largest port representable by the transport. */
export const MAX_BRIDGE_PORT = 65535;

/** Deadline for a local say request on both the MCP and CLI paths. */
export const SAY_REQUEST_TIMEOUT_SECONDS = 5;

/** The shared result when the local bridge misses the request deadline. */
export const SAY_REQUEST_TIMEOUT_MESSAGE = "Agent Vox did not respond in time";

/** The refusal for a `VOX_PORT` that is not only digits. */
export const NOT_DIGITS_MESSAGE =
  `VOX_PORT has characters other than digits. Use a whole number from 1 to ${String(MAX_BRIDGE_PORT)}, or unset it to use ${String(DEFAULT_PORT)}.`;

/** The refusal for a `VOX_PORT` that is set to the empty string: set but not a port, unlike unset. */
export const EMPTY_MESSAGE = `VOX_PORT is empty. Use a whole number from 1 to ${String(MAX_BRIDGE_PORT)}, or unset it to use ${String(DEFAULT_PORT)}.`;

/** The refusal for a `VOX_PORT` of digits that is not from 1 to 65535. */
export const OUT_OF_RANGE_MESSAGE =
  `VOX_PORT is outside 1 to ${String(MAX_BRIDGE_PORT)}. Use a whole number from 1 to ${String(MAX_BRIDGE_PORT)}, or unset it to use ${String(DEFAULT_PORT)}.`;

/** What reading `VOX_PORT` gave: the port, or the refusal that says what is wrong with the value. */
export type PortSetting = { readonly ok: true; readonly port: number } | { readonly ok: false; readonly message: string };

/**
 * Reads a `VOX_PORT` value. Only an unset variable is the default port; an empty one is set but names no port, so it is refused. A value made entirely of decimal
 * digits, from 1 to 65535 (leading zeros read as decimal), names that port. Anything else is
 * refused with a message that says what is wrong with it, because falling back to the default would
 * send a reply meant for another bridge into the default one, which may be carrying a live call.
 * `bin/vox` and the plugin's `start-bridge.sh` apply the same rule and print the same messages, so
 * every surface agrees on which port a value names and none lets a value such as
 * `7331@host:9/x` steer a request elsewhere.
 */
export function parseBridgePort(raw: string | undefined): PortSetting {
  if (raw === undefined) return { ok: true, port: DEFAULT_PORT };
  if (raw === "") return { ok: false, message: EMPTY_MESSAGE };
  if (!PORT_DIGITS.test(raw)) return { ok: false, message: NOT_DIGITS_MESSAGE };
  const significant = raw.replace(/^0+/, "");
  if (significant === "" || significant.length > String(MAX_BRIDGE_PORT).length || Number(significant) > MAX_BRIDGE_PORT) {
    return { ok: false, message: OUT_OF_RANGE_MESSAGE };
  }
  return { ok: true, port: Number(significant) };
}

/** A `VOX_PORT` that is set and not a port; the message says what is wrong with it. */
export class InvalidPortError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidPortError";
  }
}

/** The bridge's port from `VOX_PORT` ({@link parseBridgePort}); throws {@link InvalidPortError} when it is refused. */
export function bridgePortFromEnv(env: NodeJS.ProcessEnv): number {
  const setting = parseBridgePort(env["VOX_PORT"]);
  if (!setting.ok) throw new InvalidPortError(setting.message);
  return setting.port;
}

/**
 * What a client says when nothing is listening on `port`. The `say` tool returns it without
 * `isError` (Claude just carries on) and `vox say` prints the same text (MCP and CLI parity);
 * `vox link` reports it as its error.
 */
export function bridgeNotRunningMessage(port: number, shellReply = false): string {
  if (shellReply) {
    return `Agent Vox is not running on port ${String(port)}. Give the reply in the terminal and keep it pending. If the session returns, retry the same request ID and saved reply. See steps 5 and 6 of the voice-shell-session skill.`;
  }
  return `Agent Vox is not running on port ${String(port)}; start it with /agentvox:vox`;
}

/**
 * True when a `fetch` rejection means the bridge could not be reached at all. Node's fetch
 * (undici) reports every network-level failure, including ECONNREFUSED, as `TypeError: fetch failed`.
 */
export function isConnectionFailure(err: unknown): boolean {
  return err instanceof TypeError && err.message === "fetch failed";
}
