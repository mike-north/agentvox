/**
 * Shared CLI and MCP client for the private ring capability. Its session identity comes from
 * the caller's environment. Only the bridge chooses whether it can ring for that session.
 */
import { ringRequestSchema, ringResultSchema } from "@agtvox/contracts";
import { bridgeNotRunningMessage, isConnectionFailure } from "./bridge-port.js";
import { socketFetch } from "./socket-http.js";

/** The only terminal route that requests a ring without placing a media offer. */
export const RING_PATH = "/api/tools/ring";

/** Requests a ring on the running bridge and returns its user-facing answer. */
export async function requestRing(port: number, sessionId: string | null, fetchImpl: typeof fetch = socketFetch(port)): Promise<{ ok: boolean; message: string }> {
  const input = ringRequestSchema.safeParse({ sessionId });
  if (!input.success) return { ok: false, message: "Can't ring: this host did not identify the invoking session." };
  try {
    const response = await fetchImpl(`http://127.0.0.1:${String(port)}${RING_PATH}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input.data),
      signal: AbortSignal.timeout(15_000),
    });
    const result = ringResultSchema.safeParse(await response.json());
    if (result.success) return result.data;
  } catch (error) {
    if (isConnectionFailure(error)) {
      const message = process.env["SANDBOX_RUNTIME"] === "1"
        ? `Can't reach Agent Vox on port ${String(port)}. Claude Code's sandbox can block the private socket even while the bridge is running. Use the ring tool or configure the sandbox exclusion for vox ring.`
        : bridgeNotRunningMessage(port, false);
      return { ok: false, message };
    }
  }
  return { ok: false, message: "Can't ring: Agent Vox did not return a ring result." };
}
