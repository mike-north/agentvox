#!/usr/bin/env node
/**
 * `voice-claude` command line. Two entry points:
 *
 *  - `voice-claude [--session <name|id|pid>] [--port N] [--no-open]` starts the bridge server
 *    bound to a Claude Code session and opens the companion page. When launched by the `/voice`
 *    command from inside a session, `--socket`/`--token`/`--cwd` bind directly.
 *  - `voice-claude probe [--session …] <text>` posts one message into the session's inbox and
 *    prints any reply bytes. This is the feasibility probe for the undocumented inbox format.
 *
 * The OpenAI key comes from `OPENAI_API_KEY`, loaded from the nearest `.env` (current directory
 * upward, then the package root) when not already set.
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { postToSession } from "./claude/inbox.js";
import { boundSessionFromEnv, resolveSession } from "./claude/sessions.js";
import { DEFAULT_CONFIG } from "./config.js";
import type { BoundSession } from "./core/contracts.js";
import { VoiceClaudeServer } from "./server.js";
import { formatSessionCode } from "@voice-claude/relay";

const HERE = dirname(fileURLToPath(import.meta.url));
/** Package root: one level above both `src/` (tsx) and `dist/` (built). */
const PACKAGE_ROOT = resolve(HERE, "..");

/** Name the voice agent uses for the user; overridable for other people's laptops. */
const DEFAULT_USER_NAME = "Mike";

function readVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")) as {
      version?: unknown;
    };
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/** Loads the first `.env` found walking up from `cwd`, then the package root; never throws. */
function loadDotEnv(cwd: string): void {
  if (process.env.OPENAI_API_KEY && process.env.OPENAI_PROJECT_ID) return;
  const candidates: string[] = [];
  let dir = cwd;
  for (let depth = 0; depth < 6; depth += 1) {
    candidates.push(join(dir, ".env"));
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  candidates.push(join(PACKAGE_ROOT, ".env"), join(PACKAGE_ROOT, "..", "..", ".env"));
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      process.loadEnvFile(file);
      return;
    } catch {
      // ignore unreadable env files and keep looking
    }
  }
}

const HELP = `voice-claude ${readVersion()}

Usage:
  voice-claude [options]                 start the bridge and open the companion page
  voice-claude probe [options] <text>    post <text> into the session inbox and print the reply

Session selection (one of):
  --session <name|id|pid>   pick a running interactive Claude Code session
  --socket <path>           bind directly to an inbox socket (used by /voice)
    --token <token>         messaging token exported by the session (optional on macOS)
    --session-id <uuid>     session id, when known
    --cwd <dir>             the session's working directory, when known
  (none)                    the single session running in the current directory

Options:
  --port <n>        HTTP port (default ${String(DEFAULT_CONFIG.port)})
  --voice <name>    GPT-Live voice (default ${DEFAULT_CONFIG.voice})
  --user <name>     how the voice agent addresses you (default ${DEFAULT_USER_NAME})
  --relay <url>     also connect to a hosted relay (wss://host/bridge) and print a session code
  --no-open         do not open the browser
  --version, -v     print the version
  --help, -h        this help
`;

interface ParsedCli {
  readonly command: "start" | "probe";
  readonly text: string;
  readonly session: string | undefined;
  readonly socket: string | undefined;
  readonly token: string | undefined;
  readonly sessionId: string | undefined;
  readonly cwd: string;
  readonly port: number;
  readonly voice: string;
  readonly user: string;
  readonly open: boolean;
  readonly relay: string | undefined;
}

