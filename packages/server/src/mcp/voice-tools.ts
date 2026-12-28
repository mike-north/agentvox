#!/usr/bin/env node
/**
 * Stdio MCP server `vox` (run as `vox mcp`), exposing `say`, `listen`, `ring`, `doctor` and
 * `ready` through the bridge's private socket. Listen is offered only to shell sessions.
 *
 * Say reports an unavailable bridge as an unspoken reply. Listen and doctor report a missing
 * bridge as an error. This stdio server declares no channel and pushes nothing to its host.
 *
 * VOX_PORT selects the private socket. VOX_SESSION selects a shell session and
 * CLAUDE_CODE_SESSION_ID identifies the legacy Claude caller.
 *
 * @see https://code.claude.com/docs/en/env-vars (CLAUDE_CODE_SESSION_ID)
 * @see https://modelcontextprotocol.io/docs/concepts/tools
 */
import { optional } from "../util/optional.js";
import { errorMessage } from "../util/error-message.js";
import { continuationNote } from "../core/continuation-note.js";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { bridgeNotRunningMessage, isConnectionFailure, parseBridgePort } from "../bridge-port.js";
import { DEFAULT_PORT } from "../config.js";
import { readPackageVersion } from "../package-version.js";
import { doctorInputSchema, listenInputSchema, listenOfferResultSchema, readyInputSchema, ringInputSchema, shellSessionIdSchema, SAY_RESULT_TEXT, sayInputSchema, sayResultSchema, sayTokenRefusalSchema, sayReplyUnavailableSchema } from "@agtvox/contracts";
import { requestRing } from "../ring-command.js";
import { inspectBridge } from "../doctor-command.js";
import { openBrowser } from "../open-browser.js";
import { readyCall } from "../ready-command.js";
import { stopBridge } from "../stop-command.js";
import { readyStartupRefusal, startBridgeForReady, withRestartLock } from "../ready-startup.js";
import { socketFetch } from "../socket-http.js";
import { checkDelivery, confirmOutput, isListenDelivery, listenDeadline, listenOutputResult, listenRequest, replyNotHeardText, writeListenOutput, type ListenDelivery, type ListenFailure, type ListenResult } from "../shell/listen-client.js";

/** How long to wait for the local server before giving up on a tool call. */
const REQUEST_TIMEOUT_MS = 5000;

/** Where and as whom the tools talk to the Agent Vox bridge. */
export interface BridgeTarget {
  readonly port: number;
  readonly sessionId: string | null;
  readonly shellSessionId?: string;
  /**
   * Set when `VOX_PORT` is set to something that is not a port: what is wrong with it. All tools
   * answer with it as an error and send nothing, instead of calling the default port's bridge
   * (which may be carrying a live call).
   */
  readonly portRefusal?: string;
}

/** Derives the bridge target from the process environment. */
export function bridgeTargetFromEnv(env: NodeJS.ProcessEnv): BridgeTarget {
  const sessionId = env["CLAUDE_CODE_SESSION_ID"];
  const shellSessionId = env["VOX_SESSION"];
  const port = parseBridgePort(env["VOX_PORT"]);
  return {
    port: port.ok ? port.port : DEFAULT_PORT,
    sessionId: sessionId !== undefined && sessionId !== "" ? sessionId : null,
    ...optional({ shellSessionId: shellSessionId === "" ? undefined : shellSessionId }),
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
  const session = args["session"] ?? target.shellSessionId;
  if (session !== undefined && !shellSessionIdSchema.safeParse(session).success) return textResult("say: --session must be a UUID", true);
  if (session !== undefined && typeof args["requestId"] !== "string") return textResult("say needs the request ID from listen", true);
  const url = `http://127.0.0.1:${String(target.port)}/api/tools/${tool}`;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...args, sessionId: target.sessionId, ...optional({ session }) }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "TimeoutError") {
      return textResult("Agent Vox did not respond in time", true);
    }
    if (isConnectionFailure(err)) return textResult(bridgeNotRunningMessage(target.port, session !== undefined));
    return textResult(`Agent Vox request failed: ${errorMessage(err)}`, true);
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    const refusal = sayRefusalOutcome(response.status, detail);
    if (refusal !== undefined) return textResult(SAY_RESULT_TEXT[refusal]);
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

