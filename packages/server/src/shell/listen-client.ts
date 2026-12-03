/**
 * Shared listen transport and outcomes for the CLI and MCP. Check the lease before exposing
 * the request to an agent. The queue retains the request until say completes the turn.
 */
import { listenResultSchema } from "@agtvox/contracts";
import type { z } from "zod";
import { socketFetch } from "../socket-http.js";

export type ListenResult = z.infer<typeof listenResultSchema>;
export type ListenRequest = Extract<ListenResult, { outcome: "request" }>;

export function shellPost(port: number, path: string, body: object, signal: AbortSignal, fetchImpl = socketFetch(port)): Promise<Response> {
  return fetchImpl(`http://127.0.0.1:${String(port)}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
}

export async function bridgeReady(port: number, fetchImpl = socketFetch(port)): Promise<boolean> {
  try {
    return (await fetchImpl(`http://127.0.0.1:${String(port)}/api/health`, { signal: AbortSignal.timeout(500) })).ok;
  } catch { return false; }
}

export async function listenRequest(
  port: number, sessionId: string, timeout: number, claimId: string, signal: AbortSignal, fetchImpl = socketFetch(port),
): Promise<ListenResult> {
  const transportFailure = (): ListenResult => {
    const reason: unknown = signal.reason;
    return { outcome: signal.aborted && !(reason instanceof DOMException && reason.name === "TimeoutError") ? "cancelled" : "bridge-unavailable" };
  };
  try {
    const response = await shellPost(port, "/api/tools/listen", { sessionId, timeout, claimId }, signal, fetchImpl);
    if (!response.ok && response.status !== 409) throw new Error("listen failed (HTTP " + String(response.status) + ")");
    const result = listenResultSchema.parse(await response.json());
    if (result.outcome === "wrong-session" && !await bridgeReady(port, fetchImpl)) return { outcome: "bridge-unavailable" };
    if (result.outcome !== "request") return result;
    const check = await shellPost(port, "/api/tools/listen/validate", { sessionId, deliveryId: result.deliveryId },
      AbortSignal.any([signal, AbortSignal.timeout(2000)]), fetchImpl);
    if (signal.aborted) return transportFailure();
    if (check.status === 409) return { outcome: "wrong-session" };
    if (check.status === 410) return { outcome: "delivery-expired" };
    if (!check.ok) throw new Error("listen validation failed (HTTP " + String(check.status) + ")");
    return Date.now() >= result.expiresAt ? { outcome: "delivery-expired" } : result;
  } catch (err) {
    if (signal.aborted || err instanceof TypeError || (err instanceof DOMException && err.name === "TimeoutError")) return transportFailure();
    throw err;
  }
}
