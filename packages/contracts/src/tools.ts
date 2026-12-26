/**
 * The `say` tool's contract, defined once. The stdio MCP server imports it from here to advertise
 * the input to Claude, and `/api/tools/say` imports it to re-validate each call on arrival and
 * answer with an outcome; `bin/vox`, which runs no Node, carries a block generated from these
 * definitions (`scripts/generate-vox-constants.ts`) and leaves the token-estimate refusal
 * (`say-tokens.ts`) to the route.
 * So the surfaces can never disagree about what a valid call looks like or what Claude is told
 * about it. `listen`, `doctor` and `ready` also have shared input schemas here.
 */
import { z } from "zod";
import { containsReplyToken, REPLY_TOKEN_PREFIX, SAY_HOLDS_REPLY_TOKEN_MESSAGE } from "./reply-token.js";
import { estimateSayTokens, sayTooManyTokensMessage, SAY_TOKEN_BUDGET } from "./say-tokens.js";

/**
 * Longest text Claude may ask the voice agent to speak in one `say` call: room for six sentences
 * of about 25 words each. The sentence count is guidance to Claude, not enforced; only this cap
 * is. Counted after trimming in Unicode code points: the unit JSON Schema's `maxLength` (which the MCP tool advertises) and
 * zod's `.max()` (from zod 4.5) count, so an emoji is one character even though it is two UTF-16
 * code units. `bin/vox` counts the same way.
 *
 * @see https://json-schema.org/draft/2020-12/json-schema-validation#section-6.3.1
 * @public
 */
export const SAY_MAX_CHARS = 900;

/** The reply length guidance used in agent and terminal help. @public */
export const SAY_SENTENCE_GUIDANCE = "six sentences";

/** Replies that can wait behind a permission question before a new reply is refused. @public */
export const MAX_HELD_SAYS = 4;

/** Plain-language wording for the count of replies waiting behind a permission question. */
function waitingReplies(count: number): string {
  const words = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
  return count === 1 ? "one reply is" : `${words[count] ?? String(count)} replies are`;
}

/** Why shell replies without a correlation ID are refused. @public */
export const SAY_NEEDS_REQUEST_MESSAGE = "say needs the request ID from listen";

/** Why a `say` call with no text (or only whitespace) is refused, on every surface. @public */
export const SAY_EMPTY_MESSAGE = "say needs the text to speak";

/**
 * Why a `say` call whose trimmed text is `length` code points long is refused. The MCP tool, the
 * HTTP API and `vox say` all give this wording; `bin/vox` gets it as a generated template with the
 * measured length left for Bash to fill in.
 *
 * @public
 */
export function sayTooLongMessage(length: number): string {
  return `say text is ${String(length)} characters; the limit is ${String(SAY_MAX_CHARS)}`;
}

/** Length of `text` in Unicode code points (a string iterates by code point). */
function codePointLength(text: string): number {
  let points = 0;
  for (const _ of text) points++;
  return points;
}

/**
 * Longest `replyToken` a call may carry. Real tokens are 36 characters; the cap keeps a wrong
 * value from being an unbounded string while leaving room for a later, longer shape.
 *
 * @public
 */
export const REPLY_TOKEN_FIELD_MAX_CHARS = 64;

/** The UUID versions and variant accepted for a shell identity, spelled so Bash can run the same pattern. @public */
export const SHELL_SESSION_ID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/;
/** A shell session's identity, as {@link SHELL_SESSION_ID_RE} accepts it. @public */
export const shellSessionIdSchema = z.uuid().regex(SHELL_SESSION_ID_RE);

/** Default wait leaves time for transport and receipt within the common MCP deadline. @public */
export const DEFAULT_LISTEN_TIMEOUT = 45;
/** The shortest wait, in seconds: answer at once with whatever is queued. @public */
export const MIN_LISTEN_TIMEOUT = 0;
/** The longest wait, in seconds, that one listen call may ask for. @public */
export const MAX_LISTEN_TIMEOUT = 600;
/** Why a listen timeout outside the accepted range is refused. @public */
export const LISTEN_TIMEOUT_RANGE_MESSAGE =
  'timeout must be a whole number from ' + String(MIN_LISTEN_TIMEOUT) + ' to ' + String(MAX_LISTEN_TIMEOUT) + ' seconds';

