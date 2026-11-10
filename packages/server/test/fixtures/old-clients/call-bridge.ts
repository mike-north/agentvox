/**
 * The `say` client of the stdio MCP server as released before the reply token, frozen: its
 * `callBridge` and `sayOutcomeOf` are verbatim from `src/mcp/voice-tools.ts` at that point, and so
 * are the outcomes and texts it knew. Tests run it against today's bridge answers to show what an
 * MCP server started before an upgrade tells Claude (version skew). Never edit it to match today's
 * code; that would defeat it.
 *
 * The sibling `vox` is the same release's `bin/vox`, for the same purpose.
 * @see ../../../../../docs/superpowers/specs/2026-11-09-reply-token.md ("Version skew")
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { bridgeNotRunningMessage, isConnectionFailure } from "../../../src/bridge-port.js";

const REQUEST_TIMEOUT_MS = 5000;

/** The outcomes that release knew. */
const SAY_OUTCOMES = ["sent", "not-bound-session", "no-live-call"] as const;
type SayOutcome = (typeof SAY_OUTCOMES)[number];
const sayResultSchema = z.object({ ok: z.literal(true), outcome: z.enum(SAY_OUTCOMES) });
const SAY_RESULT_TEXT: Readonly<Record<SayOutcome, string>> = {
  sent: "Sent to the voice agent.",
  "no-live-call": "Not spoken: no live call could accept this reply; nobody heard it. Put your reply in the terminal.",
  "not-bound-session":
    "Not spoken: Agent Vox is bound to another Claude Code session; carry on in the terminal.",
};

interface BridgeTarget {
  readonly port: number;
  readonly sessionId: string | null;
}

function textResult(text: string, isError = false): CallToolResult {
  return { content: [{ type: "text", text }], isError };
}

export async function callBridge(
  tool: "say",
  args: Record<string, unknown>,
  target: BridgeTarget,
  fetchImpl: typeof fetch = fetch,
): Promise<CallToolResult> {
  const url = `http://127.0.0.1:${String(target.port)}/api/tools/${tool}`;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...args, sessionId: target.sessionId }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "TimeoutError") {
      return textResult("Agent Vox did not respond in time", true);
    }
    if (isConnectionFailure(err)) return textResult(bridgeNotRunningMessage(target.port));
    return textResult(`Agent Vox request failed: ${err instanceof Error ? err.message : String(err)}`, true);
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    return textResult(`Agent Vox rejected the call (${String(response.status)}): ${detail}`, true);
  }
  return textResult(SAY_RESULT_TEXT[await sayOutcomeOf(response)]);
}

async function sayOutcomeOf(response: Response): Promise<keyof typeof SAY_RESULT_TEXT> {
  const body: unknown = await response.json().catch(() => null);
  const parsed = sayResultSchema.safeParse(body);
  return parsed.success ? parsed.data.outcome : "sent";
}
