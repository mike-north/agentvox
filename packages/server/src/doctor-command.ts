/**
 * `doctor`: reports what the running bridge is doing, read-only, from the surface snapshot. It is
 * one of the agent's capabilities, so it exists on both agent surfaces: `vox doctor` prints the
 * report and the MCP `doctor` tool returns it. Both call {@link inspectBridge}, so there is one
 * inspector and one report; neither keeps its own formatter or reads a different route.
 *
 * The inspector polls `GET /api/surface/snapshot` once as a `launcher` surface, `{ host: "cli",
 * role: "launcher", id }` with a fresh id per call, and words each field it knows: the bridge's
 * run, revision and version, the call, the bound session, the requests in flight by delivery
 * state, a pending permission and whether remote links are configured. The report holds only
 * what state holds, which never includes the messaging token or the inbox socket, a link, a key
 * or any `.env` value; and it names a pending permission's tool but not its description, which
 * can quote a command.
 *
 * When remote links are configured it asks the bridge to resolve its signing credentials and
 * reports the last classified mint failure, without exposing provider details. It also reports
 * the mailbox bucket, read-only and bounded, using the inspector's storage settings and
 * credentials. The caller's shell takes precedence over `~/.agentvox/.env` for those settings.
 * The bucket lines explain whether the store supports pinning a phone page to an object version
 * and whether the applicable lifecycle rules are in place. The R2 host establishes versioning
 * support without a request. If the R2 token cannot read lifecycle rules, the report points to
 * the operator's separate bucket settings access. See `mailbox/bucket-report.ts`.
 *
 * It also says when the configured `VOX_USER_NAME` (the environment it runs in, the session's for
 * both surfaces, else `~/.agentvox/.env`, read as `vox start` reads it but without narrowing it)
 * cannot be used, and why, whether or not a bridge answers, since such a name is left out with only
 * a warning where the bridge starts, and the call then says "the user". A usable or unset name adds
 * nothing.
 *
 * It reads the snapshot leniently, with its own schema rather than the contract's strict one:
 * `doctor` is most needed when a newer bridge talks to an older `vox`, and that bridge's state
 * may have fields this `vox` does not know. Unknown fields at any level are accepted and are
 * reported by name only, never by value, with a note; a bridge whose `/api/health` version is
 * newer than this `vox`'s also gets a note to update. A version that cannot be read is "unknown",
 * and no version difference changes the exit status. Only an answer that is not a snapshot at
 * all (no `run`, `rev` or a state of the known shape) is refused.
 *
 * A differing sourceVersion in health is evidence that the bridge build and its adjacent
 * manifest disagree; both agent surfaces share the same advisory rebuild/restart note.
 *
 * It reads the snapshot and health over the private socket `~/.agentvox/run/<port>.sock`, compares
 * their run ids, and reports the TCP listener state the bridge itself supplies. It never probes
 * the TCP port. Windows is unsupported. The socket is only read.
 *
 * Exit status of `vox doctor`: 0 for a valid snapshot; 1 when no bridge answers or its answer is
 * not a snapshot; 2 for a usage error, as for `vox link`.
 *
 * @see ../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Transports")
 * @see ../../../docs/plans/2026-11-02-architecture-plan.md (Task 22)
 */
