/**
 * Runs shell session lifecycle and listen commands over the bridge's private socket. A spawned
 * bridge is detached and headless, while every session operation requires its exact identity.
 *
 * @see ../../../../docs/superpowers/specs/2026-12-02-shell-agent-sessions.md
 */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { parseArgs } from "node:util";
import { optional } from "../util/optional.js";
import { errorMessage } from "../util/error-message.js";
import { continuationNote } from "../core/continuation-note.js";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { LISTEN_REPLY_NOTICE_RECEIPT, LISTEN_TIMEOUT_RANGE_MESSAGE, SAY_HELD_FOR_CALL_OUTCOME, SHELL_INVITATION_PATH, SHELL_LIFECYCLE_PATHS, DEFAULT_LISTEN_TIMEOUT, listenInputSchema, shellEndResultSchema, shellSessionIdSchema, userNameSchema } from "@agtvox/contracts";
import { parseBridgePort } from "../bridge-port.js";
import { companionPageUrl } from "../page-url.js";
import { agentToolEnvironment, PHONE_LINK_REFUSAL } from "../link-command.js";
import { bridgeReady, checkDelivery, confirmOutput, isListenDelivery, listenDeadline, listenOutputResult, listenRequest, replyNotHeardText, shellPost, writeListenOutput, writeOutput, type ListenDelivery, type ListenResult } from "./listen-client.js";

const EXIT = {
  success: 0,
  failed: 1,
  usage: 2,
  timeout: 3,
  noBridge: 4,
  wrongSession: 5,
  busyOrCancelled: 6,
  staleDelivery: 7,
  blockedOutput: 8,
} as const;

type ExitCode = (typeof EXIT)[keyof typeof EXIT];

function problem(message: string, code: ExitCode = EXIT.usage): ExitCode {
  process.stderr.write(`vox: ${message}\n`);
  return code;
}

/**
 * What `session end` prints when the caller has not been told yet: the session did end, so the
 * exit status stays success, and the line says what is unresolved.
 */
export const SHELL_END_HELD = "Shell session ended, but the caller has not been told yet: the call could not accept the notice. Agent Vox holds it and speaks it to that call once it can.";

const EXIT_HELP = {
  start: [
    [EXIT.success, "Session and join link printed."],
    [EXIT.failed, "Startup or invitation failed."],
    [EXIT.usage, "Invalid arguments."],
    [EXIT.noBridge, "New bridge did not acknowledge the shell session."],
    [EXIT.wrongSession, "Running bridge refused the binding."],
    [EXIT.busyOrCancelled, "Startup interrupted."],
    [EXIT.blockedOutput, "Output could not flush in time."],
  ],
  listen: [
    [EXIT.success, "Request or reply notice printed (one-shot)."],
    [EXIT.failed, "Unexpected listen or output failure."],
    [EXIT.usage, "Invalid arguments."],
    [EXIT.timeout, "Wait timed out (one-shot)."],
    [EXIT.noBridge, "Bridge unavailable or transport lost."],
    [EXIT.wrongSession, "Wrong or ended session."],
    [EXIT.busyOrCancelled, "Busy or cancelled, including stopping follow mode."],
    [EXIT.staleDelivery, "Delivery expired or was superseded."],
    [EXIT.blockedOutput, "Output could not flush in time."],
  ],
  end: [
    [EXIT.success, "Session ended."],
    [EXIT.failed, "End request failed."],
    [EXIT.usage, "Invalid arguments."],
    [EXIT.noBridge, "Bridge unavailable."],
    [EXIT.wrongSession, "Wrong session."],
  ],
} as const;

const LISTEN_HELP = `Usage: vox listen [--session id] [--timeout seconds] [--claim id] [--follow] [--json]

Wait for a spoken request or reply notice (default wait: ${String(DEFAULT_LISTEN_TIMEOUT)} seconds). VOX_SESSION supplies the session ID.
Delivery is at least once. Skip work for an ID you already handled and resend its saved reply.
Reuse --claim with the same UUID to recover an attempt that has yet to receive
permission to publish. After permission is granted, retry after the lease expires.
With --follow, print one flushed line per request or notice until stopped. With --json, each line
is a listen result JSON object.
Follow mode is equivalent to calling the MCP listen tool repeatedly. Reply with vox say
using the printed request ID to finish each turn. Follow retries busy and idle polls.
Ctrl-C or SIGTERM lets the current bounded poll and any resulting output finish.
`;

