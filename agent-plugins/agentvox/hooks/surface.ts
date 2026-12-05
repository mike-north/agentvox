/**
 * The band's side of the surface contract: the subset of `@agtvox/contracts` the band needs to
 * poll the bridge and send it commands, mirrored here without dependencies.
 *
 * The hooks module runs inside Claude Code's engine, which loads the plugin's own files and
 * nothing else (no package imports, no zod), and aipm does not promise to bundle a workspace
 * dependency into it. So this file restates, as plain data and functions:
 *  - the bridge state the band draws from (`BridgeState`) and the `ack` / `rejected` envelopes,
 *    each with a strict parser that refuses an unknown key, a missing key or a value out of range,
 *    so a malformed answer is never partly trusted;
 *  - the polling transport's framing (`PollingSnapshot`, `PollingAnswer`, the poll's query), which
 *    the bridge defines in `packages/server/src/http/surface-polling.ts`;
 *  - the commands the band sends (`call.place`, `call.setMuted`, `call.hangUp`, `page.focus`), as
 *    builders of the `command` envelope (posted with `answer: "poll"`, or for `call.place` answered
 *    on the request itself), plus `remoteLink.mintForSession` for a direct user command, whose
 *    invitation must return on its requesting connection; and strict readers of a direct answer and of `call.place`'s result. The band never
 *    sends `session.bind`: placing a call is how a session comes to be bound.
 *
 * It holds no behavior of the band itself: when to poll, what is pending, what to draw.
 *
 * The mirror cannot drift silently: `surface-contract.spec.ts` (run with vitest, which may import
 * packages) pins the roles, command names, reject reasons and every state field and enum value
 * here to the canonical `@agtvox/contracts` schemas.
 *
 * @see ../../../packages/contracts/src/surface-state.ts
 * @see ../../../packages/contracts/src/surface-envelopes.ts
 * @see ../../../packages/contracts/src/surface-commands.ts
 * @see ../../../packages/server/src/http/surface-polling.ts
 */
import { SAY_NOTICE_OUTCOMES, type SayNotice } from "./say-notices";

/** The port the local bridge listens on: packages/server's default, the only one the band uses. */
export const BRIDGE_PORT = 7331;
/** Where the local bridge listens. */
export const BRIDGE_ORIGIN = `http://127.0.0.1:${String(BRIDGE_PORT)}`;
/** The polling read: state for the caller's role, and the caller's queued command answers. */
export const SURFACE_SNAPSHOT_URL = `${BRIDGE_ORIGIN}/api/surface/snapshot`;
/** Where a surface posts one `command` envelope. */
export const SURFACE_COMMANDS_URL = `${BRIDGE_ORIGIN}/api/surface/commands`;

/** What a surface is; the band is always `control` (shows state and sends controls, no mic). */
export const SURFACE_ROLES = ["media", "control", "remote-media", "launcher"] as const;
export type SurfaceRole = (typeof SURFACE_ROLES)[number];

/** Who is talking to the bridge: where it runs, what it is, and its own id. */
export interface SurfaceIdentity {
  readonly host: string;
  readonly role: SurfaceRole;
  readonly id: string;
}

/** Where a call is: none, being set up, carrying audio, or being torn down. */
export const CALL_PHASES = ["idle", "connecting", "live", "ending"] as const;
export type CallPhase = (typeof CALL_PHASES)[number];

/** Which device holds the call's microphone. */
export const CALL_MEDIA = ["laptop", "phone"] as const;
export type CallMedia = (typeof CALL_MEDIA)[number];

/** Whether a placed call still waits for a page to start it, or no page did in time. */
export const PLACEMENT_STATUSES = ["waiting", "lapsed"] as const;
export type PlacementStatus = (typeof PLACEMENT_STATUSES)[number];

/** The `.env` settings a call needs; the bridge names the ones it lacks. */
export const VOICE_SETTINGS = ["OPENAI_API_KEY", "OPENAI_PROJECT_ID"] as const;
export type VoiceSetting = (typeof VOICE_SETTINGS)[number];

/** How far a spoken request's delivery has got. */
export const DELIVERY_STATES = ["queued", "delivered", "taken-up", "answered", "undelivered"] as const;
export type DeliveryState = (typeof DELIVERY_STATES)[number];

/** How a spoken request ended; `unfinished` (its session went away mid-turn) only ever ends one. */
export const ENDED_DELIVERIES = ["answered", "undelivered", "unfinished"] as const;
export type EndedDelivery = (typeof ENDED_DELIVERIES)[number];

/**
 * What a move to another session did with that session's last request Claude had not started:
 * `withdrawn` (it never runs there) or `handed-over` (Claude there picks it up after its current
 * work).
 */
