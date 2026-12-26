/**
 * Sends a person's hang-up through the launcher command on the private socket. The bridge
 * owns media teardown and rejoin revocation. This client reports only the bridge's answer
 * or the absence of confirmation.
 */
import { randomUUID } from "node:crypto";
import { bridgeEnvelopeSchema } from "@agtvox/contracts";
import type { CommandEnvelope, SurfaceIdentity } from "@agtvox/contracts";
import { bridgeNotRunningMessage, isConnectionFailure } from "./bridge-port.js";
import { SURFACE_COMMANDS_PATH } from "./http/commands-api.js";
import { socketFetch } from "./socket-http.js";

/** Leaves room for the bridge to close the provider session before confirming the ending. */
const HANG_UP_TIMEOUT_MS = 20_000;

/** Acknowledges an already idle bridge as well as one whose call just ended. */
export async function hangUpCall(port: number): Promise<{ readonly ok: boolean; readonly message: string }> {
  const surface: SurfaceIdentity = { host: "cli", role: "launcher", id: `hang-up-${randomUUID()}` };
  const command: CommandEnvelope = { type: "command", id: "hang-up", name: "call.hangUp", args: {} };
  try {
    const response = await socketFetch(port)(`http://127.0.0.1:${String(port)}${SURFACE_COMMANDS_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ surface, command }),
      signal: AbortSignal.timeout(HANG_UP_TIMEOUT_MS),
    });
    if (!response.ok) return { ok: false, message: `Agent Vox refused the request (HTTP ${String(response.status)}).` };
    const parsed = bridgeEnvelopeSchema.safeParse(await response.json());
    if (parsed.success && parsed.data.type === "ack") return { ok: true, message: "Call ended." };
    if (parsed.success && parsed.data.type === "rejected") return { ok: false, message: parsed.data.message };
    return { ok: false, message: "Agent Vox returned an invalid answer." };
  } catch (error) {
    return {
      ok: false,
      message: isConnectionFailure(error) ? bridgeNotRunningMessage(port) : "Agent Vox did not confirm the hang-up.",
    };
  }
}
