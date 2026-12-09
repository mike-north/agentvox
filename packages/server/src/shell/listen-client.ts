/**
 * Shared listen transport and outcomes for the CLI and MCP. Check the lease before exposing
 * the request to an agent and bound the stdout flush by that same lease. The queue retains the
 * request until say completes the turn.
 */
import { listenResultSchema, SAY_RESULT_TEXT } from "@agtvox/contracts";
import type { z } from "zod";
import { socketFetch } from "../socket-http.js";

export type ListenResult = z.infer<typeof listenResultSchema>;
export type ListenRequest = Extract<ListenResult, { outcome: "request" }>;

/** The same notice text on CLI and MCP; quoting keeps a request ID on one output line. */
export function replyNotHeardText(requestId: string): string {
  return `Reply for request ${JSON.stringify(requestId)}. ${SAY_RESULT_TEXT["not-heard"]}`;
}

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

/** One budget covers the long poll, validation and the final output fence. */
export function listenDeadline(timeout: number, cancellation?: AbortSignal): AbortSignal {
  const deadline = AbortSignal.timeout((timeout + 5) * 1000);
  return cancellation === undefined ? deadline : AbortSignal.any([cancellation, deadline]);
}

function transportFailure(signal: AbortSignal): ListenResult {
  const reason: unknown = signal.reason;
  return { outcome: signal.aborted && !(reason instanceof DOMException && reason.name === "TimeoutError") ? "cancelled" : "bridge-unavailable" };
}

function isTransportFailure(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || error instanceof TypeError || (error instanceof DOMException && error.name === "TimeoutError");
}

export async function listenRequest(
  port: number, sessionId: string, timeout: number, claimId: string, signal: AbortSignal, fetchImpl = socketFetch(port),
): Promise<ListenResult> {
  try {
    const response = await shellPost(port, "/api/tools/listen", { sessionId, timeout, claimId }, signal, fetchImpl);
    if (!response.ok && response.status !== 409) throw new Error("listen failed (HTTP " + String(response.status) + ")");
    const result = listenResultSchema.parse(await response.json());
    if (signal.aborted) return transportFailure(signal);
    if (result.outcome === "wrong-session" && !await bridgeReady(port, fetchImpl)) return { outcome: "bridge-unavailable" };
    if (result.outcome !== "request") return result;
    return await checkDelivery(port, sessionId, result, signal, "validate", fetchImpl);
  } catch (err) {
    if (isTransportFailure(err, signal)) return transportFailure(signal);
    throw err;
  }
}

export async function checkDelivery(
  port: number, sessionId: string, result: ListenRequest, signal: AbortSignal, phase: "validate" | "output",
  fetchImpl = socketFetch(port),
): Promise<ListenResult> {
  const remaining = result.expiresAt - Date.now();
  const lease = AbortSignal.timeout(Math.max(0, remaining));
  try {
    signal.throwIfAborted();
    if (remaining <= 0) return { outcome: "delivery-expired" };
    const check = await shellPost(port, `/api/tools/listen/${phase}`, { sessionId, deliveryId: result.deliveryId },
      AbortSignal.any([signal, lease, AbortSignal.timeout(2000)]), fetchImpl);
    signal.throwIfAborted();
    if (check.status === 409) return { outcome: "wrong-session" };
    if (check.status === 410) return { outcome: "delivery-expired" };
    if (!check.ok) throw new Error(`listen ${phase} failed (HTTP ${String(check.status)})`);
    return Date.now() >= result.expiresAt ? { outcome: "delivery-expired" } : result;
  } catch (err) {
    if (!signal.aborted && (lease.aborted || Date.now() >= result.expiresAt)) return { outcome: "delivery-expired" };
    if (isTransportFailure(err, signal)) return transportFailure(signal);
    throw err;
  }
}

/** The process exits if a request cannot flush within both the lease and the stdout budget. */
export function writeListenOutput(text: string, expiresAt: number, cancelled?: () => boolean): Promise<void> {
  const remaining = expiresAt - Date.now();
  const flushMs = 2000;
  return writeOutput(text, {
    ms: Math.min(flushMs, remaining),
    onTimeout: () => process.exit(cancelled?.() === true ? 6 : remaining <= flushMs ? 7 : 8),
  });
}

export function writeOutput(text: string, budget: { ms: number; onTimeout: () => never; signal?: AbortSignal }): Promise<void> {
  return new Promise((resolve, reject) => {
    // A blocked pipe can keep the process alive even after its stream is destroyed.
    if (budget.signal?.aborted === true || budget.ms <= 0) budget.onTimeout();
    const deadline = setTimeout(budget.onTimeout, budget.ms);
    function cleanup(): void {
      clearTimeout(deadline);
      budget.signal?.removeEventListener("abort", budget.onTimeout);
    }
    function failed(error: Error): void {
      cleanup();
      reject(error);
    }
    budget.signal?.addEventListener("abort", budget.onTimeout, { once: true });
    process.stdout.once("error", failed);
    process.stdout.write(text, (error) => {
      cleanup();
      if (error) reject(error);
      else {
        process.stdout.off("error", failed);
        resolve();
      }
    });
  });
}

/** A lost confirmation leaves delivery uncertain until the agent replies. */
export async function confirmOutput(port: number, deliveryId: string): Promise<void> {
  await shellPost(port, "/api/tools/listen/receipt", { deliveryId }, AbortSignal.timeout(500)).catch(() => undefined);
}