/** Fields of a `say` call. Spoken text only: up to six sentences, fewer when fewer will do. @public */
export const sayShape = {
  session: shellSessionIdSchema.optional().describe("The shell session ID, or VOX_SESSION."),
  requestId: z.string().min(1).optional().describe("For shell replies, the request ID returned by listen."),
  text: z
    .string()
    .trim()
    .min(1, { error: SAY_EMPTY_MESSAGE })
    .max(SAY_MAX_CHARS, {
      error: (issue) => sayTooLongMessage(typeof issue.input === "string" ? codePointLength(issue.input) : SAY_MAX_CHARS + 1),
    })
    // Text already refused as empty or over the cap gets only that reason, not a second one.
    .refine((text) => text === "" || codePointLength(text) > SAY_MAX_CHARS || estimateSayTokens(text) <= SAY_TOKEN_BUDGET, {
      error: (issue) => sayTooManyTokensMessage(typeof issue.input === "string" ? estimateSayTokens(issue.input) : SAY_TOKEN_BUDGET + 1),
    })
    // A token read aloud would hand the call to whoever heard it; text refused for its size gets
    // only that reason.
    .refine(
      (text) =>
        text === "" ||
        codePointLength(text) > SAY_MAX_CHARS ||
        estimateSayTokens(text) > SAY_TOKEN_BUDGET ||
        !containsReplyToken(text),
      { error: SAY_HOLDS_REPLY_TOKEN_MESSAGE },
    ),
  /**
   * The live call's reply token, from the latest Agent Vox message in the conversation. Optional
   * here so a newer client still works against an older bridge, whose messages carry none; the
   * bridge requires the live call's token for Claude replies. Shell replies use the shell
   * session and request IDs.
   */
  replyToken: z
    .string()
    .max(REPLY_TOKEN_FIELD_MAX_CHARS)
    .optional()
    .describe(`For Claude replies, the reply token from the latest Agent Vox message in this conversation (it starts with ${REPLY_TOKEN_PREFIX}). Shell replies use session and requestId.`),
};

/** Complete `say` input as advertised to Claude. @public */
export const sayInputSchema = z.object(sayShape);

/** A bounded wait for a spoken request or a reply disposition in a shell session. @public */
export const listenInputSchema = z.strictObject({
  session: shellSessionIdSchema.optional(),
  claimId: z.uuidv4().optional(),
  timeout: z.number().int().min(MIN_LISTEN_TIMEOUT).max(MAX_LISTEN_TIMEOUT).default(DEFAULT_LISTEN_TIMEOUT),
});

/** Ownership of one attempt to deliver an item to a listening shell agent. */
const listenLeaseFields = { deliveryId: z.uuidv4(), expiresAt: z.number().int() };
const listenRequestResult = z.object({ outcome: z.literal("request"), ...listenLeaseFields, request: z.object({
  id: z.string(),
  exchange: z.array(z.object({ speaker: z.enum(["user", "voice"]), text: z.string() })).readonly(),
  continues: z.object({ requestId: z.string(), earlierWords: z.string().optional(), words: z.string() }).optional(),
}) });
/** The notice outcome for a reply nobody heard, and the value a listener sends in the {@link LISTEN_RECEIPTS_HEADER} header to say it can receipt one. @public */
export const LISTEN_REPLY_NOTICE_RECEIPT = "reply-not-heard";

/** A disposition for a completed request, addressed by the original request ID. */
const listenNoticeResult = z.strictObject({ outcome: z.literal(LISTEN_REPLY_NOTICE_RECEIPT), requestId: z.string() });
const listenOtherResults = [
  z.object({ outcome: z.literal("timeout") }),
  z.object({ outcome: z.literal("wrong-session") }),
  z.object({ outcome: z.literal("already-listening") }),
  z.object({ outcome: z.literal("cancelled") }),
  z.object({ outcome: z.literal("delivery-expired") }),
  z.object({ outcome: z.literal("bridge-unavailable") }),
] as const;

