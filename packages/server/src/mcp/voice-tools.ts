#!/usr/bin/env node
/**
 * Stdio MCP server `vox` (run as `vox mcp`), exposing the agent's `say`, `listen` and `doctor`
 * capabilities.
 *
 * `say` is Claude's voice. `doctor` reports what the running bridge is doing, read-only; it is the
 * twin of `vox doctor` and returns the same report from the same inspector (`doctor-command.ts`),
 * and an absent or invalid bridge is an error result. Each `say` call is a thin proxy: it validates the arguments, POSTs them to the local Agent Vox bridge (`/api/tools/<name>`) tagged with the
 * calling Claude session, and reports the outcome as a tool result. All behavior lives in the
 * server.
 *
 * This is deliberately NOT a channel: it declares no `claude/channel` capability and pushes
 * nothing into the session. When the voice bridge is not running the tools degrade to a plain,
 * non-error text result so Claude simply carries on in the terminal.
 *
 * Environment:
 * - `VOX_PORT`: port of the local bridge (default 7331); a set value that is not a port makes both
 *   tools answer with an error saying what is wrong, and send nothing.
 * - `CLAUDE_CODE_SESSION_ID`: set by Claude Code for stdio MCP servers; forwarded as `sessionId`.
 *
 * @see https://code.claude.com/docs/en/env-vars (CLAUDE_CODE_SESSION_ID)
 * @see https://modelcontextprotocol.io/docs/concepts/tools
 */
import { realpathSync } from "node:fs";
import { z } from "zod";
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { bridgeNotRunningMessage, isConnectionFailure, parseBridgePort } from "../bridge-port.js";
import { DEFAULT_PORT } from "../config.js";
import { readPackageVersion } from "../package-version.js";
import { doctorInputSchema, listenInputSchema, listenResultSchema, SAY_RESULT_TEXT, sayInputSchema, sayResultSchema, sayTokenRefusalSchema } from "@agtvox/contracts";
import { inspectBridge } from "../doctor-command.js";
import { socketFetch } from "../socket-http.js";

/** How long to wait for the local server before giving up on a tool call. */
const REQUEST_TIMEOUT_MS = 5000;

/** Where and as whom the tools talk to the Agent Vox bridge. */
export interface BridgeTarget {
  readonly port: number;
  readonly sessionId: string | null;
  /**
   * Set when `VOX_PORT` is set to something that is not a port: what is wrong with it. Both tools
   * answer with it as an error and send nothing, instead of calling the default port's bridge
   * (which may be carrying a live call).
   */
  readonly portRefusal?: string;
}

/** Derives the bridge target from the process environment. */
export function bridgeTargetFromEnv(env: NodeJS.ProcessEnv): BridgeTarget {
  const sessionId = env["VOX_SESSION"] ?? env["CLAUDE_CODE_SESSION_ID"];
  const port = parseBridgePort(env["VOX_PORT"]);
  return {
    port: port.ok ? port.port : DEFAULT_PORT,
    sessionId: sessionId !== undefined && sessionId !== "" ? sessionId : null,
    ...(port.ok ? {} : { portRefusal: port.message }),
  };
}

function textResult(text: string, isError = false): CallToolResult {
  return { content: [{ type: "text", text }], isError };
}

/**
 * POSTs one tool call to the local server and converts the outcome into a tool result.
 * Unreachable server, or a call from a session the bridge is not bound to → informational
 * non-error result; server rejection or timeout → error result.
 */
export async function callBridge(
  tool: "say",
  args: Record<string, unknown>,
  target: BridgeTarget,
  fetchImpl: typeof fetch = socketFetch(target.port),
): Promise<CallToolResult> {
  if (target.portRefusal !== undefined) return textResult(target.portRefusal, true);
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
    // A say refused for its reply token is an outcome like not-bound-session, not a failure: the
    // bridge answers it with 403 only so that clients too old to know it still show its text.
    if (response.status === 403 && isTokenRefusal(detail)) return textResult(SAY_RESULT_TEXT["reply-token-refused"]);
    return textResult(`Agent Vox rejected the call (${String(response.status)}): ${detail}`, true);
  }
  return textResult(SAY_RESULT_TEXT[await sayOutcomeOf(response)]);
}

