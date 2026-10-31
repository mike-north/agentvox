#!/usr/bin/env node
/**
 * Stdio MCP server exposing the `say` and `present` tools to Claude Code.
 *
 * These tools are Claude's voice and whiteboard. Each call is a thin proxy: it validates the
 * arguments, POSTs them to the local voice-claude server (`/api/tools/<name>`) tagged with the
 * calling Claude session, and reports the outcome as a tool result. All behavior (speaking,
 * drawing) lives in the server.
 *
 * This is deliberately NOT a channel: it declares no `claude/channel` capability and pushes
 * nothing into the session. When the voice bridge is not running the tools degrade to a plain,
 * non-error text result so Claude simply carries on in the terminal.
 *
 * Environment:
 * - `VOICE_CLAUDE_PORT`: port of the local server (default 7331).
 * - `CLAUDE_CODE_SESSION_ID`: set by Claude Code for stdio MCP servers; forwarded as `sessionId`.
 *
 * @see https://code.claude.com/docs/en/env-vars (CLAUDE_CODE_SESSION_ID)
 * @see https://modelcontextprotocol.io/docs/concepts/tools
 */
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { DEFAULT_PORT } from "../config.js";
import { readPackageVersion } from "../package-version.js";
import { presentInputSchema, sayInputSchema } from "./tool-schemas.js";

/** Text returned (without `isError`) when nothing is listening; Claude should just continue. */
export const BRIDGE_NOT_RUNNING_MESSAGE = "voice bridge is not running; start it with /voice";

/** How long to wait for the local server before giving up on a tool call. */
const REQUEST_TIMEOUT_MS = 5000;

/** Where and as whom the tools talk to the voice-claude server. */
export interface BridgeTarget {
  readonly port: number;
  readonly sessionId: string | null;
}

/** Derives the bridge target from the process environment. */
export function bridgeTargetFromEnv(env: NodeJS.ProcessEnv): BridgeTarget {
  const parsed = Number.parseInt(env.VOICE_CLAUDE_PORT ?? "", 10);
  const sessionId = env.CLAUDE_CODE_SESSION_ID;
  return {
    port: Number.isInteger(parsed) && parsed > 0 && parsed < 65536 ? parsed : DEFAULT_PORT,
    sessionId: sessionId !== undefined && sessionId !== "" ? sessionId : null,
  };
}

function textResult(text: string, isError = false): CallToolResult {
  return { content: [{ type: "text", text }], isError };
}

/**
 * True when a `fetch` rejection means the server could not be reached at all. Node's fetch
 * (undici) reports every network-level failure, including ECONNREFUSED, as `TypeError: fetch failed`.
 */
function isConnectionFailure(err: unknown): boolean {
  return err instanceof TypeError && err.message === "fetch failed";
}

/**
 * POSTs one tool call to the local server and converts the outcome into a tool result.
 * Unreachable server → informational non-error result; server rejection or timeout → error result.
 */
export async function callBridge(
  tool: "say" | "present",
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
      return textResult("voice bridge did not respond in time", true);
    }
    if (isConnectionFailure(err)) return textResult(BRIDGE_NOT_RUNNING_MESSAGE);
    return textResult(`voice bridge request failed: ${err instanceof Error ? err.message : String(err)}`, true);
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    return textResult(`voice bridge rejected the call (${String(response.status)}): ${detail}`, true);
  }
  return textResult(tool === "say" ? "Sent to the voice agent." : "Shown on the whiteboard.");
}

/** Builds the MCP server with both tools registered against `target`. */
export function createVoiceToolsServer(target: BridgeTarget, fetchImpl: typeof fetch = fetch): McpServer {
  const server = new McpServer({ name: "voice-claude-tools", version: readPackageVersion() });

  server.registerTool(
    "say",
    {
      title: "Say aloud",
      description:
        "Speak one or two short sentences to Mike through the voice agent. Use for the spoken summary of what you did or found; never for code, JSON, lists or long text.",
      inputSchema: sayInputSchema,
    },
    ({ text }) => callBridge("say", { text }, target, fetchImpl),
  );

  server.registerTool(
    "present",
    {
      title: "Show on the whiteboard",
      description:
        "Show markdown and/or a Mermaid diagram on the shared whiteboard Mike is looking at. `summary` (at most two sentences) tells the voice agent what is on screen so it can discuss it; provide at least one of `markdown` or `mermaid`.",
      inputSchema: presentInputSchema,
    },
    ({ title, summary, markdown, mermaid }) =>
      callBridge("present", { title, summary, markdown, mermaid }, target, fetchImpl),
  );

  return server;
}

/** Runs the server over stdio until the host closes the pipe. */
export async function main(): Promise<void> {
  const server = createVoiceToolsServer(bridgeTargetFromEnv(process.env));
  await server.connect(new StdioServerTransport());
}

/** True when this module is the process entry point (also through the pnpm/npm bin symlink). */
function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