/** Response published to the CLI or MCP caller. @public */
export const listenResultSchema = z.discriminatedUnion("outcome", [listenRequestResult, listenNoticeResult, ...listenOtherResults]);

/** Private socket header advertising that this listener can receipt leased reply notices. @public */
export const LISTEN_RECEIPTS_HEADER = "agentvox-listen-receipts";

/** Private bridge response, with leased notices offered only to listeners that can receipt them. @public */
export const listenOfferResultSchema = z.discriminatedUnion("outcome", [
  listenRequestResult, listenNoticeResult.extend(listenLeaseFields), ...listenOtherResults,
]);

/** A listen answer on the wire, including failures reported by the client transport. @public */
export type ListenResult = z.infer<typeof listenResultSchema>;
/** The bridge's private answer to a listener, whose notices may carry a delivery lease. @public */
export type ListenOfferResult = z.infer<typeof listenOfferResultSchema>;

/**
 * The `say` outcome for a reply refused for its reply token (see {@link SAY_OUTCOMES}). Named once
 * here because three things must agree on it: the outcome table, the bridge's HTTP status for it
 * ({@link SAY_REFUSAL_HTTP_STATUS}) and the generated Bash that recognises the refusal.
 *
 * @public
 */
export const SAY_TOKEN_REFUSED_OUTCOME = "reply-token-refused";

/** The `say` outcome for a shell reply the call could not take yet; named once for the same reason. @public */
export const SAY_REPLY_UNAVAILABLE_OUTCOME = "reply-unavailable";

/** The `say` outcome for a completed reply whose speech was not confirmed; see {@link SAY_OUTCOMES}. @public */
export const SAY_NOT_HEARD_OUTCOME = "not-heard";
/** The `say` outcome, and shell end notice, for speech held until the same call can take it; see {@link SAY_OUTCOMES}. @public */
export const SAY_HELD_FOR_CALL_OUTCOME = "held-for-call";
/** The `say` outcome for a reply handed to the voice agent; see {@link SAY_OUTCOMES}. @public */
export const SAY_SENT_OUTCOME = "sent";
/** The `say` outcome when another session holds the binding; see {@link SAY_OUTCOMES}. @public */
export const SAY_NOT_BOUND_SESSION_OUTCOME = "not-bound-session";
/** The `say` outcome when a shell reply names a request other than the current one; see {@link SAY_OUTCOMES}. @public */
export const SAY_WRONG_REQUEST_OUTCOME = "wrong-request";
/** The `say` outcome when no live call could accept the reply; see {@link SAY_OUTCOMES}. @public */
export const SAY_NO_LIVE_CALL_OUTCOME = "no-live-call";
/** The `say` outcome for a reply waiting behind a permission question; see {@link SAY_OUTCOMES}. @public */
export const SAY_HELD_FOR_PERMISSION_OUTCOME = "held-for-permission";
/** The `say` outcome when {@link MAX_HELD_SAYS} replies already wait; see {@link SAY_OUTCOMES}. @public */
export const SAY_HOLD_FULL_OUTCOME = "hold-full";
/** The `say` outcome for text holding a phrase the voice agent acts on; see {@link SAY_OUTCOMES}. @public */
export const SAY_CONTAINS_TRIGGER_PHRASE_OUTCOME = "contains-trigger-phrase";
/** The shell end notice when no live call owned the session's requests; see {@link SHELL_END_CALLER_NOTICES}. @public */
export const SHELL_END_NO_NOTICE = "none";
/** The shell end notice when the call accepted the ending notice; see {@link SHELL_END_CALLER_NOTICES}. @public */
export const SHELL_END_HANDED_TO_CALL = "handed-to-call";

/**
 * What `session end` reports about telling the caller. `none`: no live call owns the session's
 * requests, so there was no one to tell. `handed-to-call`: the notice (and any reply the bridge
 * still held) was handed to the call; whether it was heard is observed in the background.
 * `held-for-call`: the call could not accept it yet, so the caller has not been told; the bridge
 * holds the notice and speaks it to that same call, once, when it can take it.
 *
 * @public
 */