/**
 * The outcome a bridge reported for an accepted call. A body without one (a bridge from before
 * outcomes were reported) means the text was sent.
 */
async function sayOutcomeOf(response: Response): Promise<keyof typeof SAY_RESULT_TEXT> {
  const body: unknown = await response.json().catch(() => null);
  const parsed = sayResultSchema.safeParse(body);
  return parsed.success ? parsed.data.outcome : "sent";
}

/** Whether a rejection's body is the bridge's reply-token refusal. */
function isTokenRefusal(detail: string): boolean {
  try {
    return sayTokenRefusalSchema.safeParse(JSON.parse(detail)).success;
  } catch {
    return false;
  }
}

/** Builds the MCP server with its tool registered against `target`. */
export function createVoiceToolsServer(target: BridgeTarget, fetchImpl: typeof fetch = socketFetch(target.port)): McpServer {
  const server = new McpServer({ name: "vox", version: readPackageVersion() });

  server.registerTool(
    "say",
    {
      title: "Say aloud",
      description:
        "Speak to the user through the voice agent. Keep it as short as you can while giving them what they need to understand and decide, at most six sentences: most replies are one or two, and a choice or question you put to the user is explained aloud. Use for the spoken summary of what you did or found; never for code, JSON, lists or long text. Pass replyToken: the reply token from the latest Agent Vox message in this conversation.",
      inputSchema: sayInputSchema,
    },
    ({ text, replyToken, session }) =>
      callBridge("say", { text, ...(session === undefined ? {} : { session }), ...(replyToken === undefined ? {} : { replyToken }) }, target, fetchImpl),
  );

  server.registerTool(
    "listen",
    {
      title: "Wait for a spoken request",
      description: "Wait for the next spoken request in a shell session and return its request ID and distinct user and voice model lines.",
      inputSchema: listenInputSchema,
    },
    async ({ session, timeout }) => {
      if (target.portRefusal !== undefined) return textResult(target.portRefusal, true);
      const sessionId = session ?? target.sessionId;
      const parsedSession = z.uuid().safeParse(sessionId);
      if (!parsedSession.success) return textResult("listen needs a shell session ID", true);
      try {
        const response = await fetchImpl(`http://127.0.0.1:${String(target.port)}/api/tools/listen`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: parsedSession.data, timeout }),
          signal: AbortSignal.timeout((timeout + 5) * 1000),
        });
        if (response.status === 409) return textResult("wrong or ended shell session", true);
        if (!response.ok) return textResult(`listen failed (HTTP ${String(response.status)})`, true);
        const result = listenResultSchema.safeParse(await response.json());
        if (!result.success) return textResult("Invalid listen result", true);
        if (result.data.outcome === "timeout") return textResult("Timed out waiting for a spoken request.");
        if (result.data.outcome === "wrong-session") return textResult("wrong or ended shell session", true);
        if (result.data.outcome === "already-listening") return textResult("already-listening", true);
        if (result.data.outcome === "cancelled") return textResult("cancelled", true);
        const { request } = result.data;
        const lines = request.exchange.map((line) => `${line.speaker === "user" ? "User" : "Voice model"}: ${line.text}`);
        return textResult(`Request: ${request.id}\n${lines.join("\n")}`);
      } catch (err) {
        if (isConnectionFailure(err)) return textResult(bridgeNotRunningMessage(target.port), true);
        return textResult(`Listen failed: ${err instanceof Error ? err.message : String(err)}`, true);
      }
    },
  );

  server.registerTool(
    "doctor",
    {
      title: "Check the voice bridge",
      description:
        "Report what the running voice bridge is doing, without changing anything: the call, the bound session, spoken requests in flight, a pending permission, whether remote links are configured and, when they are, whether the phone link's bucket keeps object versions and has the documented lifecycle rules.",
      inputSchema: doctorInputSchema,
    },
    async () => {
      if (target.portRefusal !== undefined) return textResult(target.portRefusal, true);
      const outcome = await inspectBridge(target.port, fetchImpl);
      return outcome.ok ? textResult(outcome.report) : textResult(outcome.message, true);
    },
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
