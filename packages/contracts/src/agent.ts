/**
 * The agent data contract: what passes between the bridge and the agent session it serves, as
 * data. A spoken request on its way into the session, the verdict on a permission request the
 * session is holding, and the names of the states a spoken request moves through on delivery.
 *
 * Only data lives here, for any agent platform: the events an agent reports ({@link AgentEvent}),
 * the description of the agent a bridge is serving ({@link AgentDescription}), and the requests
 * and verdicts that cross to it. The live port with methods and subscriptions (`AgentAdapter`)
 * belongs to the bridge, and one platform's own event types (today Claude Code's `ClaudeEvent`,
 * whose permission request carries a live callback) stay in that platform's adapter.
 *
 * @see ../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("The agent contract")
 */
import { z } from "zod";
import { contextRowSchema } from "./context-delivery.js";

/** A decision the server returns to a pending `PermissionRequest` hook. @public */
export type PermissionDecision =
  | { readonly behavior: "allow" }
  | { readonly behavior: "deny"; readonly message: string }
  /** No decision: Claude Code falls through to its normal terminal prompt. */
  | { readonly behavior: "passthrough" };

/** Runtime schema of a {@link PermissionDecision}. @public */
export const permissionDecisionSchema = z.discriminatedUnion("behavior", [
  z.object({ behavior: z.literal("allow") }),
  z.object({ behavior: z.literal("deny"), message: z.string() }),
  z.object({ behavior: z.literal("passthrough") }),
]);

/**
 * A spoken request on its way into the bound Claude Code session: the delegation id the voice
 * model gave it (the id in the envelope's tag) and the envelope text Claude reads. The id is how
 * the session's plugin claims and acknowledges the request, and how a hook that sees the
 * envelope enter the session is matched back to the delegation waiting for that confirmation.
 *
 * @public
 */
export interface SpokenRequest {
  readonly id: string;
  readonly text: string;
  /** Rows the session must still hold, and the full request to use if they are unavailable. */
  readonly context?: { readonly rows: readonly { readonly id: string; readonly text: string }[]; readonly fallback: string } | undefined;
}

/** Runtime schema of a {@link SpokenRequest}. @public */
export const spokenRequestSchema = z.object({ id: z.string(), text: z.string(), context: z.strictObject({ rows: z.array(contextRowSchema).nonempty().readonly(), fallback: z.string() }).optional() });

/** Who spoke a line of the conversation behind a spoken request: the user, or the voice model. @public */
export type ExchangeSpeaker = "user" | "voice";

/** One speaker's consecutive words in the conversation behind a spoken request. @public */
export interface ExchangeLine {
  readonly speaker: ExchangeSpeaker;
  /** What was said, on one line: transcript text with its whitespace collapsed. */
  readonly text: string;
}

/**
 * Says that a spoken request opens with the rest of an utterance an earlier request was cut from:
 * the earlier one was handed over before those words were transcribed, or while the user was still
 * talking. The two are one request, so an agent acts on them together.
 *
 * @public
 */
export interface RequestContinuation {
  /** The earlier request's id. */
  readonly requestId: string;
  /** What the user said in the earlier request, shortened; absent when no longer known. */
  readonly earlierWords?: string | undefined;
  /** This request's first words, the ones that carry the earlier request on. */
  readonly words: string;
}

/**
 * A spoken request as the bridge hands it to the bound agent's adapter, before any envelope: the
 * delegation id and the conversation it was spoken in, since the previous request, oldest first.
 * The user's lines are the request; the voice model's lines (its follow-up questions, kept short)
 * are context so the user's answers make sense, never the user's words and never consent to
 * anything. There is always at least one user line, and the last line is the user's. The adapter
 * decides how the exchange is worded for its agent (for Claude Code, the envelope in
 * `claude/envelope.ts`, which becomes a {@link SpokenRequest}'s text).
 *
 * @public
 */
export interface DelegatedRequest {
  readonly id: string;
  readonly exchange: readonly ExchangeLine[];
  /** The inclusive range containing the request when all its context rows were acknowledged. */
  readonly context?: { readonly first: number; readonly last: number; readonly required: readonly number[] };
  /** Present when the request opens with words that carry on an earlier one. */
  readonly continues?: RequestContinuation;
}

/**
 * The states a spoken request moves through on its way to an answer: `queued` (waiting for the
 * session), `delivered` (handed to it), `taken-up` (the session started on it), `answered` (the
 * agent replied) or `undelivered` (it never reached the session). Spoken requests queue, and none
 * is ever superseded by a later one, so there is no state for that. A request that ends because
 * its session went away mid-turn is reported only as how it ended (`EndedDelivery`), never as a
 * request in flight.
 *
 * @public
 */
export const DELIVERY_STATES = ["queued", "delivered", "taken-up", "answered", "undelivered"] as const;
/** One of {@link DELIVERY_STATES}: where a spoken request is on its way to an answer. @public */
export type DeliveryState = (typeof DELIVERY_STATES)[number];

/** Runtime schema of a {@link DeliveryState}. @public */
export const deliveryStateSchema = z.enum(DELIVERY_STATES);

/**
 * What the bridge knows of the agent it serves: which platform it is, the one session it is bound
 * to, and what that agent can do. Data only, so it can be published in state and logged.
 *
 * `session.id` and `session.cwd` are null until a session is adopted. `reachable` says the bridge
 * has a path to deliver a request now; `activitySeen` says the session has shown activity since
 * the bridge bound it (the proof a plugin or hook is attached). `capabilities` says what the
 * bridge may ask of this agent: `interrupt` to stop a running turn, `permissionsByVoice` to
 * answer its permission requests from the call.
 *
 * @public
 */