import { errorMessage } from "./util/error-message.js";
import { randomUUID } from "node:crypto";
import { accessSync, constants as fsConstants, existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { parseArgs } from "node:util";
import { BRIDGE_RUN_DIR, DELIVERY_STATES, bridgeSocketPath, bridgeStateSchema, phoneLinkReadinessSchema } from "@agtvox/contracts";
import { z } from "zod";
import { LONG_REJOIN_WARNING, REJOIN_SIGNING_ADVICE } from "./mailbox/rejoin-policy.js";
import { bridgeNotRunningMessage, isConnectionFailure } from "./bridge-port.js";
import {
  configuredUserName,
  ignoredProjectEnvFiles,
  resolveSettings,
  readUserEnvFile,
  userEnvFilePath,
  userNameSetIn,
} from "./env-file.js";
import { bucketReportLines, type BucketSettings } from "./mailbox/bucket-report.js";
import { InvalidMailboxEndpointError, storeFromEnv, type S3StoreOptions } from "./mailbox/settings.js";
import { grantsOthersAccess } from "./private-files.js";
import { privateSocketSupported } from "./private-socket.js";
import { getOverSocket, socketFetch, type SocketAnswer } from "./socket-http.js";
import { REJOIN_HEADER, SURFACE_SNAPSHOT_PATH } from "./http/surface-polling.js";
import { readPackageVersion } from "./package-version.js";

/** How long a diagnostic waits for the bridge: a snapshot is a cheap read. */
const DOCTOR_TIMEOUT_MS = 5_000;

/** How many unknown field names a note lists before it says how many more there are. */
const MAX_NAMED_UNKNOWN_FIELDS = 10;

/** Where the bridge reports its version. */
const HEALTH_PATH = "/api/health";

/** `vox doctor --help`. */
export const DOCTOR_HELP = `Usage:
  vox doctor

Reports what the running bridge is doing, without changing anything: its listeners (the TCP
port and the private socket in ~/.agentvox/run), the call, the bound session and whether it is
reachable, the spoken requests in flight, a pending permission and
whether remote links are configured and, when they are, whether the phone link's bucket keeps
object versions and has the documented lifecycle rules. It also says when Claude Code's sandbox is
on for the command (it can refuse the connection to a running bridge) and when curl is missing (the hooks
and \`vox say\` need it). It prints no token, link or key.

The MCP tool \`doctor\` gives the same report. To let Claude run this without an approval prompt
each time, allow the permission rule Bash(vox doctor:*) (or mcp__vox__doctor for the MCP tool).

Exit status: 0 when the bridge answered; 1 when no bridge is running on the port or its answer
was not a state snapshot, with the reason on stderr; 2 for a usage error.

Environment: VOX_PORT (default 7331)
`;

/** A mistake in how `vox doctor` was called; exits 2 with the usage. */
export class DoctorUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DoctorUsageError";
  }
}

/** What `vox doctor`'s arguments ask for: its help, or the report. */
export interface DoctorRequest {
  readonly help: boolean;
}

/** Reads `vox doctor`'s arguments: `--help` is its only option and it takes no positional. */
export function parseDoctorArgs(argv: readonly string[]): DoctorRequest {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: { help: { type: "boolean", short: "h" } },
    });
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
      const option = /'([^']+)'/.exec((err as Error).message)?.[1] ?? "";
      throw new DoctorUsageError(`doctor: unknown option ${option}`);
    }
    throw new DoctorUsageError(`doctor: ${errorMessage(err)}`);
  }
  if (parsed.values.help === true) return { help: true };
  if (parsed.positionals.length > 0) throw new DoctorUsageError(`doctor: unexpected argument: ${parsed.positionals.join(" ")}`);
  return { help: false };
}

/**
 * What `doctor` needs of a snapshot, and no more: every object accepts fields it does not name,
 * and enumerations are plain strings, so a newer bridge's additions never make an answer invalid.
 * Only the fields the report words are required, in the shape this `vox` knows them.
 */
const snapshotSchema = z.looseObject({
  run: z.string().min(1),
  rev: z.number().int().nonnegative(),
  state: z.looseObject({
    tcp: z.enum(["listening", "port-in-use"]).optional().catch(undefined),
    call: z.looseObject({ phase: z.string(), media: z.string().nullable(), rejoinUntil: z.number().optional() }),
    session: z
      .looseObject({
        agent: z.string(),
        label: z.string(),
        id: z.string().nullable(),
        reachable: z.boolean(),
        activitySeen: z.boolean(),
      })
      .nullable(),
    agent: z.looseObject({ requests: z.array(z.looseObject({ delivery: z.string() })) }),
    permission: z.looseObject({ toolName: z.string() }).nullable(),
    features: z.looseObject({
      remoteLinks: z.boolean(),
      voice: z.looseObject({ missing: z.array(z.string()) }).optional().catch(undefined),
    }),
  }),
});