export const MOVED_REQUEST_STATUSES = ["withdrawn", "handed-over"] as const;
export type MovedRequestStatus = (typeof MOVED_REQUEST_STATUSES)[number];

/** Why the bridge did not apply a command. */
export const REJECT_REASONS = [
  "unknown-command",
  "invalid-args",
  "not-allowed",
  "not-allowed-now",
  "unavailable",
  "failed",
] as const;
export type RejectReason = (typeof REJECT_REASONS)[number];

/** The full state of a bridge, as the bridge sends it to a `control` surface. */
export interface BridgeState {
  /** Whether this bridge's companion page has its own TCP listener. */
  readonly tcp?: "listening" | "port-in-use";
  readonly call: {
    readonly phase: CallPhase;
    /** Last unexpected end; absent on bridges without drop signalling. */
    readonly dropped?: "connection-lost" | "expired" | "unknown";
    /**
     * The public number of the call's reply token (never the token): it changes exactly when the
     * token does, so the band knows a new one is owed while the call stays live. Absent on bridges
     * that do not send it.
     */
    readonly tokenGeneration?: number;
    /**
     * Whether the live call's voice model is running or in standby; sent only to clients that ask,
     * so the band never receives it today.
     */
    readonly inference?: "active" | "standby";
    /**
     * Set while the laptop's call is being moved to a phone; sent only to clients that ask, so the
     * band never receives it today.
     */
    readonly phoneHandover?: "pending";
    readonly media: CallMedia | null;
    /** A call placed from the bound session that no page has started; null when none. */
    readonly placement: { readonly id: string; readonly status: PlacementStatus } | null;
  };
  /** Whether the call's microphone is muted; false whenever no call is up. */
  readonly muted: boolean;
  /** The bound agent session; null when the bridge is unbound. */
  readonly session: {
    readonly agent: string;
    readonly label: string;
    readonly cwd: string | null;
    /** The platform's own session id, when it has told the bridge one. */
    readonly id: string | null;
    /** This bridge run's identity for the current binding. */
    readonly bindingGeneration: number;
    readonly reachable: boolean;
    readonly activitySeen: boolean;
  } | null;
  readonly agent: {
    /** Every spoken request not yet in a terminal state, oldest first. */
    readonly requests: readonly { readonly id: string; readonly delivery: DeliveryState }[];
    /** The last request that ended in this binding; null for a newly bound session. */
    readonly lastEnded: { readonly id: string; readonly delivery: EndedDelivery } | null;
    /**
     * The session the call moved from, when the move left its last request never having reached
     * Claude there; null otherwise, and absent from older bridges.
     */
    readonly movedFrom?: { readonly label: string; readonly request: string; readonly status: MovedRequestStatus } | null;
  };
  /** The permission question the session is holding for a spoken answer. */
  readonly permission: {
    readonly id: string;
    readonly toolName: string;
    readonly description: string;
  } | null;
  /** The remote link waiting for a phone, by id and expiry only; absent for roles that may not see it. */
  readonly remoteLink?: { readonly id: string; readonly expiresAt: string } | null;
  readonly features: {
    readonly remoteLinks: boolean;
    /** The `.env` settings a call needs that the bridge lacks; empty when it can call. */
    readonly voice: { readonly missing: readonly VoiceSetting[] };
  };
}

/** A command was applied, and the state at `rev` reflects it. */
export interface AckEnvelope {
  readonly type: "ack";
  readonly commandId: string;
  readonly rev: number;
  readonly result?: unknown;
}

/** A command was not applied: a machine reason and a message a person can read. */
export interface RejectedEnvelope {
  readonly type: "rejected";
  readonly commandId: string;
  readonly reason: RejectReason;
  readonly message: string;
}

/** One command's answer in a poll, numbered so the next poll can say it was processed. */
export interface PollingAnswer {
  /** Position in this surface's answers for the bridge run; the first is 1. */
  readonly seq: number;
  readonly envelope: AckEnvelope | RejectedEnvelope;
}

/** What a poll returns. */
export interface PollingSnapshot {
  /** The bridge process run; a new one means every cursor and pending outcome is void. */
  readonly run: string;
  readonly rev: number;
  /** The state; absent when the caller named this run and already holds `rev`. */
  readonly state?: BridgeState;
  /** Every answer for this surface above the caller's `seen`, oldest first. */
  readonly answers: readonly PollingAnswer[];
  /** Transient say notices for the caller's own session; handed over once and never replayed. */
  readonly notices?: readonly SayNotice[];
}

/** What a poll tells the bridge it already holds; omitted entirely on a first poll. */
export interface PollCursor {
  readonly run: string;
  /** The state revision held. */
  readonly since: number;
  /** The highest answer sequence processed. */
  readonly seen: number;
}

