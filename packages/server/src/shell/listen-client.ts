/**
 * Shared listen transport and outcomes for the CLI and MCP. Delivery commits separately so each
 * caller can acknowledge at its own output boundary.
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
  let response: Response;
  try {
    response = await shellPost(port, "/api/tools/listen", { sessionId, timeout, claimId }, signal, fetchImpl);
  } catch {
    const reason: unknown = signal.reason;
    return { outcome: signal.aborted && !(reason instanceof DOMException && reason.name === "TimeoutError") ? "cancelled" : "bridge-unavailable" };
  }
  if (response.status === 409) {
    return { outcome: await bridgeReady(port, fetchImpl) ? "wrong-session" : "bridge-unavailable" };
  }
  if (!response.ok) throw new Error(`listen failed (HTTP ${String(response.status)})`);
  return listenResultSchema.parse(await response.json());
}

export async function receiveRequest(
  port: number, sessionId: string, result: ListenRequest, signal: AbortSignal, fetchImpl = socketFetch(port),
): Promise<boolean> {
  const receipt = { sessionId, claimId: result.claimId, requestId: result.request.id };
  return (await shellPost(port, "/api/tools/listen/receipt", receipt, signal, fetchImpl)).ok;
}
