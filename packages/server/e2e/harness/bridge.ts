/**
 * Composes a real Agent Vox bridge for one loop run, on a test port, from a chosen checkout.
 *
 * It mirrors `runServer` in `src/cli.ts` (event log, settings, listen, bind). The event log goes
 * to the run's directory. Tier A injects a voice stand-in through `liveSessionDeps`. Named Tier B
 * probes can override the idle timeout and observe the real sideband through the same seam.
 *
 * The bridge's code is loaded from `checkout` (by default this one), so the loop on one branch can
 * exercise another branch's bridge without stacking on it. Types come from this checkout; the
 * seam's shape is shared by every branch that has the `liveSessionDeps` option.
 *
 * The bridge is given an exit, as `vox start` gives it one, so its stop route is mounted and a
 * scenario can stop it the way a person does (`bridge-stop.ts`); the runner's own teardown then
 * finds it closed already. The exit closes the bridge; it never ends the run.
 *
 * A phone-link run also hands the bridge a mailbox: the run's LocalStack bucket in `config.mailbox`
 * and a store aimed at LocalStack through the `mailboxStore` seam (`localstack.ts`), so the bridge
 * mints and answers through its own mailbox code without reaching AWS. Other runs keep remote
 * links off (`mailbox: null`), as a bridge started without a bucket does.
 *
 * The bridge runs in the runner's own process, outside the scratch session's kernel rule and port
 * guard, so it is handed a command runner that refuses the programs the bridge uses to find and
 * raise browser tabs (`pgrep`, `osascript`): a run never drives the developer's own browsers, and
 * the bridge reads every tab search as finding none. Everything else it runs (session discovery,
 * socket checks) runs as usual. The runner is this checkout's; a checkout whose bridge has no
 * `commands` option ignores it.
 *
 * Invariants: it never listens on the default port (7331); in Tier A it never reads
 * `~/.agentvox/.env`, so no key is loaded; and the bridge's home is the run's throwaway one
 * (`bridge-home.ts`), never the user's, so a bridge with a private socket puts it, and its state
 * directory, there. A checkout whose bridge takes no `home` ignores it.
 */
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { CommentaryAppendEvent, CommentaryAppendedEvent, OutputTranscriptDeltaEvent } from "openai/resources/live/live";
import type { connectSideband as ConnectSideband, createOpenAiClient as CreateOpenAiClient } from "../../src/openai/live-session.js";
import type { AgentVoxServer, AgentVoxServerOptions } from "../../src/server.js";
import { DEFAULT_PORT, type DEFAULT_CONFIG as DefaultConfig } from "../../src/config.js";
import { type CommandRunner, createCommandRunner } from "../../src/claude/run-command.js";
import type { EventLog as EventLogClass } from "../../src/observability/event-log.js";
import type { resolveSession as ResolveSession } from "../../src/claude/sessions.js";
import type { readUserEnvFile as ReadUserEnvFile, resolveSettings as ResolveSettings, rereadVoiceSettings as RereadVoiceSettings, voiceSettingsFrom as VoiceSettingsFrom } from "../../src/env-file.js";
import type { LiveSessionDeps, SidebandLike } from "../../src/openai/live-session.js";
import type { LoggedEvent } from "../../src/observability/events.js";
import type { MailboxStore } from "./localstack.js";
import { StandbySideband } from "./standby-sideband.js";

/** The port every user's bridge listens on, and the one the loop must never use. */
export const LIVE_BRIDGE_PORT = DEFAULT_PORT;

/** Sideband evidence for scenarios that compare commentary acceptance with speech on the same clock. */
export type VoiceTimelineEvent = CommentaryAppendEvent | CommentaryAppendedEvent | OutputTranscriptDeltaEvent;

/** A bridge the loop started, and how to stop it. */
export interface RunningBridge {
  readonly port: number;
  /**
   * Where the bridge listens privately, read from its `socketPath` once it listens: null for a
   * bridge with no private socket (a checkout from before it, or a platform without one).
   */
  readonly socketPath: string | null;
  readonly server: AgentVoxServer;
  readonly run: string;
  /** Every event the bridge recorded so far, in order, as its log file holds them. */
  readonly events: readonly LoggedEvent[];
  /** Raw timing and append evidence from a standby probe's sideband. */
  readonly standby?: StandbySideband;
  /** The latest call's sideband evidence, kept in memory only when requested. */
  readonly voiceTimeline: readonly VoiceTimelineEvent[];
  /**
   * Binds the bridge to the Claude Code session with this id (looked up as `vox start` does) and
   * returns the session's pid, which names its inbox socket.
   */
  bind(sessionId: string): Promise<number>;
  /** Closes the bridge and flushes its event log; every call after the first awaits the same close. */
  close(): Promise<void>;
  /**
   * Whether the bridge has exited because a stop it agreed to (`POST /api/bridge/stop`, what
   * `vox stop` sends) told it to, rather than the runner closing it.
   */
  readonly exitedOnStop: boolean;
  /** Whether the bridge has finished closing (its listeners shut and its event log flushed). */
  readonly closed: boolean;
}