/** The parts of a snapshot the report words. */
type Snapshot = z.output<typeof snapshotSchema>;

/** The snapshot's own top-level fields; any other is unknown to this `vox`. */
const KNOWN_SNAPSHOT_FIELDS: ReadonlySet<string> = new Set(["run", "rev", "state", "answers"]);

/** The inspector's result: the report, or why there is none (without any `vox:` prefix). */
export type InspectOutcome =
  | { readonly ok: true; readonly report: string }
  | { readonly ok: false; readonly message: string; readonly connectionFailed?: true };

function failure(message: string): { readonly ok: false; readonly message: string } {
  return { ok: false, message };
}

/** Where the configuration lines look: the directory `.env` files are searched from and the home directory. */
export interface InspectLocation {
  readonly cwd: string;
  readonly home: string;
}

/**
 * The report's configuration lines. When the bridge lacks a setting a call needs, they say where
 * it goes and whether that file exists; a project's `.env` that holds Agent Vox settings (no
 * longer read from a project) and a settings file other users can read are always pointed out.
 * They name files and settings, never values.
 */
function configLines({ cwd, home }: InspectLocation, missing: readonly string[]): string[] {
  const userFile = userEnvFilePath(home);
  const lines: string[] = [];
  if (missing.length > 0) {
    lines.push(
      `Settings: the bridge lacks ${missing.join(" and ")}; put ${missing.length > 1 ? "them" : "it"} in ~/.agentvox/.env (${existsSync(userFile) ? "found" : "not found"}) or in the shell`,
    );
  }
  for (const { file, names } of ignoredProjectEnvFiles(cwd, userFile)) {
    lines.push(
      `Note: ${file} holds ${names.join(", ")}, which Agent Vox no longer reads from a project; move them to ~/.agentvox/.env`,
    );
  }
  if (grantsOthersAccess(userFile)) {
    lines.push(
      "Note: ~/.agentvox/.env can be read by other users. Restrict access and treat its keys as seen.",
    );
  }
  return lines;
}

/** Whether an executable named `name` is on the `PATH` of `env`. */
function onPath(name: string, env: Readonly<Record<string, string | undefined>>): boolean {
  for (const dir of (env["PATH"] ?? "").split(delimiter)) {
    if (dir === "") continue;
    const candidate = join(dir, name);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, fsConstants.X_OK);
      return true;
    } catch {
      // Not here: look in the next directory.
    }
  }
  return false;
}

/**
 * The Claude Code settings that take `vox say` and `vox doctor` out of the sandbox, with the allow
 * rule that keeps `vox say` from prompting once it is no longer auto-approved. This is this
 * surface's one constant; `bin/vox` carries its own for the shell path, and the READMEs and the
 * voice-etiquette skill repeat the patterns (a test pins them together). The pattern is narrow on
 * purpose, so a future agent subcommand stays sandboxed until its pattern is added here, in
 * `bin/vox`, in both READMEs and in the skill.
 */
const SANDBOX_SETTINGS =
  '{"sandbox": {"excludedCommands": ["vox say *", "vox doctor"]}, "permissions": {"allow": ["Bash(vox say:*)"]}}';

/** Wording for a bridge poll that failed to connect while the sandbox is on: it may well be running. */
export function sandboxUnreachableMessage(port: number): string {
  return `Agent Vox could not be reached on port ${String(port)}. Claude Code's sandbox is on and is the likely cause: Agent Vox may well be running.`;
}

/**
 * The report's lines about the environment this inspector runs in, which decides whether the
 * agent's own commands can reach the bridge: Claude Code's sandbox (it sets `SANDBOX_RUNTIME=1`
 * for the commands it confines, and refuses their loopback connections, so `vox say` may fail
 * with a bridge running), and a missing `curl`, which the plugin's hooks and `vox say` need. Both
 * agent surfaces get the same lines from here. The MCP server is not sandboxed, so there the
 * sandbox line appears only when its own environment carries the marker.
 */