/** Recognizes bridge outcomes returned as rejections for older clients. */
function sayRefusalOutcome(status: number, detail: string): "reply-token-refused" | "reply-unavailable" | undefined {
  if (status !== 403 && status !== 503) return undefined;
  try {
    const body: unknown = JSON.parse(detail);
    const parsed = (status === 403 ? sayTokenRefusalSchema : sayReplyUnavailableSchema).safeParse(body);
    return parsed.data?.outcome;
  } catch {
    return undefined;
  }
}

function listenToolResult(result: ListenResult, text: string, isError = false): CallToolResult {
  return { ...textResult(text, isError), structuredContent: result };
}

/** A listen item still needs to pass the final output check at the stdio boundary. */
interface PendingListenOutput {
  readonly sessionId: string;
  readonly item: ListenDelivery;
  readonly deadline: AbortSignal;
  readonly forget: () => void;
}

function listenWithoutItem(result: ListenFailure, port: number): CallToolResult {
  switch (result.outcome) {
    case "timeout": return listenToolResult(result, "Timed out waiting for a spoken request.");
    case "wrong-session": return listenToolResult(result, "wrong or ended shell session", true);
    case "bridge-unavailable": return listenToolResult(result, bridgeNotRunningMessage(port), true);
    default: return listenToolResult(result, result.outcome, true);
  }
}

/** Both item kinds carry agent-facing text as well as the structured result. */
function listenItemText(item: ListenDelivery): string {
  if (item.outcome === "reply-not-heard") return replyNotHeardText(item.requestId);
  const lines = item.request.exchange.map((line) => `${line.speaker === "user" ? "User" : "Voice model"}: ${line.text}`);
  if (item.request.continues !== undefined) lines.push(`Note: ${continuationNote(item.request.continues)}`);
  return `Request: ${item.request.id}\n${lines.join("\n")}`;
}