function parseCli(argv: readonly string[]): ParsedCli | "help" | "version" {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      session: { type: "string" },
      socket: { type: "string" },
      token: { type: "string" },
      "session-id": { type: "string" },
      cwd: { type: "string" },
      port: { type: "string" },
      voice: { type: "string" },
      user: { type: "string" },
      "no-open": { type: "boolean" },
      relay: { type: "string" },
      version: { type: "boolean", short: "v" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return "help";
  if (values.version) return "version";
  const [first, ...rest] = positionals;
  const command = first === "probe" ? "probe" : "start";
  const text = (command === "probe" ? rest : positionals).join(" ");
  const port = values.port === undefined ? DEFAULT_CONFIG.port : Number.parseInt(values.port, 10);
  if (!Number.isInteger(port) || port <= 0) throw new Error(`invalid --port: ${values.port ?? ""}`);
  return {
    command,
    text,
    session: values.session,
    socket: values.socket,
    token: values.token,
    sessionId: values["session-id"],
    cwd: values.cwd ?? process.cwd(),
    port,
    voice: values.voice ?? DEFAULT_CONFIG.voice,
    user: values.user ?? process.env.VOICE_CLAUDE_USER_NAME ?? DEFAULT_USER_NAME,
    open: values["no-open"] !== true,
    relay: values.relay,
  };
}

async function resolveBoundSession(cli: ParsedCli): Promise<BoundSession> {
  if (cli.socket !== undefined) {
    return boundSessionFromEnv(
      {
        CLAUDE_CODE_MESSAGING_SOCKET: cli.socket,
        CLAUDE_CODE_MESSAGING_TOKEN: cli.token,
      },
      {
        ...(cli.sessionId !== undefined ? { sessionId: cli.sessionId } : {}),
        cwd: cli.cwd,
      },
    );
  }
  return resolveSession(cli.session, { cwd: cli.cwd });
}

function openBrowser(url: string): void {
  const [cmd, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  execFile(cmd, args, () => {
    // best effort; the URL is printed regardless
  });
}

function log(level: "info" | "warn" | "error", message: string): void {
  const stamp = new Date().toISOString().slice(11, 19);
  const line = `${stamp} ${level.padEnd(5)} ${message}`;
  if (level === "error") process.stderr.write(`${line}\n`);
  else process.stdout.write(`${line}\n`);
}

async function runProbe(cli: ParsedCli): Promise<void> {
  if (cli.text.trim() === "") throw new Error("probe needs a message text");
  const session = await resolveBoundSession(cli);
  log("info", `posting to ${session.label} via ${session.socketPath}`);
  const result = await postToSession(session, cli.text);
  log("info", result.reply === "" ? "posted; no reply bytes" : `reply: ${result.reply.trim()}`);
}

async function runServer(cli: ParsedCli): Promise<void> {
  loadDotEnv(cli.cwd);
  const server = new VoiceClaudeServer({
    config: {
      ...DEFAULT_CONFIG,
      port: cli.port,
      voice: cli.voice,
      openBrowser: cli.open,
      openaiApiKey: process.env.OPENAI_API_KEY ?? null,
      openaiProjectId: process.env.OPENAI_PROJECT_ID ?? null,
      relayUrl: cli.relay ?? null,
    },
    publicDir: join(PACKAGE_ROOT, "public"),
    userName: cli.user,
    log,
  });
  const session = await resolveBoundSession(cli);
  server.bindSession(session);
  const port = await server.listen();
  const url = `http://127.0.0.1:${String(port)}/`;
  log("info", `voice-claude ${readVersion()} listening at ${url}`);
  const relay = server.relay;
  if (relay !== null) {
    log("info", `relay session code: ${formatSessionCode(relay.code)} (enter it on the relay page; expires with this process)`);
  }
  if (process.env.OPENAI_API_KEY === undefined || process.env.OPENAI_API_KEY === "") {
    log("warn", "OPENAI_API_KEY is not set: hooks and the page work, but voice cannot start");
  } else if (process.env.OPENAI_PROJECT_ID === undefined || process.env.OPENAI_PROJECT_ID === "") {
    log(
      "warn",
      "OPENAI_PROJECT_ID is not set: GPT-Live refuses sessions without an explicit project header",
    );
  }
  if (cli.open) openBrowser(url);
  const shutdown = () => {
    log("info", "shutting down");
    void server.close().finally(() => {
      process.exit(0);
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

async function main(): Promise<void> {
  const parsed = parseCli(process.argv.slice(2));
  if (parsed === "help") {
    process.stdout.write(HELP);
    return;
  }
  if (parsed === "version") {
    process.stdout.write(`${readVersion()}\n`);
    return;
  }
  if (parsed.command === "probe") await runProbe(parsed);
  else await runServer(parsed);
}

main().catch((err: unknown) => {
  process.stderr.write(`voice-claude: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