/** Formats an offered item before the last check that its lease still grants publication. */
function formatListenItem(result: ListenDelivery, json: boolean, follow: boolean): string {
  if (json) return JSON.stringify(listenOutputResult(result));
  if (result.outcome === LISTEN_REPLY_NOTICE_RECEIPT) return replyNotHeardText(result.requestId);
  const lines = [
    `Request: ${result.request.id}`,
    ...result.request.exchange.map(({ speaker, text }) => `${speaker === "user" ? "User" : "Voice model"}: ${text}`),
    ...(result.request.continues === undefined ? [] : [`Note: ${continuationNote(result.request.continues)}`]),
  ];
  return follow ? lines.join(" | ").replace(/[\r\n\u2028\u2029]+/g, " ") : lines.join("\n");
}

function listenExit(result: ListenResult): ExitCode {
  switch (result.outcome) {
    case LISTEN_REPLY_NOTICE_RECEIPT:
    case "request": return EXIT.success;
    case "timeout": return EXIT.timeout;
    case "bridge-unavailable": return problem("bridge is not running or did not respond", EXIT.noBridge);
    case "wrong-session": return problem("wrong or ended shell session", EXIT.wrongSession);
    case "delivery-expired": return problem("listen delivery expired or was superseded", EXIT.staleDelivery);
    case "cancelled":
    case "already-listening": return problem(result.outcome, EXIT.busyOrCancelled);
  }
}