/** Builds the MCP server with its tools registered against `target`. */
export function createVoiceToolsServer(
  target: BridgeTarget, fetchImpl: typeof fetch = socketFetch(target.port),
  pendingOutput?: Map<string, PendingListenOutput>,
  openPage: (url: string) => boolean = (url) => openBrowser(url),
): McpServer {
  const server = new McpServer({ name: "vox", version: readPackageVersion() });

  server.registerTool(
    "say",
    {
      title: "Say aloud",
      description:
        "Speak to the user through the voice agent. Keep it as short as you can while giving them what they need to understand and decide, at most six sentences: most replies are one or two, and a choice or question you put to the user is explained aloud. Use for the spoken summary of what you did or found; never for code, JSON, lists or long text. For Claude replies, pass the replyToken from the latest Agent Vox message in this conversation. For shell replies, pass the shell session ID (or set VOX_SESSION) and the requestId returned by listen.",
      inputSchema: sayInputSchema,
    },
    ({ text, replyToken, session, requestId }) =>
      callBridge("say", { text, ...optional({ requestId, session, replyToken }) }, target, fetchImpl),
  );

  if (target.shellSessionId !== undefined && target.shellSessionId !== "") server.registerTool(
    "listen",
    {
      title: "Wait for a spoken request or reply notice",
      description: "Wait for a spoken request or a reply notice in a shell session. A request includes its ID and distinct user and voice model lines. Delivery is at least once. Skip a request ID you already handled and resend its saved reply until the request completes. A reply-not-heard notice refers to a completed request. Report its saved reply in the terminal and listen again. Set the host tool deadline above the requested timeout plus seven seconds when using a longer wait.",
      inputSchema: listenInputSchema,
    },
    async ({ session, timeout, claimId }, { signal }) => {
      if (target.portRefusal !== undefined) return textResult(target.portRefusal, true);
      const parsedSession = shellSessionIdSchema.safeParse(session ?? target.shellSessionId);
      if (!parsedSession.success) return textResult("listen needs a shell session ID", true);
      const deadline = listenDeadline(timeout, signal);
      try {
        let result = await listenRequest(target.port, parsedSession.data, timeout, claimId ?? randomUUID(), deadline, fetchImpl);
        if (isListenDelivery(result)) {
          const text = listenItemText(result);
          if (pendingOutput !== undefined) {
            const response = listenToolResult(result, text);
            const deliveryId = result.deliveryId;
            const outputDeadline = AbortSignal.any([deadline, AbortSignal.timeout(Math.max(0, result.expiresAt - Date.now()))]);
            const forget = (): void => {
              pendingOutput.delete(deliveryId);
              outputDeadline.removeEventListener("abort", forget);
            };
            pendingOutput.set(deliveryId, { sessionId: parsedSession.data, item: result, deadline, forget });
            outputDeadline.addEventListener("abort", forget, { once: true });
            if (outputDeadline.aborted) forget();
            return response;
          }
          result = await checkDelivery(target.port, parsedSession.data, result, deadline, "output", fetchImpl);
          if (isListenDelivery(result)) {
            signal.throwIfAborted();
            return listenToolResult(listenOutputResult(result), text);
          }
        }
        return listenWithoutItem(result, target.port);
      } catch (err) {
        if (signal.aborted) return listenToolResult({ outcome: "cancelled" }, "cancelled", true);
        if (isConnectionFailure(err) || deadline.aborted) return listenToolResult({ outcome: "bridge-unavailable" }, bridgeNotRunningMessage(target.port), true);
        return textResult(`Listen failed: ${errorMessage(err)}`, true);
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

  server.registerTool("ring", {
    title: "Ring companion page",
    description: "Ring the companion page for this Claude Code session. The person picks up on the page. Takes no arguments.",
    inputSchema: ringInputSchema,
  }, async () => {
    if (target.portRefusal !== undefined) return textResult(target.portRefusal, true);
    const outcome = await requestRing(target.port, target.sessionId, fetchImpl);
    return textResult(outcome.message, !outcome.ok);
  });
  server.registerTool(
    "ready",
    {
      title: "Get a voice call ready",
      description:
        "Use only when the user asks to talk or for a voice call. Gets an Agent Vox call ready for this session. It starts the bridge if needed (or restarts one older than this vox while no call is up), binds it here when no call is up or starting anywhere, and brings up the companion page. The user presses Call on the page to start the call. If a call is up elsewhere it changes nothing and says where.",
      inputSchema: readyInputSchema,
    },
    async (_args, { signal }) => {
      if (target.portRefusal !== undefined) return textResult(target.portRefusal, true);
      const outcome = await readyCall(target.port, target.sessionId, {
        fetch: fetchImpl,
        open: openPage,
        start: (startupSignal) => startBridgeForReady(fileURLToPath(new URL("../cli.js", import.meta.url)), target.port, startupSignal),
        stop: () => stopBridge(target.port, false, { fetchImpl }),
        startRefusal: () => readyStartupRefusal(),
        exclusive: (work) => withRestartLock(target.port, work),
      }, signal);
      return textResult(outcome.text, !outcome.ok);
    },
  );

  return server;
}

/** Runs the server over stdio until the host closes the pipe. */
export async function main(): Promise<void> {
  const target = bridgeTargetFromEnv(process.env);
  const pendingOutput = new Map<string, PendingListenOutput>();
  const server = createVoiceToolsServer(target, socketFetch(target.port), pendingOutput);
  const transport = new StdioServerTransport();
  const send = transport.send.bind(transport);
  transport.send = async (message) => {
    if (!("result" in message)) return send(message);
    const content = listenOfferResultSchema.safeParse(message.result["structuredContent"]);
    if (!content.success || !isListenDelivery(content.data)) return send(message);
    const { deliveryId, expiresAt } = content.data;
    const pending = pendingOutput.get(deliveryId);
    if (pending === undefined) {
      return send({ ...message, result: listenWithoutItem({ outcome: "delivery-expired" }, target.port) });
    }
    pending.forget();
    const encoded = `${JSON.stringify({ ...message, result: { ...message.result, structuredContent: listenOutputResult(content.data) } })}\n`;
    const result = await checkDelivery(target.port, pending.sessionId, pending.item, pending.deadline, "output");
    if (!isListenDelivery(result)) return send({ ...message, result: listenWithoutItem(result, target.port) });
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) {
      return send({ ...message, result: listenToolResult({ outcome: "delivery-expired" }, "delivery-expired", true) });
    }
    await writeListenOutput(encoded, expiresAt);
    await confirmOutput(target.port, deliveryId);
  };
  process.stdin.once("end", () => { void transport.close(); });
  await server.connect(transport);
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