export const SHELL_END_CALLER_NOTICES = [SHELL_END_NO_NOTICE, SHELL_END_HANDED_TO_CALL, SAY_HELD_FOR_CALL_OUTCOME] as const;
/** One of {@link SHELL_END_CALLER_NOTICES}: what `session end` reports about telling the caller. @public */
export type ShellEndCallerNotice = (typeof SHELL_END_CALLER_NOTICES)[number];

/** The bridge's 200 answer to ending a shell session. @public */
export const shellEndResultSchema = z.strictObject({ ok: z.literal(true), callerNotice: z.enum(SHELL_END_CALLER_NOTICES) });

/**
 * What the bridge did with a `say` call it accepted. `sent`: the text went to the voice agent
 * through a currently open transport; this is a handoff, not confirmation of audio playout.
 * `not-heard`: a completed shell request's reply, cued in standby or refused by the voice service,
 * went unconfirmed. A retry reports
 * this disposition without sending another copy. The same disposition is available through listen.
 * `no-live-call`: no live voice session accepted the text, so the reply belongs in the terminal.
 * `reply-unavailable`: the shell request's call could not take the reply yet. The request stays
 * pending and the agent can retry the same saved reply. The bridge also keeps the reply for that
 * call and speaks it, once, as soon as the call can take it.
 * `held-for-call`: the call kept refusing the reply for a whole delivery lease, so the bridge took
 * the reply over: the request is complete and the queue moves on, and the bridge speaks the reply
 * to that same call, once, when it can take it, never to another caller. Nothing confirms it was
 * heard; if that call ends first, nobody hears it.
 * `not-bound-session`: the caller is a Claude Code session
 * other than the one the bridge is bound to, so nothing was spoken; the bridge serves one
 * session's voice, and the tool is available in every session where the MCP server is
 * registered. `wrong-request`: the shell request ID has no matching claimed turn or completed reply.
 * `held-for-permission`: a permission question is waiting for the user's spoken answer, and a
 * reply beside it could steer that answer, so the text waits and plays once the question is
 * settled; if the call ends or the bridge is re-bound first, it is dropped unspoken, except that a
 * call that dropped (an end the user did not choose) keeps it to be offered on the next call, as
 * the bridge keeps the reply a drop left unheard. The answer is given when the reply is held, before
 * its fate is known and with no later result, so its text covers a drop and every other ending.
 * `hold-full`: as many replies as the bridge holds behind a question already wait, so this one
 * was not spoken. `contains-trigger-phrase`: the text holds a phrase the bridge acts on when the
 * voice agent speaks it (stopping Claude, hanging up, or the pending permission's answer), so it
 * was not spoken. `reply-token-refused`: a call is live, but the say did not carry its reply token
 * (missing, wrong or retired), so it did not come through the bound session's main agent and was
 * not spoken. It and `reply-unavailable` travel as rejections ({@link SAY_REFUSAL_HTTP_STATUS}), so
 * a client too old to know them shows the text as a rejection rather than as sent.
 *
 * @public
 */
export const SAY_OUTCOMES = [
  SAY_SENT_OUTCOME,
  SAY_NOT_HEARD_OUTCOME,
  SAY_NOT_BOUND_SESSION_OUTCOME,
  SAY_WRONG_REQUEST_OUTCOME,
  SAY_NO_LIVE_CALL_OUTCOME,
  SAY_REPLY_UNAVAILABLE_OUTCOME,
  SAY_HELD_FOR_CALL_OUTCOME,
  SAY_HELD_FOR_PERMISSION_OUTCOME,
  SAY_HOLD_FULL_OUTCOME,
  SAY_CONTAINS_TRIGGER_PHRASE_OUTCOME,
  SAY_TOKEN_REFUSED_OUTCOME,
] as const;
/** One of {@link SAY_OUTCOMES}: what the bridge did with a `say` call. @public */
export type SayOutcome = (typeof SAY_OUTCOMES)[number];

/** Body of the bridge's 200 answer to a `say` call. @public */
export const sayResultSchema = z.object({ ok: z.literal(true), outcome: z.enum(SAY_OUTCOMES) });