/** The commands the band sends; each is in the bridge's allow list for `control`. */
export const BAND_COMMAND_NAMES = ["call.place", "call.setMuted", "call.hangUp", "page.focus", "remoteLink.cancel", "remoteLink.mintForSession"] as const;
export type BandCommandName = (typeof BAND_COMMAND_NAMES)[number];

/** A `command` envelope from the band. `id` is unique per surface; a repeated id is the same command. */
export type BandCommand =
  | {
      readonly type: "command";
      readonly id: string;
      readonly name: "remoteLink.mintForSession";
      readonly args: { readonly sessionId: string };
    }
  | {
      readonly type: "command";
      readonly id: string;
      readonly name: "remoteLink.cancel";
      readonly args: { readonly id: string };
    }
  | {
      readonly type: "command";
      readonly id: string;
      readonly name: "call.place";
      readonly args: { readonly sessionId: string; readonly replacing?: string };
    }
  | {
      readonly type: "command";
      readonly id: string;
      readonly name: "call.setMuted";
      readonly args: { readonly muted: boolean };
    }
  | {
      readonly type: "command";
      readonly id: string;
      readonly name: "call.hangUp";
      readonly args: Record<string, never>;
    }
  | {
      readonly type: "command";
      readonly id: string;
      readonly name: "page.focus";
      readonly args: Record<string, never>;
    }
  ;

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

/** What the bridge decided for a `call.place`; see `call.place` in the contracts package. */
export type PlaceCallResult =
  | { readonly outcome: "placing"; readonly call: string }
  | { readonly outcome: "here" }
  | {
      readonly outcome: "busy";
      readonly call: string;
      /** True while the other session's call is still being placed or set up, not yet up. */
      readonly starting: boolean;
      /** Which device holds that call's microphone; null while it waits for a page. */
      readonly media: CallMedia | null;
      readonly session: { readonly label: string };
    };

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
  return isAnswerEnvelope(value) ? value : null;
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

/**
 * A declarative description of a JSON value, which {@link matches} checks strictly. It is the
 * one statement of each mirrored shape, so the parser and the pin test read the same thing:
 *  - `"string"`, `"boolean"`;
 *  - `"count"`: a non-negative integer (a revision or a sequence);
 *  - `"unknown"`: any value;
 *  - `{ enum }`: one of these strings; `{ nullable }`: null or the inner shape;
 *  - `{ array }`: an array whose every item matches;
 *  - `{ object, optional? }`: a plain object holding exactly the `object` keys and any of the
 *    `optional` keys, each matching its shape, and no other key.
 */
export type Shape =
  | "string"
  | "boolean"
  | "count"
  | "unknown"
  | { readonly enum: readonly string[] }
  | { readonly nullable: Shape }
  | { readonly array: Shape }
  | {
      readonly object: Readonly<Record<string, Shape>>;
      readonly optional?: Readonly<Record<string, Shape>>;
    };

/** The shape of {@link BridgeState}. */
export const BRIDGE_STATE_SHAPE: Shape = {
  object: {
    call: {
      object: {
        phase: { enum: CALL_PHASES },
        media: { nullable: { enum: CALL_MEDIA } },
        placement: { nullable: { object: { id: "string", status: { enum: PLACEMENT_STATUSES } } } },
      },
      optional: {
        dropped: { enum: ["connection-lost", "expired", "unknown"] },
        tokenGeneration: "count",
        inference: { enum: ["active", "standby"] },
        phoneHandover: { enum: ["pending"] },
      },
    },
    muted: "boolean",
    session: {
      nullable: {
        object: {
          agent: "string",
          label: "string",
          cwd: { nullable: "string" },
          id: { nullable: "string" },
          bindingGeneration: "count",
          reachable: "boolean",
          activitySeen: "boolean",
        },
      },
    },
    agent: {
      object: {
        requests: { array: { object: { id: "string", delivery: { enum: DELIVERY_STATES } } } },
        lastEnded: { nullable: { object: { id: "string", delivery: { enum: ENDED_DELIVERIES } } } },
      },
      optional: { movedFrom: { nullable: { object: { label: "string", request: "string", status: { enum: MOVED_REQUEST_STATUSES } } } } },
    },
    permission: {
      nullable: { object: { id: "string", toolName: "string", description: "string" } },
    },
    features: {
      object: { remoteLinks: "boolean", voice: { object: { missing: { array: { enum: VOICE_SETTINGS } } } } },
    },
  },
  optional: {
    tcp: { enum: ["listening", "port-in-use"] },
    remoteLink: { nullable: { object: { id: "string", expiresAt: "string" } } },
  },
};

/** The shape of {@link AckEnvelope}. */
export const ACK_SHAPE: Shape = {
  object: { type: { enum: ["ack"] }, commandId: "string", rev: "count" },
  optional: { result: "unknown" },
};