/** Programs the bridge uses only to find and raise browser tabs, which a run's bridge never runs. */
export const BROWSER_AUTOMATION_PROGRAMS: ReadonlySet<string> = new Set(["pgrep", "osascript"]);

/**
 * Wraps the bridge's command runner so that it refuses {@link BROWSER_AUTOMATION_PROGRAMS},
 * starting nothing, and runs every other command through `inner`.
 */
export function withoutBrowserAutomation(inner: CommandRunner): CommandRunner {
  return {
    run: (file, args, signal) =>
      BROWSER_AUTOMATION_PROGRAMS.has(basename(file))
        ? Promise.reject(new Error(`the call loop's bridge does not run ${basename(file)}: it never automates the developer's browsers`))
        : inner.run(file, args, signal),
    close: () => inner.close(),
  };
}

/** Imports one module of the checkout's server source. */
async function load<T>(checkout: string, path: string): Promise<T> {
  return (await import(pathToFileURL(join(checkout, "packages/server/src", path)).href)) as T;
}

/** The voice-session functions of the checkout whose bridge the loop is exercising. */
export function loadLiveSessionForCheckout(checkout: string): Promise<{ readonly connectSideband: typeof ConnectSideband; readonly createOpenAiClient: typeof CreateOpenAiClient }> {
  return load(checkout, "openai/live-session.ts");
}

/** Options for {@link startBridge}. */
export interface StartBridgeOptions {
  /** Repository root whose bridge runs. */
  readonly checkout: string;
  readonly port: number;
  /** Where the bridge's JSONL event log goes. */
  readonly eventsDir: string;
  /** The bridge's home: the run's own, from `makeBridgeHome`, never the user's. */
  readonly home: string;
  /** The voice stand-in's seam (Tier A), or null for OpenAI's real API (Tier B). */
  readonly liveSessionDeps: LiveSessionDeps | null;
  /** Scenario-only instructions for the real voice session. */
  readonly voiceInstructions?: string;
  readonly standbyProbe?: { readonly idleTimeoutS: number };
  /** Enable speech-wake standby with the product timeout. */
  readonly standbyEnabled?: boolean;
  /** Let the work brief quote terminal work. */
  readonly briefTerminalWork?: boolean;
  /** Whether the run records transcript text; existing scenarios opt in by default. */
  readonly logTranscript?: boolean;
  /** Record the call's commentary and speech timings for a Tier B scenario. */
  readonly recordVoiceTimeline?: boolean;
  /**
   * The phone-link mailbox: where its objects live and the store that reaches them. Absent, the
   * bridge has no remote links.
   */
  readonly mailbox?: { readonly config: { readonly bucket: string; readonly region: string }; readonly store: MailboxStore };
}