/**
 * The one-line, non-error result each outcome gives Claude. The MCP tool returns it as the tool
 * result and `vox say` prints it on stdout, so both surfaces answer alike; `bin/vox` runs no Node
 * and prints these strings from a block generated from this table.
 *
 * @public
 */
export const SAY_RESULT_TEXT: Readonly<Record<SayOutcome, string>> = {
  [SAY_SENT_OUTCOME]: "Sent to the voice agent.",
  [SAY_NOT_HEARD_OUTCOME]: "Speech not confirmed for this reply. Put your reply in the terminal. The request is complete. Do not send it again.",
  [SAY_NO_LIVE_CALL_OUTCOME]: "Not spoken: no live call could accept this reply; nobody heard it. Put your reply in the terminal.",
  [SAY_REPLY_UNAVAILABLE_OUTCOME]: "Not spoken yet: the call could not accept this reply. Keep it pending and retry the same request ID and saved reply.",
  [SAY_HELD_FOR_CALL_OUTCOME]:
    "Held: the call kept refusing this reply, so Agent Vox will speak it to that same call once it can, and never to another caller. The request is complete: do not send it again; listen for the next request.",
  [SAY_NOT_BOUND_SESSION_OUTCOME]:
    "Not spoken: Agent Vox is bound to another session; carry on in the terminal.",
  [SAY_WRONG_REQUEST_OUTCOME]: "Not spoken: give the request ID from listen for the current shell turn.",
  [SAY_HELD_FOR_PERMISSION_OUTCOME]:
    "Held: a permission question is waiting for the user's spoken answer. This reply plays once it is answered or passes to the terminal, within about a minute. If the call drops first, it may be offered on the user's next call; if the call ends any other way, nobody hears it. Do not send it again.",
  [SAY_HOLD_FULL_OUTCOME]:
    `Not spoken: ${waitingReplies(MAX_HELD_SAYS)} already waiting behind a permission question; nobody heard this one. Put your reply in the terminal.`,
  [SAY_CONTAINS_TRIGGER_PHRASE_OUTCOME]:
    "Not spoken: the text contains a phrase the voice agent acts on (stopping Claude, hanging up, or a permission answer); nobody heard it. Say the same thing in other words.",
  [SAY_TOKEN_REFUSED_OUTCOME]:
    "Not spoken: this reply did not carry the reply token for the current call. Use the token from the latest Agent Vox message in this conversation; subagents never speak, so report to the main agent. Put your reply in the terminal. If every reply is refused, this session's Agent Vox plugin or MCP server is older than the bridge: update Agent Vox, then restart the Claude Code session.",
};

/**
 * The outcomes the bridge answers with a non-200 status instead of `{ ok: true, outcome }`, and that
 * status. A client too old to know the outcome reads any 200 as sent, but shows a rejection's body,
 * so these unspoken outcomes travel as rejections whose `error` is the outcome's result text. The
 * route, the MCP tool and the generated `vox say` all take the pairing from here.
 *
 * @public
 */
export const SAY_REFUSAL_HTTP_STATUS = {
  [SAY_TOKEN_REFUSED_OUTCOME]: 403,
  [SAY_REPLY_UNAVAILABLE_OUTCOME]: 503,
} as const satisfies Partial<Record<SayOutcome, number>>;

/** A `say` outcome the bridge reports as a rejection; see {@link SAY_REFUSAL_HTTP_STATUS}. @public */
export type SayRefusalOutcome = keyof typeof SAY_REFUSAL_HTTP_STATUS;

/** True when the bridge reports `outcome` as a rejection rather than a 200 answer. @public */
export function isSayRefusalOutcome(outcome: SayOutcome): outcome is SayRefusalOutcome {
  return Object.hasOwn(SAY_REFUSAL_HTTP_STATUS, outcome);
}

/** The bridge's rejection body for a `say` refused for its reply token. @public */
export const sayTokenRefusalSchema = z.strictObject({
  ok: z.literal(false),
  outcome: z.literal(SAY_TOKEN_REFUSED_OUTCOME),
  error: z.string(),
});

/** The bridge's rejection body when a shell reply remains retryable. @public */
export const sayReplyUnavailableSchema = z.strictObject({
  ok: z.literal(false),
  outcome: z.literal(SAY_REPLY_UNAVAILABLE_OUTCOME),
  error: z.string(),
});

