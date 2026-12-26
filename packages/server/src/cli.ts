#!/usr/bin/env node
/**
 * Node side of the `vox` command line (`bin/vox` hands Node commands here). The bridge startup,
 * inspection and shell session commands meet at this entry point.
 *
 *  - `start [--session <name|id|pid>] [--port N] [--user <name>] [--no-open]` (also the default
 *    when no command is given) starts the bridge server bound to a Claude Code session and opens
 *    the companion page; `--user` (or `VOX_USER_NAME`) only names the user in that page's
 *    address, since the user's name belongs to each call, not to the bridge (a name the page could
 *    not use is left out, with a warning, and never stops the bridge). Call on the band (and
 *    `/agentvox:vox`) sets `VOX_SESSION_HANDOFF=1` with a session id and folder; the start reads
 *    the inbox socket and token from its inherited environment when ownership can be checked; `--socket` binds to an inbox directly using any token in the environment.
 *  - `probe [--session …] <text>` posts one message into the session's inbox and prints any
 *    reply bytes. This is the feasibility probe for the undocumented inbox format.
 *  - `link [--user <name>] [--no-qr]` mints a remote (phone) link through the running bridge and
 *    prints it (`link-command.ts`), with its QR code when stdout is a terminal (`link-qr.ts`). It
 *    needs only the bridge on `VOX_PORT`, so it reads no settings file.
 *  - `stop [--hang-up]` asks the running bridge on `VOX_PORT` to exit and waits for its port to
 *    close (`stop-command.ts`); it refuses while a call is not idle unless `--hang-up` is given.
 *  - `ready` gets a call ready for the Claude Code session running it: binds an idle bridge there
 *    and brings up the page, without starting a call (`ready-command.ts`), the same as the MCP
 *    `ready` tool.
 *  - `doctor` reports what the running bridge is doing from its state snapshot
 *    (`doctor-command.ts`), the same report as the MCP `doctor` tool.
 *    It checks the phone mailbox with this process's storage settings and points out ignored
 *    settings in a project `.env`.
 *  - `ring` asks the running bridge to ring the companion page for the invoking session,
 *    using the same private request and result as the MCP tool.
 *
 * Each command has its own `--help` page.
 *
 * The OpenAI key and project, the phone mailbox's storage settings, the user's name and the log
 * settings come from the shell, and from `~/.agentvox/.env` for any the shell does not set. That is
 * the only `.env` read: never a project's, and never merged into the process's environment.
 *
 * `start` and `probe` record what they do in the event log (`observability/event-log.ts`, in
 * `~/.agentvox/events` unless `VOX_EVENTS_DIR` names another directory); the terminal shows each
 * event as one human line, on stdout, or stderr for errors.
 *
 * The bridge and the session code (the AWS and OpenAI SDKs behind them) are loaded only by the
 * command that runs them, so `--help` and `--version` answer without paying for them.
 */
import { isRecord } from "./util/record.js";
import { optional } from "./util/optional.js";
import { errorMessage } from "./util/error-message.js";
import type { EventSink } from "./observability/events.js";
import { agentToolEnvironment, PHONE_LINK_REFUSAL } from "./link-command.js";
import { runShellCommand } from "./shell/command.js";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { sessionReportSchema } from "@agtvox/contracts";
import { readPackageVersion, staleBuildNote } from "./package-version.js";
import { briefTerminalWorkFromEnv, DEFAULT_CONFIG, standbyEnabledFromEnv } from "./config.js";
import {
  configuredUserName,
  readUserEnvFile,
  rereadVoiceSettings,
  resolveSettings,
  userEnvFilePath,
  voiceSettingsFrom,
  type Settings,
  type UserEnvFile,
} from "./env-file.js";
import { AGENTVOX_HOME, ensurePrivateDir } from "./private-files.js";
import { checkStateDir, PrivateSocketRefusal } from "./private-socket.js";
import { openBrowser } from "./open-browser.js";
import { ringInputSchema } from "@agtvox/contracts";
import { requestRing } from "./ring-command.js";
import {
  EventLog,
  eventsDirFromEnv,
  humanLine,
  newRunId,
  terminalStream,
  transcriptLoggingFromEnv,
} from "./observability/event-log.js";
import type { LoggedEvent } from "./observability/events.js";
import { CallSummarySink } from "./observability/call-summary-sink.js";
import { companionPageUrl } from "./page-url.js";
import { parseBridgePort } from "./bridge-port.js";
import { DOCTOR_HELP, DoctorUsageError, inspectBridge, parseDoctorArgs } from "./doctor-command.js";
import { READY_HELP, ReadyUsageError, parseReadyArgs, readyCall } from "./ready-command.js";
import { READY_STARTUP_ENV, readyStartupRefusal, startBridgeForReady, withRestartLock, type ReadyStartupResult } from "./ready-startup.js";
import { socketFetch } from "./socket-http.js";
import { hangUpCall } from "./hang-up-command.js";
import { LONG_REJOIN_WARNING, phoneRejoinMinutes } from "./mailbox/rejoin-policy.js";
import { STOP_HELP, StopUsageError, parseStopArgs, stopBridge } from "./stop-command.js";
import { LINK_HELP, LinkUsageError, mintLink, parseLinkArgs } from "./link-command.js";
import type { BoundSession } from "./claude/bound-session.js";
import { createCommandRunner, type RunCommand } from "./claude/run-command.js";
import { userNameSetting } from "./core/user-name.js";
import { INVALID_MAILBOX_ENDPOINT, InvalidMailboxEndpointError, storeFromEnv, type S3StoreOptions } from "./mailbox/settings.js";