export async function startBridge(opts: StartBridgeOptions): Promise<RunningBridge> {
  if (opts.port === LIVE_BRIDGE_PORT) throw new Error(`refusing port ${String(LIVE_BRIDGE_PORT)}: the live bridge lives there`);
  const [{ AgentVoxServer: Server }, { DEFAULT_CONFIG }, { EventLog, newRunId }, { resolveSession }, env] = await Promise.all([
    load<{ AgentVoxServer: new (o: AgentVoxServerOptions) => AgentVoxServer }>(opts.checkout, "server.ts"),
    load<{ DEFAULT_CONFIG: typeof DefaultConfig }>(opts.checkout, "config.ts"),
    load<{ EventLog: typeof EventLogClass; newRunId: () => string }>(opts.checkout, "observability/event-log.ts"),
    load<{ resolveSession: typeof ResolveSession }>(opts.checkout, "claude/sessions.ts"),
    load<{
      readUserEnvFile: typeof ReadUserEnvFile;
      resolveSettings: typeof ResolveSettings;
      rereadVoiceSettings: typeof RereadVoiceSettings;
      voiceSettingsFrom: typeof VoiceSettingsFrom;
    }>(opts.checkout, "env-file.ts"),
  ]);
  const run = newRunId();
  const recorded: LoggedEvent[] = [];
  const events = new EventLog({ dir: opts.eventsDir, run, sinks: [(e) => recorded.push(e)] });
  // Tier A carries an obviously fake key so the bridge treats voice as configured; Tier B reads
  // the user's settings the way `vox start` does, and they never leave the bridge.
  const voice =
    opts.liveSessionDeps === null
      ? env.voiceSettingsFrom(env.resolveSettings(process.env, env.readUserEnvFile().values))
      : { openaiApiKey: "standin-not-a-key", openaiProjectId: "standin-project" };
  // `home` is spelled out beside this checkout's option type, which may predate it: a checkout
  // whose bridge has a private socket requires it, and an older one ignores it.
  const standby = opts.standbyProbe === undefined ? undefined : new StandbySideband();
  let voiceTimeline: VoiceTimelineEvent[] = [];
  const probeLive = opts.liveSessionDeps === null && (opts.voiceInstructions !== undefined || opts.recordVoiceTimeline === true || standby !== undefined)
    ? await loadLiveSessionForCheckout(opts.checkout)
    : null;
  const probeDeps: LiveSessionDeps | null = probeLive !== null
    ? {
        createSession: (params, credentials) => {
          const client = probeLive.createOpenAiClient(credentials.apiKey, credentials.projectId);
          return client.live.create({
            ...params,
            session: {
              ...params.session,
              ...(opts.standbyProbe === undefined ? {} : { wake_policy: { type: "speech" }, idle_timeout_s: opts.standbyProbe.idleTimeoutS }),
              ...(opts.voiceInstructions === undefined ? {} : { instructions: `${params.session.instructions ?? ""}\n${opts.voiceInstructions}` }),
            },
          });
        },
        connect: (id) => {
          if (voice.openaiApiKey === null) throw new Error("missing voice credentials");
          const sideband = probeLive.connectSideband(probeLive.createOpenAiClient(voice.openaiApiKey, voice.openaiProjectId), id);
          if (opts.recordVoiceTimeline !== true) return standby?.attach(sideband) ?? sideband;
          const timeline: VoiceTimelineEvent[] = [];
          voiceTimeline = timeline;
          sideband.on("event", (event) => {
            if (event.type === "session.commentary.appended" || event.type === "session.output_transcript.delta") timeline.push(event);
          });
          const observed: SidebandLike = {
            get isOpen() { return sideband.isOpen; },
            on: sideband.on.bind(sideband),
            send(event) {
              sideband.send(event);
              if (event.type === "session.commentary.append") timeline.push(event);
            },
            close: sideband.close.bind(sideband),
          };
          return standby?.attach(observed) ?? observed;
        },
      }
    : opts.liveSessionDeps;
  const options: AgentVoxServerOptions & { readonly home: string } = {
    home: opts.home,
    config: { ...DEFAULT_CONFIG, port: opts.port, openBrowser: false, mailbox: opts.mailbox?.config ?? null, logTranscript: opts.logTranscript ?? true, standbyEnabled: opts.standbyEnabled ?? false, briefTerminalWork: opts.briefTerminalWork ?? false, ...voice },
    publicDir: join(opts.checkout, "packages/server/public"),
    emit: events.emit,
    run,
    commands: withoutBrowserAutomation(createCommandRunner()),
    // The harness store keeps this checkout's store contract; an older checkout's (a page write
    // that returns no version) asks less of it, so the same store serves both.
    ...(opts.mailbox === undefined ? {} : { mailboxStore: opts.mailbox.store }),
    ...(opts.liveSessionDeps === null ? { rereadVoiceSettings: () => env.rereadVoiceSettings(process.env) } : {}),
    ...(probeDeps === null ? {} : { liveSessionDeps: probeDeps }),
  };
  let closing: Promise<void> | null = null;
  let exitedOnStop = false;
  let closed = false;
  const close = (): Promise<void> =>
    (closing ??= (async () => {
      await server.close();
      await events.close();
      closed = true;
    })());
  // An older checkout's options may lack `exit`; it then mounts no stop route, as before.
  const server = new Server({
    ...options,
    exit: () => {
      exitedOnStop = true;
      void close();
    },
  });
  const port = await server.listen();
  // Read through `unknown`: a checkout without a private socket has no such property.
  const reported = (server as unknown as { readonly socketPath?: unknown }).socketPath;
  const socketPath = typeof reported === "string" ? reported : null;
  events.emit({ level: "info", src: "cli", kind: "bridge.started", msg: `call-loop bridge on ${String(port)}`, data: { version: "e2e", port, socket: socketPath, pid: process.pid } });
  return {
    port,
    socketPath,
    server,
    run,
    events: recorded,
    ...(standby === undefined ? {} : { standby }),
    get voiceTimeline() { return voiceTimeline; },
    bind: async (sessionId) => {
      const session = await resolveSession(sessionId, { cwd: opts.checkout });
      server.bindSession(session);
      return Number(basename(session.socketPath, ".sock"));
    },
    close,
    get exitedOnStop() {
      return exitedOnStop;
    },
    get closed() {
      return closed;
    },
  };
}