export interface AgentDescription {
  /** The agent platform's name, such as `claude-code`. */
  readonly platform: string;
  readonly session: {
    readonly id: string | null;
    readonly label: string;
    readonly cwd: string | null;
    readonly reachable: boolean;
    readonly activitySeen: boolean;
  };
  readonly capabilities: {
    readonly interrupt: boolean;
    readonly permissionsByVoice: boolean;
  };
}

/** Runtime schema of an {@link AgentDescription}. @public */
export const agentDescriptionSchema = z.strictObject({
  platform: z.string(),
  session: z.strictObject({
    id: z.string().nullable(),
    label: z.string(),
    cwd: z.string().nullable(),
    reachable: z.boolean(),
    activitySeen: z.boolean(),
  }),
  capabilities: z.strictObject({ interrupt: z.boolean(), permissionsByVoice: z.boolean() }),
});

/**
 * Something that happened in the agent session, in the vocabulary of any agent platform. An
 * adapter represents one bound session and drops the platform's host-global traffic before it
 * emits, so no event names a session. The agent's own event names stay inside its adapter.
 *
 *  - `turn.started`: the agent began a turn; `requestId` is the spoken request it was started
 *    for, or null for a prompt the user typed. `userPrompt` holds an observed excerpt of typed work;
 *    `userCommand` marks a command the user ran, whose own work replaces what came before it.
 *  - `turn.finished`: the turn ended, with the agent's final text. Only this answers the requests
 *    assigned to the turn; a spoken reply never does.
 *  - `tool.used`: the agent used a tool, with a one-line summary. `bySubagent` is true when a
 *    subagent or in-process teammate the agent started used it: that shows the subagent at work,
 *    not that the agent's own turn is running, since a background subagent can go on after the
 *    turn has ended.
 *  - `permission.requested` / `permission.withdrawn`: the agent is holding a permission request
 *    under `id`, or the hold ended without a verdict from the bridge. `terminalPrompt` marks a
 *    withdrawal that returned control to the terminal prompt.
 *  - `agent.idle`: the agent is waiting for the user, and why.
 *  - `agent.notice`: something the user should know, in a closed `category`: `permission` for a
 *    prompt that must be answered in the terminal, `other` for everything else.
 *  - `agent.changed`: the agent's description changed (reachability, first activity, adopted
 *    session).
 *  - `request.offered`: the shell bridge validated an attempt whose receipt is still uncertain.
 *  - `request.taken-up`: the adapter has evidence the session received the request.
 *  - `request.dropped`: the session refused a request it had claimed, and why.
 *  - `request.reoffered`: the previous claim was proven unsubmitted and offered anew; its
 *    delivery deadline starts again, without reporting a failure to the caller.
 *
 * A spoken reply is not an event. It reaches the call only through the bridge's `say` route, which
 * checks the live call's reply token, so no adapter can make the call speak by emitting.
 *
 * @public
 */
export type AgentEvent =
  | { readonly kind: "turn.started"; readonly requestId: string | null; readonly userPrompt?: string | undefined; readonly userCommand?: true | undefined }
  | { readonly kind: "turn.finished"; readonly finalText: string }
  | { readonly kind: "tool.used"; readonly toolName: string; readonly summary: string; readonly bySubagent: boolean }
  | { readonly kind: "permission.requested"; readonly id: string; readonly toolName: string; readonly description: string }
  | { readonly kind: "permission.withdrawn"; readonly id: string; readonly terminalPrompt?: true | undefined }
  | { readonly kind: "agent.idle"; readonly reason: string }
  | { readonly kind: "agent.notice"; readonly category: "permission" | "other"; readonly message: string }
  | { readonly kind: "agent.changed"; readonly description: AgentDescription }
  | { readonly kind: "request.offered"; readonly requestId: string }
  | { readonly kind: "request.taken-up"; readonly requestId: string }
  | { readonly kind: "request.reoffered"; readonly requestId: string }
  | { readonly kind: "request.dropped"; readonly requestId: string; readonly reason: string };

/** Runtime schema of an {@link AgentEvent}; strict, so a stray callback or session id is refused. @public */
export const agentEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("turn.started"), requestId: z.string().nullable(), userPrompt: z.string().optional(), userCommand: z.literal(true).optional() }),
  z.strictObject({ kind: z.literal("turn.finished"), finalText: z.string() }),
  z.strictObject({ kind: z.literal("tool.used"), toolName: z.string(), summary: z.string(), bySubagent: z.boolean() }),
  z.strictObject({ kind: z.literal("permission.requested"), id: z.string(), toolName: z.string(), description: z.string() }),
  z.strictObject({ kind: z.literal("permission.withdrawn"), id: z.string(), terminalPrompt: z.literal(true).optional() }),
  z.strictObject({ kind: z.literal("agent.idle"), reason: z.string() }),
  z.strictObject({ kind: z.literal("agent.notice"), category: z.enum(["permission", "other"]), message: z.string() }),
  z.strictObject({ kind: z.literal("agent.changed"), description: agentDescriptionSchema }),
  z.strictObject({ kind: z.literal("request.offered"), requestId: z.string() }),
  z.strictObject({ kind: z.literal("request.taken-up"), requestId: z.string() }),
  z.strictObject({ kind: z.literal("request.reoffered"), requestId: z.string() }),
  z.strictObject({ kind: z.literal("request.dropped"), requestId: z.string(), reason: z.string() }),
]);