const HERE = dirname(fileURLToPath(import.meta.url));
/** Package root: one level above both `src/` (tsx) and `dist/` (built). */
const PACKAGE_ROOT = resolve(HERE, "..");

/** How either command picks its Claude Code session; shared by both help pages. */
const SESSION_SELECTION_HELP = `Session selection (one of):
  --session <name|id|pid>   pick a running interactive Claude Code session
  --socket <path>           bind directly to an inbox socket
    CLAUDE_CODE_MESSAGING_TOKEN in the environment supplies the inbox token, when needed
    --session-id <uuid>     session id, when known
  --cwd <dir>               the session's working directory, when known
  (none)                    the single session running in the current directory
                            (or, failing that, in a parent directory)
`;

/** `vox start --help` (and `vox --help` from the Node side): the bridge and its options. */
const START_HELP = `Agent Vox ${readPackageVersion()}

Usage:
  vox start [options]                 start the bridge and open the companion page
  vox probe [options] <text>          post <text> into the session as a message, as a
                                      connection check, and print any reply (vox probe --help)
  vox link [options]                  mint a link for one phone call through the running
                                      bridge and print it (vox link --help)
  vox doctor                          report what the running bridge is doing (vox doctor --help)
  vox ring                            ring the companion page for this session (vox ring --help)
  vox ready                           get a call ready for this Claude Code session, without
                                      starting it (vox ready --help)
  vox stop [--hang-up]                stop the running bridge (vox stop --help)

The bridge binds to a running interactive Claude Code session. Usually Call on the band
above that session's prompt (or /agentvox:vox) starts it for you; vox start is for starting it
by hand.

${SESSION_SELECTION_HELP}
Options:
  --port <n>        HTTP port (default ${String(DEFAULT_CONFIG.port)}); the plugin's hooks report only to ${String(DEFAULT_CONFIG.port)},
                    so a bridge on another port gets no hook events
  --voice <name>    GPT-Live voice (default ${DEFAULT_CONFIG.voice})
  --user <name>     name the voice agent calls you, added to the page address
                    as ?user=<name> (or set VOX_USER_NAME); without it, "the user"
  --no-open         do not open the browser
  --version, -v     print the version
  --help, -h        this help
`;

/**
 * `vox probe --help`. Probe is a real write into someone's session, so the page says so plainly,
 * along with what it needs, what it prints and how it exits.
 */
const PROBE_HELP = `Agent Vox ${readPackageVersion()}

Usage:
  vox probe [session options] <text>

Posts <text> into a running interactive Claude Code session through that session's inbox
socket, as a connection check. The text arrives as a real message typed into the session:
Claude reads it and acts on it like anything you type there, so send something harmless.

It needs that session to be running (it finds one as below); it does not need the bridge, the
companion page or an OpenAI key, and it does not speak anything.

${SESSION_SELECTION_HELP}
Output (stdout, two log lines, also recorded in the event log):
  ... probe.posting posting to <session> via <socket path>
  ... probe.posted posted; no reply bytes   or   ... probe.posted reply: <what the socket wrote back>

Exit status: 0 when the message was written to the socket; 1 when no session was found, the
text is empty or the post failed, with the reason on stderr.
`;

interface ParsedCli {
  readonly command: "start" | "probe";
  readonly text: string;
  readonly session: string | undefined;
  readonly socket: string | undefined;
  readonly sessionId: string | undefined;
  readonly cwd: string;
  readonly port: number;
  readonly voice: string;
  /** `--user` as given (read once `.env` has been read, which may supply the name instead). */
  readonly user: string | undefined;
  readonly open: boolean;
  readonly shellId?: string;
}

