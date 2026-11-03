/**
 * `doctor`: reports what the running bridge is doing, read-only, from the surface snapshot. It is
 * one of the agent's capabilities, so it exists on both agent surfaces: `vox doctor` prints the
 * report and the MCP `doctor` tool returns it. Both call {@link inspectBridge}, so there is one
 * inspector and one report; neither keeps its own formatter or reads a different route.
 *
 * The inspector polls `GET /api/surface/snapshot` once as a `launcher` surface, `{ host: "cli",
 * role: "launcher", id }` with a fresh id per call, validates the answer against the state schema
 * and words each field of it: the bridge's run and revision, the call, the bound session, the
 * requests in flight by delivery state, a pending permission and whether remote links are
 * configured. The report holds only what state holds, which never includes the messaging token or
 * the inbox socket, a link, a key or any `.env` value; and it names a pending permission's tool
 * but not its description, which can quote a command.
 *
 * Exit status of `vox doctor`: 0 for a valid snapshot; 1 when no bridge answers or its answer is
 * not a snapshot; 2 for a usage error, as for `vox link`.
 *
 * @see ../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Transports")
 * @see ../../../docs/plans/2026-11-02-architecture-plan.md (Task 22)
 */
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { DELIVERY_STATES, bridgeStateSchema, type BridgeState } from "@agtvox/contracts";
import { z } from "zod";
import { bridgeNotRunningMessage, isConnectionFailure } from "./bridge-port.js";
import { SURFACE_SNAPSHOT_PATH } from "./http/surface-polling.js";

/** How long a diagnostic waits for the bridge: a snapshot is a cheap read. */
const DOCTOR_TIMEOUT_MS = 5_000;

/** `vox doctor --help`. */
export const DOCTOR_HELP = `Usage:
  vox doctor

Reports what the running bridge is doing, without changing anything: the call, the bound
session and whether it is reachable, the spoken requests in flight, a pending permission and
whether remote links are configured. It prints no token, link or key.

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
    throw new DoctorUsageError(`doctor: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (parsed.values.help === true) return { help: true };
  if (parsed.positionals.length > 0) throw new DoctorUsageError(`doctor: unexpected argument: ${parsed.positionals.join(" ")}`);
  return { help: false };
}

/** What a poll's answer must contain for a report: the run, the revision and the full state. */
const snapshotSchema = z.object({ run: z.string().min(1), rev: z.number().int().nonnegative(), state: bridgeStateSchema });

/** The inspector's result: the report, or why there is none (without any `vox:` prefix). */
export type InspectOutcome =
  | { readonly ok: true; readonly report: string }
  | { readonly ok: false; readonly message: string };

function failure(message: string): InspectOutcome {
  return { ok: false, message };
}

/**
 * Polls the bridge on `port` once and words what it reports. Never rejects. The report has no
 * trailing newline; `vox doctor` adds one.
 */
export async function inspectBridge(port: number, fetchImpl: typeof fetch = fetch): Promise<InspectOutcome> {
  const query = new URLSearchParams({ host: "cli", role: "launcher", surfaceId: `doctor-${randomUUID()}` });
  let response: Response;
  try {
    response = await fetchImpl(`http://127.0.0.1:${String(port)}${SURFACE_SNAPSHOT_PATH}?${query.toString()}`, {
      signal: AbortSignal.timeout(DOCTOR_TIMEOUT_MS),
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "TimeoutError") return failure("the voice bridge did not answer in time");
    if (isConnectionFailure(err)) return failure(bridgeNotRunningMessage(port));
    return failure(`voice bridge request failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (response.status === 404) {
    return failure(
      `the bridge on port ${String(port)} has no state snapshot route (HTTP 404); it is older than this vox, so restart it with this version`,
    );
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    return failure(`the voice bridge refused the request (HTTP ${String(response.status)}): ${detail}`);
  }
  const snapshot = snapshotSchema.safeParse(await response.json().catch(() => null));
  if (!snapshot.success) return failure("the voice bridge's answer was not a state snapshot");
  const { run, rev, state } = snapshot.data;
  return { ok: true, report: formatReport(port, run, rev, state) };
}

/** The report's lines, one field each, in a fixed order. */
function formatReport(port: number, run: string, rev: number, state: BridgeState): string {
  return [
    `Agent Vox bridge on port ${String(port)}`,
    `Run: ${run}, revision ${String(rev)}`,
    `Call: ${callLine(state)}`,
    `Session: ${sessionLine(state)}`,
    `Requests in flight: ${requestsLine(state)}`,
    `Permission: ${state.permission === null ? "none pending" : `pending for ${state.permission.toolName}`}`,
    `Remote links: ${state.features.remoteLinks ? "configured" : "not configured"}`,
  ].join("\n");
}

function callLine({ call }: BridgeState): string {
  return call.media === null ? call.phase : `${call.phase} on the ${call.media}`;
}

function sessionLine({ session }: BridgeState): string {
  if (session === null) return "not bound";
  const id = session.id === null ? "id unknown" : `id ${session.id}`;
  const reach = session.reachable ? "reachable" : "unreachable";
  const activity = session.activitySeen ? "activity seen" : "no activity yet";
  return `${session.label} (${session.agent}), ${id}, ${reach}, ${activity}`;
}

function requestsLine({ agent }: BridgeState): string {
  if (agent.requests.length === 0) return "none";
  const counts = DELIVERY_STATES.map((delivery) => [delivery, agent.requests.filter((r) => r.delivery === delivery).length] as const)
    .filter(([, count]) => count > 0)
    .map(([delivery, count]) => `${String(count)} ${delivery}`);
  return `${String(agent.requests.length)} (${counts.join(", ")})`;
}