function environmentLines(env: Readonly<Record<string, string | undefined>>): string[] {
  const lines: string[] = [];
  if (env["SANDBOX_RUNTIME"] === "1") {
    lines.push(
      `Note: Claude Code's sandbox is on for this command, and it can refuse a connection to the bridge that is running. Add ${SANDBOX_SETTINGS} to your Claude Code user settings (~/.claude/settings.json); it exempts only a single command that begins with vox, with no VOX_PORT= prefix, full path, pipe, heredoc, && or ;. Or use the MCP tool; an organization's managed settings may not allow the exclusion`,
    );
  }
  if (!onPath("curl", env)) {
    lines.push(
      "Warning: curl is not on this command's PATH: `vox say` can not run, and the hooks can not reach the bridge if Claude Code's own PATH lacks it too",
    );
  }
  return lines;
}

/** Warns when user settings enable the sandbox without the documented CLI exclusions. */
function sandboxSettingsLines(home: string): string[] {
  try {
    const settings: unknown = JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8"));
    const parsed = z.object({ sandbox: z.object({ enabled: z.boolean().optional(), excludedCommands: z.array(z.string()).optional() }).optional() }).safeParse(settings);
    const sandbox = parsed.success ? parsed.data.sandbox : undefined;
    if (sandbox?.enabled !== true) return [];
    const exclusions = sandbox.excludedCommands ?? [];
    if (exclusions.includes("vox *") || (exclusions.includes("vox say *") && exclusions.includes("vox doctor"))) return [];
    return [`Claude Code's sandbox may be blocking vox. In ~/.claude/settings.json, add "excludedCommands": ["vox say *", "vox doctor"] under "sandbox" and allow Bash(vox say:*), then run vox say as a command on its own. If a managed policy forbids exclusions, use the MCP say tool.`];
  } catch {
    return [];
  }
}

/**
 * Why the configured `VOX_USER_NAME` is not used, or null when it is usable or unset: the shell's
 * value where it set one, otherwise the user's settings file's, as `vox start` resolves it. The
 * file is read without narrowing it, since doctor changes nothing.
 */
function configuredNameNotUsed(env: Readonly<Record<string, string | undefined>>, home: string): string | null {
  // The file is read only when the shell sets no name, so a shell value never costs a file read.
  const fileValue = env["VOX_USER_NAME"] === undefined ? userNameSetIn(userEnvFilePath(home)) : undefined;
  return configuredUserName(env, fileValue).notUsed;
}

/** Reads the phone link bucket's settings the report words. */
type BucketReader = (opts: S3StoreOptions) => Promise<BucketSettings>;

/**
 * The real reader. The AWS SDK is loaded only when a bucket is actually read, so `vox` stays
 * usable (`--help`, `--version`, `say`) in an install that leaves the SDK out.
 */
const readBucket: BucketReader = async (opts) => (await import("./mailbox/s3-store.js")).readBucketSettings(opts);

/**
 * Validates the inspector's mailbox settings even when the bridge cannot be reached. Only a
 * bridge with remote links enabled warrants contacting the configured bucket.
 */
function mailboxSettingsForDoctor(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): { readonly options: S3StoreOptions | null; readonly notes: readonly string[] } {
  const file = readUserEnvFile(userEnvFilePath(home), "diagnose");
  const settings = resolveSettings(env, file.values);
  try {
    return { options: storeFromEnv(settings), notes: [] };
  } catch (err) {
    if (!(err instanceof InvalidMailboxEndpointError)) throw err;
    return { options: null, notes: [`Note: this process's mailbox settings are invalid. ${err.message}`] };
  }
}

/** How `doctor` reaches the private socket, and on which platform; the real ones by default (tests replace them). */
export interface SocketInspection {
  /** Reads `/api/health` over the socket at `path`. */
  readonly probeSocket?: (path: string) => Promise<SocketAnswer>;
  readonly platform?: NodeJS.Platform;
}

/** The socket's path as the report shows it: under `~`, as the user's home is where it lives. */
function shownSocketPath(port: number): string {
  return `~/${BRIDGE_RUN_DIR}/${String(port)}.sock`;
}