/** Either refusal body; which status it may arrive with is {@link SAY_REFUSAL_HTTP_STATUS}'s. */
const sayRefusalSchema = z.discriminatedUnion("outcome", [sayTokenRefusalSchema, sayReplyUnavailableSchema]);

/**
 * The refusal outcome a rejected `say` answer reports, or undefined when the status and body are
 * not one of the bridge's refusals (a real rejection, or a body for another status).
 *
 * @public
 */
export function sayRefusalOutcomeOf(status: number, body: unknown): SayRefusalOutcome | undefined {
  const parsed = sayRefusalSchema.safeParse(body);
  if (!parsed.success) return undefined;
  return SAY_REFUSAL_HTTP_STATUS[parsed.data.outcome] === status ? parsed.data.outcome : undefined;
}

/**
 * The `doctor` tool's input: none. `doctor` reports what the running bridge is doing, read-only,
 * and has no option on either agent surface, so `vox doctor` and the MCP tool validate against
 * this one empty, strict schema and cannot drift into different options.
 *
 * @public
 */
export const doctorInputSchema = z.strictObject({});

/** The tool takes no arguments. Its client supplies a caller-controlled session identity, which cannot authorize pickup. @public */
export const ringInputSchema = z.strictObject({});

/** Requests pickup for the named session, subject to the bridge's binding and availability checks. @public */
export const ringRequestSchema = ringInputSchema.extend({ sessionId: z.string().trim().min(1).max(128) });

/** Both terminal surfaces relay the same pickup or refusal text. @public */
export const ringResultSchema = z.strictObject({ ok: z.boolean(), message: z.string() });
/**
 * The `ready` tool's input: none. `ready` gets a call ready for the asking agent's own session:
 * it binds an idle bridge to that session and brings the companion page up, so the person only
 * has to press Call. The session is always the caller's own (from its environment), never an
 * argument, so neither `vox ready` nor the MCP tool can name another session.
 *
 * @public
 */
export const readyInputSchema = z.strictObject({});

/**
 * What `POST /api/tools/ready` carries: the asking session's id, which each agent surface reads
 * from its own environment (`CLAUDE_CODE_SESSION_ID`). Trimmed, 1 to 128 characters, as a
 * surface names a session in `session.bind`.
 *
 * @public
 */
export const readyRequestSchema = z.strictObject({
  sessionId: z.string().trim().min(1).max(128),
});

/**
 * What the bridge decided for a `ready`. Only `ready` changed anything (it may have bound the
 * session); no outcome starts, places, moves or ends a call:
 *  - `ready`: no call was up or being placed; the bridge is bound to the asking session now and
 *    waits for the person to press Call on the page. `pageRaised` says whether an existing page
 *    tab was brought forward (when not, the caller opens the page);
 *  - `here`: a call is already up, or being placed, on the asking session; nothing changed;
 *  - `busy`: a call is up (`starting` false) or being placed (`starting` true) on another
 *    session, named by its label; nothing changed;
 *  - `unknown-session`: the bridge cannot find the asking session; nothing changed;
 *  - `unavailable`: the bridge cannot get a call ready now (voice settings missing, a shell call
 *    holding the binding, or the bridge stopping), said in `message`; nothing changed.
 *
 * @public
 */
export const readyResultSchema = z.discriminatedUnion("outcome", [
  z.strictObject({ outcome: z.literal("ready"), session: z.strictObject({ label: z.string() }), pageRaised: z.boolean() }),
  z.strictObject({ outcome: z.literal("here"), session: z.strictObject({ label: z.string() }), pageRaised: z.boolean() }),
  z.strictObject({ outcome: z.literal("busy"), starting: z.boolean(), session: z.strictObject({ label: z.string() }) }),
  z.strictObject({ outcome: z.literal("unknown-session"), message: z.string() }),
  z.strictObject({ outcome: z.literal("unavailable"), message: z.string() }),
]);

/** A `ready` decision, as the bridge answers it and both agent surfaces read it. @public */
export type ReadyResult = z.infer<typeof readyResultSchema>;
