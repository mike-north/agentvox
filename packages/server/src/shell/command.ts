/**
 * Runs shell session lifecycle and listen commands over the bridge's private socket. A spawned
 * bridge is detached and headless, while every session operation requires its exact identity.
 *
 * @see ../../../../docs/superpowers/specs/2026-12-02-shell-agent-sessions.md
 */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { listenInputSchema, listenResultSchema, userNameSchema } from "@agtvox/contracts";
import { parseBridgePort } from "../bridge-port.js";
import { socketFetch } from "../socket-http.js";
import { companionPageUrl } from "../page-url.js";
import { mintLink } from "../link-command.js";

function problem(message: string, code = 2): number {
  process.stderr.write(`vox: ${message}\n`);
  return code;
}

async function post(port: number, path: string, body: object, timeoutMs = 5000): Promise<Response> {
  return socketFetch(port)(`http://127.0.0.1:${String(port)}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

async function ready(port: number): Promise<boolean> {
  try {
    const response = await socketFetch(port)(`http://127.0.0.1:${String(port)}/api/health`, { signal: AbortSignal.timeout(500) });
    return response.ok;
  } catch { return false; }
}

export async function runShellCommand(argv: readonly string[]): Promise<number> {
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
      },
    });
  } catch (err) { return problem(err instanceof Error ? err.message : String(err)); }
  const options = parsed.values;
  if (options.help === true) {
    process.stdout.write("Usage: vox session start [--user name] [--voice voice] [--port N] [--json] | vox session end --session id | vox listen --session id [--timeout seconds]\nExit codes for listen: 0 request, 3 timeout, 4 no bridge, 5 wrong or ended session, 6 listener busy or cancelled.\n");
    return 0;
  }
  const portOption = options.port ?? process.env["VOX_PORT"];
  const port = parseBridgePort(portOption);
  if (!port.ok) return problem(port.message);
  const sessionId = options.session ?? process.env["VOX_SESSION"];
  if (action !== "start" && !sessionId) return problem("a session ID is required (--session or VOX_SESSION)");
  if (action !== "start" && !z.uuid().safeParse(sessionId).success) return problem("session must be a UUID");
  if (action === "start") {
    if (options.user !== undefined && !userNameSchema.safeParse(options.user).success) return problem("invalid --user name");
    const id = randomUUID();
    const alreadyRunning = await ready(port.port);
    if (alreadyRunning && options.voice !== undefined) return problem("--voice applies when starting a new bridge; the bridge on this port is already running", 2);
    if (!alreadyRunning) {
      const child = spawn(process.execPath, [process.argv[1] ?? "", "start", "--shell-id", id, "--port", String(port.port), "--no-open", ...(options.voice === undefined ? [] : ["--voice", options.voice])], {
        detached: true, stdio: "ignore", env: { ...process.env, VOX_PORT: String(port.port) },
      });
      child.unref();
      for (let attempt = 0; attempt < 40 && !(await ready(port.port)); attempt++) await delay(100);
      if (!(await ready(port.port))) return problem("bridge did not start", 4);
    } else {
      const response = await post(port.port, "/api/shell/start", { sessionId: id });
      if (!response.ok) return problem(`cannot bind shell session: ${await response.text()}`, 5);
    }
    const minted = await mintLink(port.port, options.user ?? null);
    if (minted.code !== 0 && !minted.stderr.includes("remote links are not configured")) {
      await post(port.port, "/api/shell/end", { sessionId: id });
      return problem(minted.stderr.trim(), 1);
    }
    const link = minted.code === 0 ? minted.stdout.split("\n")[0] ?? "" : companionPageUrl(port.port, options.user ?? null);
    if (options.json === true) process.stdout.write(`${JSON.stringify({ sessionId: id, link })}\n`);
    else process.stdout.write(`Session: ${id}\nOpen: ${link}\n`);
    return 0;
  }
  if (!(await ready(port.port))) return problem("bridge is not running", 4);
  if (action === "end") {
    const response = await post(port.port, "/api/shell/end", { sessionId });
    if (!response.ok) return problem("wrong or ended shell session", 5);
    process.stdout.write("Shell session ended.\n");
    return 0;
  }
  const timeout = options.timeout === undefined ? 60 : Number(options.timeout);
  if (options.timeout === "" || !listenInputSchema.safeParse({ session: sessionId, timeout }).success) return problem("timeout must be a whole number from 0 to 600 seconds");
  const response = await post(port.port, "/api/tools/listen", { sessionId, timeout }, (timeout + 5) * 1000);
  if (response.status === 409) return problem("wrong or ended shell session", 5);
  if (!response.ok) return problem(`listen failed (HTTP ${String(response.status)})`, 1);
  const result = listenResultSchema.parse(await response.json());
  if (result.outcome === "timeout") return 3;
  if (result.outcome === "wrong-session") return problem("wrong or ended shell session", 5);
  if (result.outcome !== "request") return problem(result.outcome, 6);
  if (options.json === true) process.stdout.write(`${JSON.stringify(result)}\n`);
  else {
    process.stdout.write(`Request: ${result.request.id}\n`);
    for (const line of result.request.exchange) process.stdout.write(`${line.speaker === "user" ? "User" : "Voice model"}: ${line.text}\n`);
  }
  return 0;
}