/** The run a health answer names, or null when the answer is not a health answer with a run. */
function healthRun(answer: SocketAnswer): string | null {
  if (answer.kind !== "answered" || answer.status !== 200) return null;
  const parsed = socketHealthSchema.safeParse(answer.body);
  return parsed.success ? parsed.data.run : null;
}

/** The health fields the listener line compares: a bridge's run. */
const socketHealthSchema = z.looseObject({ run: z.string().min(1) });

/**
 * The report's `Listeners:` line: the bridge's reported TCP state and what answered on the private
 * socket, judged against the snapshot's run. `answer` is null on platforms without a socket.
 */
export function listenersLine(port: number, run: string, answer: SocketAnswer | null, tcpState: "listening" | "port-in-use" | undefined): string {
  const tcp = `TCP 127.0.0.1:${String(port)}`;
  const socket = shownSocketPath(port);
  if (answer === null) return `Listeners: ${tcp} only; Windows is not supported, so there is no private socket`;
  const socketRun = healthRun(answer);
  if (socketRun === run) {
    if (tcpState === "listening") return `Listeners: ${tcp} and the private socket ${socket}`;
    if (tcpState === "port-in-use") return `Listeners: private socket ${socket}; TCP port ${String(port)} is in use`;
    return `Listeners: private socket ${socket}; TCP listener status is unknown`;
  }
  if (socketRun !== null) return `Listeners: ${tcp}; a different Agent Vox (run ${socketRun}) answers on ${socket}`;
  switch (answer.kind) {
    case "answered":
      return `Listeners: ${tcp}; something that is not Agent Vox answers on ${socket} (HTTP ${String(answer.status)})`;
    case "absent":
      return `Listeners: ${tcp} only; there is no private socket at ${socket} (bridges older than this vox have none)`;
    case "refused":
      return `Listeners: ${tcp} only; ${socket} is a stale socket that nothing listens on`;
    case "denied":
      return `Listeners: ${tcp}; this command is not allowed to reach ${socket}`;
    case "timeout":
      return `Listeners: ${tcp}; ${socket} did not answer in time`;
    case "failed":
      return `Listeners: ${tcp}; ${socket} could not be reached: ${answer.message}`;
  }
}

/** Reads the socket's health, or null on a platform with no private socket. */
function inspectSocket(port: number, home: string, inspection: SocketInspection): Promise<SocketAnswer | null> {
  if (!privateSocketSupported(inspection.platform ?? process.platform)) return Promise.resolve(null);
  const probe = inspection.probeSocket ?? ((path: string) => getOverSocket(path, HEALTH_PATH, DOCTOR_TIMEOUT_MS));
  return probe(bridgeSocketPath(home, port));
}

/**
 * Polls the bridge on `port` once, reads its version, and words what it reports, with a note when
 * the configured `VOX_USER_NAME` (`env`'s, else the settings file's) cannot be used. Never rejects. The report has no trailing
 * newline; `vox doctor` adds one. `location` says where the configuration lines look; by default
 * the working directory and the user's home. `env` is also what the environment lines (sandbox,
 * `curl`) read; by default this process's.
 */