async function runListen(port: number, sessionId: string, timeout: number, json: boolean, follow: boolean, claimId?: string): Promise<ExitCode> {
  const stopping = new AbortController();
  const stop = (): void => { stopping.abort(); };
  const isStopping = (): boolean => stopping.signal.aborted;
  if (follow) {
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  }
  try {
    const pollTimeout = follow ? Math.min(timeout, 1) : timeout;
    while (!isStopping()) {
      const deadline = listenDeadline(pollTimeout);
      let result = await listenRequest(port, sessionId, pollTimeout, claimId ?? randomUUID(), deadline);
      if (isListenDelivery(result)) {
        const output = `${formatListenItem(result, json, follow)}\n`;
        result = await checkDelivery(port, sessionId, result, deadline, "output");
        if (isListenDelivery(result)) {
          const { deliveryId, expiresAt } = result;
          await writeListenOutput(output, expiresAt, isStopping);
          await confirmOutput(port, deliveryId);
          if (!follow) return EXIT.success;
          continue;
        }
      }
      if (isStopping()) {
        return EXIT.busyOrCancelled;
      } else if (follow && (result.outcome === "timeout" || result.outcome === "already-listening")) {
        if (result.outcome === "already-listening" || pollTimeout === 0) await delay(250);
      } else {
        if (json && !follow) await writeOutput(`${JSON.stringify(result)}\n`, { ms: 2000, onTimeout: () => process.exit(EXIT.blockedOutput) });
        return listenExit(result);
      }
    }
    return EXIT.busyOrCancelled;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

async function lifecyclePost(port: number, action: "start" | "start-result" | "end", sessionId: string, signal: AbortSignal, user?: string | null): Promise<Response> {
  const send = (): Promise<Response> => shellPost(port, SHELL_LIFECYCLE_PATHS[action], { sessionId, ...optional({ user }) }, signal);
  try {
    return await send();
  } catch (err) {
    // A reset can lose an answer after the binding committed. Retry with the same identity
    // within the original deadline so the bridge can report the result without reapplying it.
    if (!signal.aborted && err instanceof TypeError) return send();
    throw err;
  }
}

/**
 * The QR code of a phone link for a person reading `vox session start` in a terminal, or nothing:
 * not for a program reading the output, and not for the local companion page, which a phone
 * cannot open. A code that cannot be saved never fails the session.
 */
async function phoneLinkQr(link: string): Promise<string> {
  if (!process.stdout.isTTY || new URL(link).protocol !== "https:") return "";
  try {
    // Loaded only here: the encoder is a dependency the other commands never need.
    const { presentLinkQr } = await import("../link-qr.js");
    return presentLinkQr(link, { env: process.env }).text;
  } catch (err) {
    process.stderr.write(`vox: could not save the QR code: ${errorMessage(err)}\n`);
    return "";
  }
}

const startupMessage = z.object({ type: z.literal("shell-ready"), sessionId: shellSessionIdSchema });
/** Why a bridge this command spawned is not starting, as the bridge tells it over the startup channel. */
const startupFailure = z.object({ type: z.literal("shell-start-failed"), sessionId: shellSessionIdSchema, message: z.string().min(1).max(1000) });
const invitation = z.object({ link: z.url().nullable() });

async function startShell(port: number, user: string | null, voice: string | undefined, json: boolean, noQr: boolean, recoverId?: string): Promise<ExitCode> {
  const id = recoverId ?? randomUUID();
  const stopping = new AbortController();
  const stop = (): void => { stopping.abort(); };
  const isStopping = (): boolean => stopping.signal.aborted;
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  process.on("SIGHUP", stop);
  let child: ReturnType<typeof spawn> | undefined;
  let committed = false;
  let reusedBridge = false;
  const recovery = (): void => {
    if (reusedBridge) process.stderr.write(`vox: retry session start with --session ${id} and the same options to recover the join record.\n`);
  };
  try {
    const alreadyRunning = await bridgeReady(port);
    if (!alreadyRunning && recoverId !== undefined) return problem("bridge is not running");
    if (alreadyRunning && agentToolEnvironment(process.env)) return problem(PHONE_LINK_REFUSAL, EXIT.failed);
    if (alreadyRunning && voice !== undefined) return problem("--voice applies when starting a new bridge; the bridge on this port is already running");
    if (isStopping()) return EXIT.busyOrCancelled;
    let response: Response;
    if (alreadyRunning) {
      reusedBridge = true;
      const deadline = AbortSignal.any([stopping.signal, AbortSignal.timeout(20_000)]);
      response = recoverId === undefined ? await lifecyclePost(port, "start", id, deadline, user)
        : await lifecyclePost(port, "start-result", id, deadline);
      if (response.status === 409) return problem(`cannot start or recover shell session: ${await response.text()}`, EXIT.wrongSession);
      reusedBridge = response.ok;
    } else {
      child = spawn(process.execPath, [process.argv[1] ?? "", "start", "--shell-id", id, "--port", String(port), "--no-open", ...(voice === undefined ? [] : ["--voice", voice])], {
        detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"], env: { ...process.env, VOX_PORT: String(port) },
      });
      const spawned = child;
      // The bridge's reason, when it reported one before giving up; its own output is discarded.
      let bridgeReason: string | undefined;
      const ready = await new Promise<boolean>((resolve) => {
        const deadline = AbortSignal.any([stopping.signal, AbortSignal.timeout(5000)]);
        const failed = (): void => { finish(false); };
        const message = (value: unknown): void => {
          const failure = startupFailure.safeParse(value);
          if (failure.success && failure.data.sessionId === id) bridgeReason = failure.data.message;
          const parsed = startupMessage.safeParse(value);
          finish(parsed.success && parsed.data.sessionId === id);
        };
        const finish = (ok: boolean): void => {
          deadline.removeEventListener("abort", failed);
          spawned.off("message", message);
          spawned.off("disconnect", failed);
          resolve(ok);
        };
        deadline.addEventListener("abort", failed, { once: true });
        spawned.once("message", message);
        // Not "exit": Node may report the exit before messages the bridge sent just before it,
        // which would drop its reason. The channel's "disconnect" comes only once it has drained.
        spawned.once("disconnect", failed);
        spawned.once("error", failed);
      });
      if (!ready) {
        if (isStopping()) return EXIT.busyOrCancelled;
        if (agentToolEnvironment(process.env) && await bridgeReady(port)) return problem(PHONE_LINK_REFUSAL, EXIT.failed);
        return problem(bridgeReason === undefined ? "owned bridge did not start with the requested shell session"
          : `owned bridge did not start: ${bridgeReason}`, EXIT.noBridge);
      }
      response = await shellPost(port, SHELL_INVITATION_PATH, { sessionId: id, user }, AbortSignal.any([stopping.signal, AbortSignal.timeout(20_000)]));
    }
    if (!response.ok) return problem(`cannot make shell join link: ${await response.text()}`, EXIT.failed);
    const link = invitation.parse(await response.json()).link ?? companionPageUrl(port, user);
    if (isStopping()) return EXIT.busyOrCancelled;
    await writeOutput(json ? `${JSON.stringify({ sessionId: id, link })}\n` : `Session: ${id}\nOpen: ${link}\n${noQr ? "" : await phoneLinkQr(link)}`, {
      ms: 2000,
      signal: stopping.signal,
      onTimeout: () => {
        if (child?.connected === true) child.disconnect();
        recovery();
        process.exit(isStopping() ? EXIT.busyOrCancelled : EXIT.blockedOutput);
      },
    });
    if (isStopping()) return EXIT.busyOrCancelled;
    if (child !== undefined) {
      const spawned = child;
      await new Promise<void>((resolve, reject) => {
        spawned.send({ type: "shell-commit", sessionId: id }, (err) => { if (err) reject(err); else resolve(); });
      });
    }
    committed = true;
    return EXIT.success;
  } catch (err) {
    recovery();
    return isStopping() ? EXIT.busyOrCancelled : problem(errorMessage(err), EXIT.failed);
  } finally {
    if (!committed && child?.connected === true) child.disconnect();
    child?.unref();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    process.off("SIGHUP", stop);
  }
}

export async function runShellCommand(argv: readonly string[]): Promise<ExitCode> {
  const action = argv[0] === "listen" ? "listen" : argv[1];
  if (action !== "start" && action !== "end" && action !== "listen") return problem("session needs start or end");
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv.slice(action === "listen" ? 1 : 2)],
      strict: true,
      options: {
        session: { type: "string" }, timeout: { type: "string" }, port: { type: "string" },
        user: { type: "string" }, voice: { type: "string" }, json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
        ...(action === "start" ? { "no-qr": { type: "boolean" as const } } : {}),
        ...(action === "listen" ? { follow: { type: "boolean" as const }, claim: { type: "string" as const } } : {}),
      },
    });
  } catch (err) { return problem(errorMessage(err)); }
  const options = parsed.values;
  if (options.help === true) {
    const usage = action === "listen" ? LISTEN_HELP
      : action === "start" ? "Usage: vox session start [--user name] [--voice voice] [--port N] [--json] [--no-qr] [--session id]\nRetry with the same --session UUID to recover a reused bridge’s start result.\nIn a terminal, a phone link is followed by its QR code: drawn inline by Kitty, Ghostty, iTerm2\nand WezTerm, otherwise saved as a private PNG whose path is printed. --no-qr leaves it out.\n"
      : "Usage: vox session end [--session id] [--port N] (VOX_SESSION supplies the session ID)\n";
    const codes = EXIT_HELP[action].map(([code, description]) => `  ${String(code)} ${description}`).join("\n");
    process.stdout.write(`${usage}\nExit codes:\n${codes}\n`);
    return EXIT.success;
  }
  try {
    const portOption = options.port ?? process.env["VOX_PORT"];
    const port = parseBridgePort(portOption);
    if (!port.ok) return problem(port.message);
    const sessionId = options.session ?? process.env["VOX_SESSION"];
    if (action === "start") {
      if (options.user !== undefined && !userNameSchema.safeParse(options.user).success) return problem("invalid --user name");
      if (options.session !== undefined && !shellSessionIdSchema.safeParse(options.session).success) return problem("session must be a UUID");
      return await startShell(port.port, options.user ?? null, options.voice, options.json === true, options["no-qr"] === true, options.session);
    }
    if (!sessionId) return problem("a session ID is required (--session or VOX_SESSION)");
    if (!shellSessionIdSchema.safeParse(sessionId).success) return problem("session must be a UUID");
    if (action === "end") {
      if (!(await bridgeReady(port.port))) return problem("bridge is not running", EXIT.noBridge);
      const response = await lifecyclePost(port.port, "end", sessionId, AbortSignal.timeout(5000));
      if (!response.ok) return problem("wrong or ended shell session", EXIT.wrongSession);
      const ended = shellEndResultSchema.safeParse(await response.json().catch(() => null));
      process.stdout.write(ended.success && ended.data.callerNotice === SAY_HELD_FOR_CALL_OUTCOME ? `${SHELL_END_HELD}\n` : "Shell session ended.\n");
      return EXIT.success;
    }
    const timeout = options.timeout === undefined ? DEFAULT_LISTEN_TIMEOUT : Number(options.timeout);
    if (options.timeout === "" || !listenInputSchema.shape.timeout.safeParse(timeout).success) return problem(LISTEN_TIMEOUT_RANGE_MESSAGE);
    const claim = listenInputSchema.shape.claimId.safeParse(options.claim);
    if (!claim.success || (claim.data !== undefined && options.follow === true)) return problem("--claim needs a UUID v4 and a one-shot listen");
    return await runListen(port.port, sessionId, timeout, options.json === true, options.follow === true, claim.data);
  } catch (err) {
    return problem(errorMessage(err), EXIT.failed);
  }
}