/** A request for one command's help page. */
interface HelpRequest {
  readonly help: ParsedCli["command"];
}

function parseCli(argv: readonly string[]): ParsedCli | HelpRequest | "version" {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      session: { type: "string" },
      socket: { type: "string" },
      "session-id": { type: "string" },
      cwd: { type: "string" },
      port: { type: "string" },
      voice: { type: "string" },
      user: { type: "string" },
      "no-open": { type: "boolean" },
      "shell-id": { type: "string" },
      version: { type: "boolean", short: "v" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [first, ...rest] = positionals;
  // `start` may be named or implied, so `node dist/cli.js --port …` keeps working.
  const command = first === "probe" ? "probe" : "start";
  if (values.help) return { help: command };
  if (values.version) return "version";
  if (first !== undefined && first !== "probe" && first !== "start") throw new Error(`unknown command: ${first}`);
  if (command === "start" && rest.length > 0) throw new Error(`unexpected argument: ${rest.join(" ")}`);
  const text = command === "probe" ? rest.join(" ") : "";
  const port = parseBridgePort(values.port);
  if (!port.ok) throw new Error(`invalid --port: ${values.port ?? ""}`);
  return {
    command,
    text,
    session: values.session,
    socket: values.socket,
    sessionId: values["session-id"],
    cwd: values.cwd ?? process.cwd(),
    port: port.port,
    voice: values.voice ?? DEFAULT_CONFIG.voice,
    user: values.user,
    open: values["no-open"] !== true,
    ...optional({ shellId: values["shell-id"] }),
  };
}

/**
 * Resolves the session the CLI binds. The lookup runs through `runCommand` so that a runner the
 * caller later closes stops it too.
 */
async function resolveBoundSession(cli: ParsedCli, runCommand?: RunCommand, emit?: EventSink): Promise<BoundSession> {
  const { boundSessionFromEnv, resolveSession } = await import("./claude/sessions.js");
  if (process.env["VOX_SESSION_HANDOFF"] === "1") {
    const { socketValidationSupported, validateSessionSocket } = await import("./claude/session-report.js");
    if (!(await socketValidationSupported())) return resolveSession(cli.sessionId, { cwd: cli.cwd, ...optional({ runCommand, emit }) });
    const socket = process.env["CLAUDE_CODE_MESSAGING_SOCKET"];
    const token = process.env["CLAUDE_CODE_MESSAGING_TOKEN"];
    if ((!socket || !token) && cli.sessionId !== undefined) {
      const session = await resolveSession(cli.sessionId, { cwd: cli.cwd, ...optional({ runCommand, emit }) });
      if (session.sessionId !== cli.sessionId) throw new Error("Can't identify the invoking session.");
      await validateSessionSocket(session.socketPath, optional({ runCommand }));
      return session;
    }
    if (!socket || !token || !cli.sessionId) throw new Error("Can't identify this session's inbox. Check the session and try again.");
    await validateSessionSocket(socket, optional({ runCommand }));
    return boundSessionFromEnv(
      { CLAUDE_CODE_MESSAGING_SOCKET: socket, CLAUDE_CODE_MESSAGING_TOKEN: token },
      { sessionId: cli.sessionId, cwd: cli.cwd, ...optional({ runCommand }) },
    );
  }
  if (cli.socket !== undefined) {
    return boundSessionFromEnv(
      {
        CLAUDE_CODE_MESSAGING_SOCKET: cli.socket,
        CLAUDE_CODE_MESSAGING_TOKEN: process.env["CLAUDE_CODE_MESSAGING_TOKEN"],
      },
      {
        ...optional({ sessionId: cli.sessionId }),
        cwd: cli.cwd,
      },
    );
  }
  return resolveSession(cli.session, { cwd: cli.cwd, ...optional({ runCommand, emit }) });
}

/**
 * Writes an event to the terminal as its human line. The line starts with the full UTC instant,
 * not just the time of day: the launcher appends stdout to one file across restarts and days, and
 * a line must date itself.
 */
function printEvent(e: LoggedEvent): void {
  const stream = terminalStream(e.level);
  if (stream === null) return;
  (stream === "stderr" ? process.stderr : process.stdout).write(`${humanLine(e)}\n`);
}

/**
 * The event log for this process: the events directory from `settings`, printed as it goes. The
 * state directory (`~/.agentvox`) is created owner-only here; an existing one's mode is left alone.
 */
function openEventLog(
  run: string,
  settings: Readonly<Record<string, string | undefined>> = process.env,
  sinks: readonly ((event: LoggedEvent) => void)[] = [],
): EventLog {
  const dir = eventsDirFromEnv(settings);
  ensurePrivateDir(AGENTVOX_HOME);
  return new EventLog({ dir, run, sinks: [printEvent, ...sinks] });
}

async function runProbe(cli: ParsedCli): Promise<void> {
  if (cli.text.trim() === "") throw new Error("probe needs a message text");
  const session = await resolveBoundSession(cli);
  const events = openEventLog(newRunId());
  try {
    events.emit({
      level: "info",
      src: "cli",
      kind: "probe.posting",
      msg: `posting to ${session.label} via ${session.socketPath}`,
      ...optional({ ids: session.sessionId === null ? undefined : { session: session.sessionId } }),
      data: { label: session.label, socket: session.socketPath },
    });
    const { postToSession } = await import("./claude/inbox.js");
    const result = await postToSession(session, cli.text);
    events.emit({
      level: "info",
      src: "cli",
      kind: "probe.posted",
      msg: result.reply === "" ? "posted; no reply bytes" : `reply: ${result.reply.trim()}`,
      ...optional({ ids: session.sessionId === null ? undefined : { session: session.sessionId } }),
      data: { replyBytes: Buffer.byteLength(result.reply) },
    });
  } finally {
    await events.close();
  }
}

/**
 * The user name for the page address: `--user`, else `VOX_USER_NAME` (shell, else settings file), else none.
 * An empty value names nobody. A name the page could not use never stops the bridge (Call and
 * `/agentvox:vox` start it through here with the session's environment): it is left out of the
 * address with a warning that says why, and the call says "the user".
 */
function pageUserName(
  flag: string | undefined,
  shell: Readonly<Record<string, string | undefined>>,
  file: Settings,
): string | null {
  const setting = flag !== undefined ? userNameSetting(flag, "--user") : configuredUserName(shell, file.VOX_USER_NAME);
  if (setting.notUsed !== null) process.stderr.write(`vox: ${setting.notUsed}\n`);
  return setting.name;
}

/** Reports a settings read and whether permissions needed attention, without logging values. */
function reportSettingsRead(emit: EventSink, userEnv: UserEnvFile): void {
  const message =
    userEnv.file === null
      ? `.env: none found at ${userEnvFilePath()}; using the shell's environment only`
      : userEnv.permissions === "tightened"
        ? `.env: read ${userEnv.file}; other users could read it, so it was narrowed to your account (treat its keys as seen)`
        : userEnv.permissions === "exposed"
          ? `.env: read ${userEnv.file} (other users may still be able to read it because permissions could not be narrowed). Restrict access and treat its keys as seen.`
          : `.env: read ${userEnv.file}`;
  emit({
    level: userEnv.permissions === "tightened" || userEnv.permissions === "exposed" ? "warn" : "info",
    src: "cli",
    kind: "bridge.env-file",
    msg: message,
    data: { path: userEnv.file },
  });
}

/**
 * The shell session a bridge started by `vox session start` was spawned for, while that command
 * still holds the startup channel; undefined for every other bridge. Set once, as the bridge
 * starts, so a failure anywhere in start-up can be reported back (see {@link reportShellStartFailure}).
 */
let startupShellId: string | undefined;

/** The longest reason `vox session start` accepts from its bridge; a longer one is shortened to fit. */
const SHELL_START_REASON_MAX = 1000;

/**
 * Tells the `vox session start` that spawned this bridge why it is not starting. That command
 * discards the bridge's own output, so without this the person or agent who ran it reads only
 * that the bridge did not start. Resolves once the message is sent, or at once for a bridge with
 * no startup channel.
 */
function reportShellStartFailure(message: string): Promise<void> {
  const send = process.send?.bind(process);
  const sessionId = startupShellId;
  if (!process.connected || send === undefined || sessionId === undefined) return Promise.resolve();
  // One report per start: a refusal reported where it happens is not reported again on the way out.
  startupShellId = undefined;
  const reason = message.length > SHELL_START_REASON_MAX ? `${message.slice(0, SHELL_START_REASON_MAX - 1)}…` : message;
  return new Promise((resolve) => {
    send({ type: "shell-start-failed", sessionId, message: reason }, () => { resolve(); });
  });
}

/** Runs the bridge. Ready starts it unbound so the ordinary queued Ready choice owns binding. */
async function runServer(cli: ParsedCli, readyStartup: boolean): Promise<void> {
  startupShellId = process.send === undefined ? undefined : cli.shellId;
  // The socket's identity rests on this directory. Check it before reading settings or opening
  // logs, which may otherwise narrow its mode and conceal an unsafe pre-existing directory.
  if (process.platform !== "win32") checkStateDir(AGENTVOX_HOME, process.getuid?.() ?? -1);
  // The user's settings file fills in what the shell does not set; it is read, never merged into
  // `process.env`, and a later re-read keeps the shell's values and takes the rest from the file
  // as it is then.
  const shell = process.env;
  const userEnv = readUserEnvFile();
  const settings = resolveSettings(shell, userEnv.values);
  const voiceSettings = voiceSettingsFrom(settings);
  if (readyStartup) {
    const refusal = readyStartupRefusal(shell);
    if (refusal !== null) throw new Error(refusal);
  }
  const rejoinMinutes = phoneRejoinMinutes(settings.VOX_PHONE_REJOIN_MINUTES);
  if (rejoinMinutes > 1440) process.stderr.write(`vox: ${LONG_REJOIN_WARNING}\n`);
  const userName = pageUserName(cli.user, shell, userEnv.values);
  let mailbox: S3StoreOptions | null = null;
  let mailboxEndpointInvalid = false;
  try {
    mailbox = storeFromEnv(settings);
  } catch (err) {
    if (!(err instanceof InvalidMailboxEndpointError)) throw err;
    mailboxEndpointInvalid = true;
  }
  const { AgentVoxServer } = await import("./server.js");
  const run = newRunId();
  const summaries = new CallSummarySink(join(eventsDirFromEnv(settings), "summaries"));
  const events = openEventLog(run, settings, [(event) => { summaries.record(event); }]);
  const commands = createCommandRunner();
  const server = new AgentVoxServer({
    commands,
    showRingPage: (port) => { openBrowser(companionPageUrl(port, userName)); },
    config: {
      ...DEFAULT_CONFIG,
      port: cli.port,
      voice: cli.voice,
      openBrowser: cli.open,
      ...voiceSettings,
      mailbox,
      mailboxEndpointInvalid,
      phoneRejoinMinutes: rejoinMinutes,
      logTranscript: transcriptLoggingFromEnv(settings),
      standbyEnabled: standbyEnabledFromEnv(settings),
      briefTerminalWork: briefTerminalWorkFromEnv(settings),
    },
    publicDir: join(PACKAGE_ROOT, "public"),
    home: homedir(),
    emit: events.emit,
    run,
    rereadVoiceSettings: () => rereadVoiceSettings(shell, undefined, (file) => {
      if (file.permissions === "tightened" || file.permissions === "exposed") reportSettingsRead(events.emit, file);
    }),
    exit: () => {
      shutdown();
    },
  });
  // Installed before anything is awaited, so a stop that arrives during start-up still records
  // the bridge stopping and flushes the log.
  const lifecycle = { stopping: false };
  const shutdown = () => {
    if (lifecycle.stopping) return;
    lifecycle.stopping = true;
    events.emit({ level: "info", src: "cli", kind: "bridge.stopped", msg: "shutting down", data: {} });
    void server
      .close()
      .then(() => events.close())
      .then(() => summaries.flush())
      .finally(() => {
        process.exit(0);
      });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  process.once("SIGHUP", shutdown);
  // The detached shell child stays provisionally owned until the parent delivers its join URL.
  // IPC also reports an abrupt parent exit without signalling a bridge that may hold a call.
  const ownedShellId = startupShellId;
  let listening = false;
  let committed = false;
  const abandon = (): void => {
    if (listening && !committed && ownedShellId !== undefined && server.abandonStartup(ownedShellId)) shutdown();
  };
  if (ownedShellId !== undefined) {
    process.once("disconnect", abandon);
    process.on("message", (value: unknown) => {
      if (!isRecord(value) ||
          value["type"] !== "shell-commit" || value["sessionId"] !== ownedShellId) return;
      committed = true;
      if (process.connected) process.disconnect();
    });
  }
  let session: BoundSession | null = null;
  try {
    if (cli.shellId === undefined && !readyStartup) session = await resolveBoundSession(cli, commands.run, events.emit);
  } catch (err) {
    // A stop that arrived mid-lookup ended the lookup; the shutdown it started exits the process.
    if (lifecycle.stopping) return;
    await events.close();
    throw err;
  }
  if (cli.shellId !== undefined && !(await server.startShellSession(cli.shellId))) {
    throw new Error("Could not bind the requested startup shell session");
  }
  const { socketValidationSupported } = await import("./claude/session-report.js");
  const moduleReported = process.env["VOX_SESSION_HANDOFF"] === "1" && await socketValidationSupported() &&
    Boolean(process.env["CLAUDE_CODE_MESSAGING_SOCKET"] && process.env["CLAUDE_CODE_MESSAGING_TOKEN"]);
  const ringStartup = process.env["VOX_RING_STARTUP"] === "1";
  const listingBased = !moduleReported && cli.socket === undefined;
  if (session !== null && ringStartup) server.prepareRingStartup(session, listingBased);
  let port: number;
  try {
    // Like the band's launcher, the child can take inbox credentials from the session
    // environment. The first plugin report supersedes this initial report.
    const inheritedInbox = readyStartup ? sessionReportSchema.safeParse({
      sessionId: shell["CLAUDE_CODE_SESSION_ID"], cwd: cli.cwd,
      socketPath: shell["CLAUDE_CODE_MESSAGING_SOCKET"], token: shell["CLAUDE_CODE_MESSAGING_TOKEN"],
      sequence: 0,
    }).data : undefined;
    port = await server.listen(inheritedInbox);
  } catch (err) {
    if (!(err instanceof PrivateSocketRefusal)) throw err;
    // The refusal is the user's whole answer: logged once, as an error the terminal also shows.
    events.emit({ level: "error", src: "cli", kind: "bridge.start-refused", msg: err.message, data: { reason: err.reason } });
    await reportShellStartFailure(err.message);
    await events.close();
    await summaries.flush();
    if (readyStartup) throw err;
    process.exit(1);
  }
  listening = true;
  if (ownedShellId !== undefined) {
    if (process.connected) process.send?.({ type: "shell-ready", sessionId: ownedShellId }, (err) => { if (err) abandon(); });
    else abandon();
    if (lifecycle.stopping) return;
  }
  // A shell child commits its binding before listening. The ordinary startup log opens before
  // recording the Claude binding.
  const version = readPackageVersion();
  const socket = server.socketPath;
  events.emit({
    level: "info",
    src: "cli",
    kind: "bridge.started",
    msg: `Agent Vox ${version} listening at http://127.0.0.1:${String(port)}/`,
    data: { version, port, socket, pid: process.pid },
  });
  if (session !== null && !ringStartup) server.bindSession(session, { moduleReported, listingBased });
  const url = companionPageUrl(port, userName);
  events.emit({ level: "info", src: "cli", kind: "bridge.page-url", msg: `companion page: ${url}`, data: { url } });
  reportSettingsRead(events.emit, userEnv);
  events.emit({
    level: mailboxEndpointInvalid ? "warn" : "info",
    src: "cli",
    kind: "bridge.remote-links",
    msg:
      mailboxEndpointInvalid
        ? `remote links: off. ${INVALID_MAILBOX_ENDPOINT}`
        : mailbox === null
          ? "remote links: off (set VOX_MAILBOX_BUCKET and AWS_REGION)"
          : `remote links: enabled (bucket ${mailbox.bucket})`,
    data: { bucket: mailbox?.bucket ?? null },
  });
  if (settings.OPENAI_API_KEY === undefined || settings.OPENAI_API_KEY === "") {
    events.emit({
      level: "warn",
      src: "cli",
      kind: "bridge.config-missing",
      msg: "OPENAI_API_KEY is not set: hooks and the page work, but voice cannot start",
      data: { name: "OPENAI_API_KEY" },
    });
  } else if (settings.OPENAI_PROJECT_ID === undefined || settings.OPENAI_PROJECT_ID === "") {
    events.emit({
      level: "warn",
      src: "cli",
      kind: "bridge.config-missing",
      msg: "OPENAI_PROJECT_ID is not set: GPT-Live refuses sessions without an explicit project header",
      data: { name: "OPENAI_PROJECT_ID" },
    });
  }
  if (readyStartup) await reportReadyStartup(null);
  else if (cli.open) openBrowser(url);
}

/** Acknowledges listener readiness or refusal before the detached child leaves the channel. */
function reportReadyStartup(refusal: string | null): Promise<void> {
  const result: ReadyStartupResult = { type: "ready-startup", refusal };
  return new Promise((resolve) => {
    if (process.send === undefined || !process.connected) resolve();
    else process.send(result, () => { resolve(); });
  });
}

/**
 * `vox link`: prints the minted link, or the reason there is none, and sets the exit status. A
 * usage error prints the link usage and exits 2, as `vox say`'s do.
 */
async function runLink(argv: readonly string[]): Promise<void> {
  let request;
  try {
    request = parseLinkArgs(argv, process.env);
  } catch (err) {
    if (!(err instanceof LinkUsageError)) throw err;
    process.stderr.write(`vox: ${err.message}\n${LINK_HELP}`);
    process.exitCode = 2;
    return;
  }
  if (request.help) {
    process.stdout.write(LINK_HELP);
    return;
  }
  // Claude Code marks its tool children. The terminal stays available, but minting from
  // that inherited agent environment must be requested through the direct user command.
  if (agentToolEnvironment(process.env)) {
    process.stderr.write(`vox: ${PHONE_LINK_REFUSAL}\n`);
    process.exitCode = 1;
    return;
  }
  if (request.warning !== undefined) process.stderr.write(`vox: ${request.warning}\n`);
  const port = parseBridgePort(process.env["VOX_PORT"]);
  if (!port.ok) {
    refuseVoxPort(port.message);
    return;
  }
  const outcome = await mintLink(port.port, request.user);
  process.stdout.write(outcome.stdout);
  process.stderr.write(outcome.stderr);
  process.exitCode = outcome.code;
  // The QR code is for a person looking at the terminal; a program reading the output gets the
  // link text alone. A code that cannot be drawn never fails a link that was minted.
  if (outcome.link !== undefined && !request.noQr && process.stdout.isTTY) {
    try {
      // Loaded only here: the encoder is a dependency the other commands never need.
      const { presentLinkQr } = await import("./link-qr.js");
      process.stdout.write(presentLinkQr(outcome.link, { env: process.env }).text);
    } catch (err) {
      process.stderr.write(`vox: could not save the QR code: ${errorMessage(err)}\n`);
    }
  }
}

/** A set `VOX_PORT` that is not a port: say what is wrong and exit 2 (a configuration error), doing nothing else. */
function refuseVoxPort(message: string): void {
  process.stderr.write(`vox: ${message}\n`);
  process.exitCode = 2;
}

/**
 * `vox doctor`: prints the bridge's report, or the reason there is none, and sets the exit status.
 * A usage error prints the doctor usage and exits 2, as `vox link`'s do.
 */
async function runDoctor(argv: readonly string[]): Promise<void> {
  let request;
  try {
    request = parseDoctorArgs(argv);
  } catch (err) {
    if (!(err instanceof DoctorUsageError)) throw err;
    process.stderr.write(`vox: ${err.message}\n${DOCTOR_HELP}`);
    process.exitCode = 2;
    return;
  }
  if (request.help) {
    process.stdout.write(DOCTOR_HELP);
    return;
  }
  const port = parseBridgePort(process.env["VOX_PORT"]);
  if (!port.ok) {
    refuseVoxPort(port.message);
    return;
  }
  const outcome = await inspectBridge(port.port);
  if (outcome.ok) {
    process.stdout.write(`${outcome.report}\n`);
    return;
  }
  process.stderr.write(`vox: ${outcome.message}\n`);
  process.exitCode = 1;
}

/**
 * `vox ready`: gets a call ready for this Claude Code session (see `ready-command.ts`), prints
 * what happened and sets the exit status. A usage error prints the ready usage and exits 2.
 */
async function runReady(argv: readonly string[]): Promise<void> {
  let request;
  try {
    request = parseReadyArgs(argv);
  } catch (err) {
    if (!(err instanceof ReadyUsageError)) throw err;
    process.stderr.write(`vox: ${err.message}\n${READY_HELP}`);
    process.exitCode = 2;
    return;
  }
  if (request.help) {
    process.stdout.write(READY_HELP);
    return;
  }
  const port = parseBridgePort(process.env["VOX_PORT"]);
  if (!port.ok) {
    refuseVoxPort(port.message);
    return;
  }
  const sessionId = process.env["CLAUDE_CODE_SESSION_ID"];
  const outcome = await readyCall(port.port, sessionId === undefined || sessionId === "" ? null : sessionId, {
    fetch: socketFetch(port.port),
    start: (signal) => startBridgeForReady(fileURLToPath(import.meta.url), port.port, signal),
    stop: () => stopBridge(port.port, false),
    startRefusal: () => readyStartupRefusal(),
    exclusive: (work) => withRestartLock(port.port, work),
    open: (url) => { openBrowser(url); },
  });
  (outcome.ok ? process.stdout : process.stderr).write(`${outcome.ok ? "" : "vox: "}${outcome.text}\n`);
  process.exitCode = outcome.ok ? 0 : 1;
}

/**
 * `vox stop`: prints what happened and sets the exit status. A usage error prints the stop usage
 * and exits 2, as `vox link`'s do.
 */
async function runStop(argv: readonly string[]): Promise<void> {
  let request;
  try {
    request = parseStopArgs(argv);
  } catch (err) {
    if (!(err instanceof StopUsageError)) throw err;
    process.stderr.write(`vox: ${err.message}\n${STOP_HELP}`);
    process.exitCode = 2;
    return;
  }
  if (request.help) {
    process.stdout.write(STOP_HELP);
    return;
  }
  const port = parseBridgePort(process.env["VOX_PORT"]);
  if (!port.ok) {
    refuseVoxPort(port.message);
    return;
  }
  const outcome = await stopBridge(port.port, request.hangUp, { env: process.env });
  process.stdout.write(outcome.stdout);
  process.stderr.write(outcome.stderr);
  process.exitCode = outcome.code;
}

/** Human-facing hang-up uses the launcher surface and never starts or stops the bridge. */
async function runHangUp(argv: readonly string[]): Promise<void> {
  const usage = "Usage: vox hang-up\nEnd the current call from your terminal.\n";
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    process.stdout.write(usage);
    return;
  }
  if (argv.length !== 0) {
    process.stderr.write(usage);
    process.exitCode = 2;
    return;
  }
  if (agentToolEnvironment(process.env)) {
    process.stderr.write("vox: run vox hang-up from your own terminal.\n");
    process.exitCode = 1;
    return;
  }
  const port = parseBridgePort(process.env["VOX_PORT"]);
  if (!port.ok) {
    refuseVoxPort(port.message);
    return;
  }
  const result = await hangUpCall(port.port);
  (result.ok ? process.stdout : process.stderr).write(`${result.ok ? "" : "vox: "}${result.message}\n`);
  process.exitCode = result.ok ? 0 : 1;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  // A stale checkout build is said once per command, on stderr so no result is altered.
  // doctor reports it in its own text, on both surfaces, so it is not said twice there.
  const stale = argv[0] === "doctor" ? null : staleBuildNote();
  if (stale !== null) process.stderr.write(`vox: note: ${stale}\n`);
  if (argv[0] === "ring") {
    const args = argv.slice(1);
    if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
      process.stdout.write("Usage: vox ring\nRing the companion page for the invoking session. Press Start call on the page to connect.\n");
      return;
    }
    if (!ringInputSchema.safeParse(args.length === 0 ? {} : args).success) {
      process.stderr.write("vox: ring takes no arguments. See vox ring --help.\n");
      process.exitCode = 2;
      return;
    }
    const port = parseBridgePort(process.env["VOX_PORT"]);
    if (!port.ok) {
      refuseVoxPort(port.message);
      return;
    }
    const result = await requestRing(port.port, process.env["CLAUDE_CODE_SESSION_ID"] ?? null);
    (result.ok ? process.stdout : process.stderr).write(`${result.message}\n`);
    process.exitCode = result.ok ? 0 : 1;
    return;
  }
  if (argv[0] === "session" || argv[0] === "listen") {
    process.exitCode = await runShellCommand(argv);
    return;
  }
  if (argv[0] === "stop") {
    await runStop(argv.slice(1));
    return;
  }
  if (argv[0] === "hang-up") {
    await runHangUp(argv.slice(1));
    return;
  }
  if (argv[0] === "doctor") {
    await runDoctor(argv.slice(1));
    return;
  }
  if (argv[0] === "link") {
    await runLink(argv.slice(1));
    return;
  }
  if (argv[0] === "ready") {
    await runReady(argv.slice(1));
    return;
  }
  const parsed = parseCli(argv);
  if (parsed === "version") {
    process.stdout.write(`${readPackageVersion()}\n`);
    return;
  }
  if ("help" in parsed) {
    process.stdout.write(parsed.help === "probe" ? PROBE_HELP : START_HELP);
    return;
  }
  if (parsed.command === "probe") {
    await runProbe(parsed);
    return;
  }
  // A caller that disappears during startup must still leave an unbound bridge.
  const readyStartup = process.env[READY_STARTUP_ENV] === "1";
  try {
    await runServer(parsed, readyStartup);
  } catch (err) {
    if (readyStartup) await reportReadyStartup(errorMessage(err));
    throw err;
  }
}

main().catch(async (err: unknown) => {
  process.stderr.write(`vox: ${errorMessage(err)}\n`);
  await reportShellStartFailure(errorMessage(err));
  process.exit(1);
});