export async function inspectBridge(
  port: number,
  fetchImpl: typeof fetch = socketFetch(port),
  location: InspectLocation = { cwd: process.cwd(), home: homedir() },
  env: Readonly<Record<string, string | undefined>> = process.env,
  readBucketSettings: BucketReader = readBucket,
  inspection: SocketInspection = {},
): Promise<InspectOutcome> {
  if ((inspection.platform ?? process.platform) === "win32") {
    return failure("Windows is unsupported by Agent Vox.");
  }
  const [polled, bridgeIdentity, socketAnswer] = await Promise.all([
    pollSnapshot(port, fetchImpl),
    readBridgeIdentity(port, fetchImpl),
    inspectSocket(port, location.home, inspection),
  ]);
  const nameNotUsed = configuredNameNotUsed(env, location.home);
  const mailbox = mailboxSettingsForDoctor(env, location.home);
  if (!polled.ok) {
    const nameNote = nameNotUsed === null ? [] : [`Note: ${nameNotUsed}`];
    const socketNote =
      polled.connectionFailed === true && socketAnswer !== null && healthRun(socketAnswer) !== null
        ? [`Note: an Agent Vox bridge answers health on its private socket ${shownSocketPath(port)}, but its snapshot could not be reached`]
        : [];
    const message =
      polled.connectionFailed && env["SANDBOX_RUNTIME"] === "1" ? sandboxUnreachableMessage(port) : polled.message;
    return failure(
      [message, ...socketNote, ...nameNote, ...mailbox.notes, ...configLines(location, []), ...environmentLines(env), ...sandboxSettingsLines(location.home)].join("\n"),
    );
  }
  const { snapshot, raw } = polled;
  let shellLine: string | null = null;
  if (snapshot.state.session?.agent === "shell") {
    try {
      const response = await fetchImpl(`http://127.0.0.1:${String(port)}/api/shell/status`, { signal: AbortSignal.timeout(DOCTOR_TIMEOUT_MS) });
      const rawStatus: unknown = await response.json();
      const status = z.object({ shell: z.object({ id: z.string(), waiting: z.boolean(), queued: z.number().int() }).nullable() }).safeParse(rawStatus);
      if (response.ok && status.success && status.data.shell !== null) {
        const shell = status.data.shell;
        shellLine = `Shell: id ${shell.id}, listen ${shell.waiting ? "waiting" : "not waiting"}, ${String(shell.queued)} queued`;
      } else shellLine = "Shell: status unavailable";
    } catch { shellLine = "Shell: status unavailable"; }
  }
  const bucket = snapshot.state.features.remoteLinks && mailbox.options !== null
    ? ["Note: phone link bucket checks use this process's storage settings and credentials.", ...bucketReportLines(await readBucketSettings(mailbox.options))]
    : [];
  const signing = snapshot.state.features.remoteLinks ? [await phoneLinkSigningLine(fetchImpl)] : [];
  return {
    ok: true,
    report: [
      formatReport(port, snapshot, bridgeIdentity, unknownFieldNames(raw), nameNotUsed, socketAnswer),
      ...(shellLine === null ? [] : [shellLine]),
      ...signing,
      ...bucket,
      ...mailbox.notes,
      ...configLines(location, snapshot.state.features.voice?.missing ?? []),
      ...environmentLines(env),
      ...sandboxSettingsLines(location.home),
    ].join("\n"),
  };
}

/** Reads the bridge's own credential resolution and its last classified mint failure. */
async function phoneLinkSigningLine(fetchImpl: typeof fetch): Promise<string> {
  try {
    const response = await fetchImpl("http://127.0.0.1/api/phone-link-readiness", {
      signal: AbortSignal.timeout(DOCTOR_TIMEOUT_MS), headers: { [REJOIN_HEADER]: "1" },
    });
    if (!response.ok) throw new Error();
    const result = phoneLinkReadinessSchema.parse(await response.json());
    const descriptions = { credentials: "storage credentials are missing, invalid or expired", "access-denied": "the storage service denied access", unreachable: "the storage service could not be reached", unknown: "the cause could not be determined" };
    const current = result.credentials === null ? "credentials resolved" : descriptions[result.credentials];
    const last = result.lastMintFailure === null ? "" : `; last mint failure: ${descriptions[result.lastMintFailure]}`;
    const { rejoin } = result;
    const lines = [`Phone link signing: ${current}${last}`];
    if (rejoin !== undefined) {
      const { configuredMinutes, effectiveMs, limited } = rejoin;
      lines.push(configuredMinutes === 0 ? "Phone rejoin: disabled" : `Phone rejoin: ${String(configuredMinutes)} minutes configured`);
      if (effectiveMs !== null && configuredMinutes !== 0) lines.push(`Effective rejoin time: ${String(Math.floor(effectiveMs / 1000))} seconds`);
      if (limited) lines.push(`Signed route expiry shortens the rejoin window. ${REJOIN_SIGNING_ADVICE}`);
      if (configuredMinutes > 1440) lines.push(LONG_REJOIN_WARNING);
    }
    return lines.join("\n");
  } catch { return "Phone link signing: could not check the bridge"; }
}

