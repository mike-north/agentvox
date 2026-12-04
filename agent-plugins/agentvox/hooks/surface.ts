/**
 * Builds the band's polling requests and reads bridge replies with the bundled wire validators.
 * Notices are best effort, so an unreadable notice never interrupts polling.
 */
import type {
  AckEnvelope, BridgeState, CommandArgs, CommandResult, PollingSnapshot, RejectedEnvelope, SurfaceIdentity,
} from "@agtvox/contracts";
import {
  BRIDGE_PORT, SURFACE_COMMANDS_PATH, SURFACE_SNAPSHOT_PATH, commandResultSchemas,
  receivedPollingSnapshotSchema, sayNoticeSchema, surfaceAnswerSchema,
} from "./contracts.generated.js";

export type { AckEnvelope, BridgeState, RejectedEnvelope, SurfaceIdentity };
export { BRIDGE_PORT };

/** Loopback origin of the bridge serving the Claude Code plugin. */
export const BRIDGE_ORIGIN = `http://127.0.0.1:${String(BRIDGE_PORT)}`;
/** The band's polling and command endpoints. */
export const SURFACE_SNAPSHOT_URL = BRIDGE_ORIGIN + SURFACE_SNAPSHOT_PATH;
export const SURFACE_COMMANDS_URL = BRIDGE_ORIGIN + SURFACE_COMMANDS_PATH;

/** The state revision and answer sequence already processed for one bridge run. */
export interface PollCursor {
  readonly run: string;
  readonly since: number;
  readonly seen: number;
}

/** The subset of surface commands the band sends. */
type BandCommandName = "call.place" | "call.setMuted" | "call.hangUp" | "page.focus" | "remoteLink.cancel" | "remoteLink.mintForSession";

/** Each command carries the arguments for its name and a retry-safe id. */
export type BandCommand = {
  [Name in BandCommandName]: { readonly type: "command"; readonly id: string; readonly name: Name; readonly args: CommandArgs<Name> };
}[BandCommandName];

/** Retire only the displayed public mailbox ID; stale controls cannot affect a replacement. */
export function cancelLinkCommand(id: string, mailboxId: string): BandCommand {
  return { type: "command", id, name: "remoteLink.cancel", args: { id: mailboxId } };
}

/** Ask the bridge to set the call's mute. */
export function setMutedCommand(id: string, muted: boolean): BandCommand {
  return { type: "command", id, name: "call.setMuted", args: { muted } };
}

/** Ask the bridge to end the call, or cancel one being set up. */
export function hangUpCommand(id: string): BandCommand {
  return { type: "command", id, name: "call.hangUp", args: {} };
}

/** Ask the bridge to raise the tab that shows the companion page; its ack says whether one did. */
export function focusPageCommand(id: string): BandCommand {
  return { type: "command", id, name: "page.focus", args: {} };
}

/**
 * Place a call from the session `sessionId`: the press of Call, or `/agentvox:vox`. `replacing` is the
 * person's yes to hanging up the call a `busy` answer named.
 */
export function placeCallCommand(id: string, sessionId: string, replacing?: string): BandCommand {
  return {
    type: "command",
    id,
    name: "call.place",
    args: replacing === undefined ? { sessionId } : { sessionId, replacing },
  };
}

/** The body of `POST` {@link SURFACE_COMMANDS_URL} for a polling caller. */
export interface PostedCommand {
  readonly surface: SurfaceIdentity;
  readonly command: BandCommand;
  /** Queue the answer for the next poll instead of answering on the POST. */
  readonly answer: "poll";
}

/** The body that sends `command` from `surface`, its answer to come with a later poll. */
export function postedCommand(surface: SurfaceIdentity, command: BandCommand): PostedCommand {
  return { surface, command, answer: "poll" };
}

/**
 * The body of `POST` {@link SURFACE_COMMANDS_URL} for a command whose answer the caller waits for
 * on the same request: no `answer` field, so the bridge answers with the `ack` or `rejected`
 * envelope itself. The band uses it for `call.place`, whose answer decides what the press does
 * next (raise the page, or ask the person a question) and so cannot wait for a later poll.
 * The invitation command also uses it because its secret must never enter a polling queue.
 */
export interface AnsweredCommand {
  readonly surface: SurfaceIdentity;
  readonly command: BandCommand;
}

/** The body that sends `command` from `surface` and takes its answer on the response. */
export function answeredCommand(surface: SurfaceIdentity, command: BandCommand): AnsweredCommand {
  return { surface, command };
}

/** The `ack` or `rejected` envelope in a direct answer's body, or null when it is neither exactly. */
export function parseAnswer(text: string): AckEnvelope | RejectedEnvelope | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const answer = surfaceAnswerSchema.safeParse(value);
  return answer.success ? answer.data : null;
}

/** The poll URL for `surface`, naming what it holds (nothing on its first poll). */
export function snapshotUrl(surface: SurfaceIdentity, cursor: PollCursor | null): string {
  const query = new URLSearchParams({
    host: surface.host,
    role: surface.role,
    surfaceId: surface.id,
  });
  if (cursor !== null) {
    query.set("run", cursor.run);
    query.set("since", String(cursor.since));
    query.set("seen", String(cursor.seen));
  }
  return `${SURFACE_SNAPSHOT_URL}?${query.toString()}`;
}

/** Rejects an unreadable poll while keeping only the notices this plugin can draw. */
export function parseSnapshot(text: string): PollingSnapshot | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const result = receivedPollingSnapshotSchema.safeParse(value);
  if (!result.success) return null;
  const { notices, ...snapshot } = result.data;
  const items: unknown[] = Array.isArray(notices) ? notices : [];
  const drawable = items.flatMap((item) => {
    const notice = sayNoticeSchema.safeParse(item);
    return notice.success ? [notice.data] : [];
  });
  return drawable.length === 0 ? snapshot : { ...snapshot, notices: drawable };
}

/** The bridge's decision for placing a call, or null for an unreadable result. */
export function parsePlaceCallResult(result: unknown): CommandResult<"call.place"> | null {
  const answer = commandResultSchemas["call.place"].safeParse(result);
  return answer.success ? answer.data : null;
}

/** Whether the bridge confirmed that a tab took focus. */
export function pageWasFocused(result: unknown): boolean {
  const answer = commandResultSchemas["page.focus"].safeParse(result);
  return answer.success && answer.data.focused;
}