/** The shape of {@link RejectedEnvelope}. */
export const REJECTED_SHAPE: Shape = {
  object: {
    type: { enum: ["rejected"] },
    commandId: "string",
    reason: { enum: REJECT_REASONS },
    message: "string",
  },
};

/** The shape of one say notice; its keys and outcomes are pinned in `say-notices.spec.ts`. */
export const SAY_NOTICE_SHAPE: Shape = {
  object: { sessionId: "string", text: "string", outcome: { enum: SAY_NOTICE_OUTCOMES } },
};

/** The shape of a {@link PollingSnapshot}, its answers' envelopes checked by {@link isAnswerEnvelope}. */
const SNAPSHOT_SHAPE: Shape = {
  object: {
    run: "string",
    rev: "count",
    answers: { array: { object: { seq: "count", envelope: "unknown" } } },
  },
  // `notices` is display only, so its contents never decide whether the answer is readable.
  optional: { state: BRIDGE_STATE_SHAPE, notices: "unknown" },
};

/** Whether `value` is a plain JSON object (not an array, not null). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether `value` matches `shape` exactly; see {@link Shape}. */
export function matches(shape: Shape, value: unknown): boolean {
  if (shape === "string") return typeof value === "string";
  if (shape === "boolean") return typeof value === "boolean";
  if (shape === "count")
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  if (shape === "unknown") return true;
  if ("enum" in shape) return typeof value === "string" && shape.enum.includes(value);
  if ("nullable" in shape) return value === null || matches(shape.nullable, value);
  if ("array" in shape)
    return Array.isArray(value) && value.every((item: unknown) => matches(shape.array, item));
  if (!isRecord(value)) return false;
  const optional = shape.optional ?? {};
  for (const [key, field] of Object.entries(shape.object)) {
    if (!Object.hasOwn(value, key) || !matches(field, value[key])) return false;
  }
  for (const key of Object.keys(value)) {
    if (Object.hasOwn(shape.object, key)) continue;
    const field = optional[key];
    if (field === undefined || !matches(field, value[key])) return false;
  }
  return true;
}

/** Whether `value` is an `ack` or `rejected` envelope. */
function isAnswerEnvelope(value: unknown): value is AckEnvelope | RejectedEnvelope {
  return matches(ACK_SHAPE, value) || matches(REJECTED_SHAPE, value);
}

/**
 * The snapshot in a poll's response body, or null when the body is not JSON or anything in it
 * fails its shape: the band then treats the bridge as unreachable rather than draw from a
 * partly valid answer.
 */
export function parseSnapshot(text: string): PollingSnapshot | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!matches(SNAPSHOT_SHAPE, value) || !isRecord(value)) return null;
  const answers = value["answers"];
  if (!Array.isArray(answers)) return null;
  for (const answer of answers) {
    if (!isRecord(answer) || !isAnswerEnvelope(answer["envelope"])) return null;
  }
  // Every field was checked against SNAPSHOT_SHAPE (and each answer's envelope above). The
  // notices part is the one exception: it keeps only the items that pass SAY_NOTICE_SHAPE, and a
  // part that is not a list is ignored, so an outcome this plugin does not know (a newer bridge)
  // loses that line and never the band's health or its claims.
  const { notices, ...rest } = value;
  const drawable = Array.isArray(notices) ? notices.filter((item) => matches(SAY_NOTICE_SHAPE, item)) : [];
  return { ...rest, ...(drawable.length === 0 ? {} : { notices: drawable }) } as unknown as PollingSnapshot;
}

/** The shapes of {@link PlaceCallResult}, one per outcome. */
export const PLACE_CALL_RESULT_SHAPES: readonly Shape[] = [
  { object: { outcome: { enum: ["placing"] }, call: "string" } },
  { object: { outcome: { enum: ["here"] } } },
  {
    object: {
      outcome: { enum: ["busy"] },
      call: "string",
      starting: "boolean",
      media: { nullable: { enum: ["laptop", "phone"] } },
      session: { object: { label: "string" } },
    },
  },
];

/** A `call.place` ack's result, or null when it is not one of the three answers exactly. */
export function parsePlaceCallResult(result: unknown): PlaceCallResult | null {
  // Checked against one of PLACE_CALL_RESULT_SHAPES, each of which is one PlaceCallResult variant.
  return PLACE_CALL_RESULT_SHAPES.some((shape) => matches(shape, result)) ? (result as PlaceCallResult) : null;
}

/** Whether a `page.focus` ack's result says a tab took focus; false for any other result. */
export function pageWasFocused(result: unknown): boolean {
  return (
    matches({ object: { focused: "boolean" } }, result) &&
    isRecord(result) &&
    result["focused"] === true
  );
}