type Polled =
  | { readonly ok: true; readonly snapshot: Snapshot; readonly raw: unknown }
  | { readonly ok: false; readonly message: string; readonly connectionFailed?: true };

/** One launcher poll of the snapshot route, validated leniently. */
async function pollSnapshot(port: number, fetchImpl: typeof fetch): Promise<Polled> {
  const query = new URLSearchParams({ host: "cli", role: "launcher", surfaceId: `doctor-${randomUUID()}` });
  let response: Response;
  try {
    response = await fetchImpl(`http://127.0.0.1:${String(port)}${SURFACE_SNAPSHOT_PATH}?${query.toString()}`, {
      signal: AbortSignal.timeout(DOCTOR_TIMEOUT_MS),
      headers: { [REJOIN_HEADER]: "1" },
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "TimeoutError") return failure("Agent Vox did not answer in time");
    if (isConnectionFailure(err)) return { ...failure(bridgeNotRunningMessage(port)), connectionFailed: true };
    return failure(`Agent Vox request failed: ${errorMessage(err)}`);
  }
  if (response.status === 404) {
    return failure(
      `Agent Vox on port ${String(port)} has no state snapshot route (HTTP 404); it is older than this vox, so restart it with this version`,
    );
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    return failure(`Agent Vox refused the request (HTTP ${String(response.status)}): ${detail}`);
  }
  const raw: unknown = await response.json().catch(() => null);
  const snapshot = snapshotSchema.safeParse(raw);
  if (!snapshot.success) return failure("Agent Vox's answer was not a state snapshot");
  return { ok: true, snapshot: snapshot.data, raw };
}

/** Executing build identity and optional evidence that its adjacent source package differs. */
const healthSchema = z.looseObject({
  version: z.string().min(1),
  sourceVersion: z.string().min(1).optional().catch(undefined),
});

/** Only validated diagnostic metadata is carried into the shared agent-facing report. */
type BridgeIdentity = z.output<typeof healthSchema>;

/** The bridge's build/source identity, or null when health cannot be read for any reason. */
async function readBridgeIdentity(port: number, fetchImpl: typeof fetch): Promise<BridgeIdentity | null> {
  try {
    const response = await fetchImpl(`http://127.0.0.1:${String(port)}${HEALTH_PATH}`, {
      signal: AbortSignal.timeout(DOCTOR_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const health = healthSchema.safeParse(await response.json());
    return health.success ? health.data : null;
  } catch {
    return null;
  }
}

/** `major.minor.patch` of a version string, or null when it does not start with one. */
function parseVersion(version: string): readonly [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  return match === null ? null : [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Whether version `a` is strictly newer than `b`; false when either is not a version. */
function isNewer(a: string, b: string): boolean {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (left === null || right === null) return false;
  for (const [index, part] of left.entries()) {
    const other = right[index] ?? 0;
    if (part !== other) return part > other;
  }
  return false;
}

/**
 * The names (never the values) of fields the snapshot has that this `vox`'s contract does not
 * know, as dotted paths from the snapshot (`state.call.codec`): the contract's strict state schema
 * names each one in its `unrecognized_keys` issues.
 */
function unknownFieldNames(raw: unknown): string[] {
  const names: string[] = [];
  if (typeof raw !== "object" || raw === null) return names;
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!KNOWN_SNAPSHOT_FIELDS.has(key)) names.push(key);
  }
  const strict = bridgeStateSchema.safeParse(record["state"]);
  if (!strict.success) {
    for (const issue of strict.error.issues) {
      if (issue.code !== "unrecognized_keys") continue;
      for (const key of issue.keys) names.push(["state", ...issue.path.map(String), key].join("."));
    }
  }
  return names.sort();
}

/** The report's lines, one field each, in a fixed order, then any notes. */
function formatReport(
  port: number,
  { run, rev, state }: Snapshot,
  bridgeIdentity: BridgeIdentity | null,
  unknown: readonly string[],
  nameNotUsed: string | null,
  socketAnswer: SocketAnswer | null,
): string {
  const thisVersion = readPackageVersion();
  const bridgeVersion = bridgeIdentity?.version ?? null;
  const lines = [
    `Agent Vox bridge on port ${String(port)}`,
    listenersLine(port, run, socketAnswer, state.tcp),
    `Run: ${run}, revision ${String(rev)}`,
    `Version: ${versionLine(bridgeVersion, thisVersion)}`,
    `Call: ${callLine(state)}`,
    `Session: ${sessionLine(state)}`,
    `Requests in flight: ${requestsLine(state)}`,
    `Permission: ${state.permission === null ? "none pending" : `pending for ${state.permission.toolName}`}`,
    `Remote links: ${state.features.remoteLinks ? "configured" : "not configured"}`,
  ];
  if (bridgeIdentity?.sourceVersion !== undefined && bridgeIdentity.sourceVersion !== bridgeVersion) {
    lines.push(
      `Note: the bridge build is ${bridgeIdentity.version}, but its source package is ${bridgeIdentity.sourceVersion}; rebuild and restart to run the source version`,
    );
  }
  if (bridgeVersion !== null && isNewer(bridgeVersion, thisVersion)) {
    lines.push(
      `Note: the bridge is ${bridgeVersion}, newer than this vox (${thisVersion}); update vox to see everything it reports`,
    );
  }
  if (unknown.length > 0) lines.push(`Note: the snapshot has fields this vox does not know: ${namedFields(unknown)}`);
  if (nameNotUsed !== null) lines.push(`Note: ${nameNotUsed}`);
  return lines.join("\n");
}

/** The bridge's version as the report shows it: alone when it is this `vox`'s own. */
function versionLine(bridgeVersion: string | null, thisVersion: string): string {
  if (bridgeVersion === null) return `unknown (this vox ${thisVersion})`;
  return bridgeVersion === thisVersion ? thisVersion : `${bridgeVersion} (this vox ${thisVersion})`;
}

/** The first {@link MAX_NAMED_UNKNOWN_FIELDS} names, then how many more there are. */
function namedFields(names: readonly string[]): string {
  const shown = names.slice(0, MAX_NAMED_UNKNOWN_FIELDS).join(", ");
  const more = names.length - MAX_NAMED_UNKNOWN_FIELDS;
  return more > 0 ? `${shown}, and ${String(more)} more` : shown;
}

function callLine({ call }: Snapshot["state"]): string {
  if (call.phase === "awaiting-rejoin" && call.rejoinUntil !== undefined) {
    return `phone reconnecting until ${new Date(call.rejoinUntil).toLocaleTimeString()}`;
  }
  return call.media === null ? call.phase : `${call.phase} on the ${call.media}`;
}

function sessionLine({ session }: Snapshot["state"]): string {
  if (session === null) return "not bound";
  const id = session.id === null ? "id unknown" : `id ${session.id}`;
  const reach = session.reachable ? "reachable" : "unreachable";
  const activity = session.activitySeen ? "activity seen" : "no activity yet";
  return `${session.label} (${session.agent}), ${id}, ${reach}, ${activity}`;
}

/** Requests by delivery state: the contract's states in its order, then any state it does not know. */
function requestsLine({ agent }: Snapshot["state"]): string {
  if (agent.requests.length === 0) return "none";
  const known: readonly string[] = DELIVERY_STATES;
  const states = [...DELIVERY_STATES, ...[...new Set(agent.requests.map((r) => r.delivery))].filter((d) => !known.includes(d)).sort()];
  const counts = states
    .map((state) => [state, agent.requests.filter((r) => r.delivery === state).length] as const)
    .filter(([, count]) => count > 0)
    .map(([state, count]) => `${String(count)} ${state}`);
  return `${String(agent.requests.length)} (${counts.join(", ")})`;
}
