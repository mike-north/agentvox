/**
 * `@agtvox/contracts`: the types and zod schemas that every Agent Vox boundary shares, so the two
 * sides of a boundary (the MCP tool and `vox say`, the bridge and its surfaces, the bridge and
 * its agent and voice adapters) validate against one definition and cannot drift apart.
 *
 * Only data belongs here: types whose values could cross a wire, each with the schema that
 * accepts them. Live objects, callbacks and one adapter's internals stay in the package that owns
 * them.
 *
 * It is bundled into the published `agentvox` package today. Publishing the surface-facing
 * packages is expected once surfaces other than Claude Code mods are in scope, so this package
 * stays publish-ready: this one entry point (no deep imports), no runtime dependency but zod, and
 * nothing that assumes it ships inside `agentvox`.
 *
 * The workspace's dependency rule, which `scripts/boundary.test.ts` checks: `contracts` imports
 * only zod; the bridge imports only `contracts`; the agent adapters and the conversation engine
 * import `contracts` and the bridge's port types (type-only); the one composition root, the
 * published `agentvox` package, is the only package that imports everything and wires it
 * together. While the bridge, adapters and engine still live inside `agentvox`, the rule binds
 * `contracts` and the root's use of it.
 *
 * @packageDocumentation
 */
export { estimateSayTokens, SAY_TOKEN_BUDGET, SAY_TOKEN_LIMIT, SAY_TOKEN_REFUSAL_PREFIX, SAY_TOKEN_WEIGHTS, sayTooManyTokensMessage } from "./say-tokens.js";
export {
  doctorInputSchema,
  ringInputSchema,
  ringRequestSchema,
  ringResultSchema,
  DEFAULT_LISTEN_TIMEOUT,
  SHELL_SESSION_ID_RE,
  shellSessionIdSchema,
  listenInputSchema,
  listenResultSchema,
  type ListenResult, type ListenOfferResult, LISTEN_TIMEOUT_RANGE_MESSAGE,
  SAY_NOT_HEARD_OUTCOME, SAY_HELD_FOR_CALL_OUTCOME, SHELL_END_NO_NOTICE, SHELL_END_HANDED_TO_CALL,
  listenOfferResultSchema,
  LISTEN_RECEIPTS_HEADER,
  LISTEN_REPLY_NOTICE_RECEIPT,
  SHELL_END_CALLER_NOTICES,
  shellEndResultSchema,
  type ShellEndCallerNotice,
  SAY_EMPTY_MESSAGE,
  SAY_MAX_CHARS,
  MAX_HELD_SAYS,
  SAY_SENTENCE_GUIDANCE,
  SAY_NEEDS_REQUEST_MESSAGE,
  REPLY_TOKEN_FIELD_MAX_CHARS,
  SAY_SENT_OUTCOME,
  SAY_NOT_BOUND_SESSION_OUTCOME,
  SAY_WRONG_REQUEST_OUTCOME,
  SAY_NO_LIVE_CALL_OUTCOME,
  SAY_HELD_FOR_PERMISSION_OUTCOME,
  SAY_HOLD_FULL_OUTCOME,
  SAY_CONTAINS_TRIGGER_PHRASE_OUTCOME,
  SAY_OUTCOMES,
  SAY_RESULT_TEXT,
  sayInputSchema,
  sayResultSchema,
  sayShape,
  sayTokenRefusalSchema,
  sayReplyUnavailableSchema,
  sayRefusalOutcomeOf,
  isSayRefusalOutcome,
  SAY_REFUSAL_HTTP_STATUS,
  SAY_TOKEN_REFUSED_OUTCOME,
  SAY_REPLY_UNAVAILABLE_OUTCOME,
  type SayRefusalOutcome,
  sayTooLongMessage,
  type SayOutcome,
  readyInputSchema,
  readyRequestSchema,
  readyResultSchema,
  type ReadyResult,
} from "./tools.js";
export {
  containsReplyToken,
  maskReplyTokens,
  MASKED_REPLY_TOKEN,
  REPLY_TOKEN_BODY_CHARS,
  REPLY_TOKEN_BYTES,
  REPLY_TOKEN_IN_TEXT,
  REPLY_TOKEN_FRAGMENT_IN_TEXT,
  REPLY_TOKEN_PATTERN,
  REPLY_TOKEN_PREFIX,
  replyTokenAnswerSchema,
  CALL_START_TAG,
  CALL_START_ROW_MAX_CHARS,
  SAY_HOLDS_REPLY_TOKEN_MESSAGE,
  type ReplyTokenAnswer,
} from "./reply-token.js";
export {
  DELIVERY_STATES,
  agentDescriptionSchema,
  agentEventSchema,
  deliveryStateSchema,
  permissionDecisionSchema,
  spokenRequestSchema,
  type AgentDescription,
  type AgentEvent,
  type DelegatedRequest,
  type RequestContinuation,
  type DeliveryState,
  type ExchangeLine,
  type ExchangeSpeaker,
  type PermissionDecision,
  type SpokenRequest,
} from "./agent.js";
export {
  REQUEST_DROPPED_REASON_MAX_CHARS,
  requestClaimSchema,
  requestClaimedSchema,
  requestDeliveredSchema,
  requestDroppedSchema,
  type RequestClaim,
  type RequestClaimed,
  type RequestDelivered,
  type RequestDropped,
} from "./agent-envelopes.js";
export {
  BRIDGE_STOP_PATH,
  STOP_BLOCKING_PHASES,
  stopBridgeRequestSchema,
  stopBridgeResponseSchema,
  stopUnconfirmedSpeechSchema,
  type StopBlockingPhase,
  type StopBridgeRequest,
  type StopBridgeResponse,
  type StopUnconfirmedSpeech,
} from "./bridge-stop.js";
export { voiceCommandSchema, type VoiceCommand } from "./voice.js";
export {
  MAX_USER_NAME_CHARS,
  USER_NAME_PARAM,
  parseUserName,
  userNameProblem,
  userNameRefusal,
  USER_NAME_RULE,
  userNameSchema,
  voiceCallRequestSchema,
  type VoiceCallRequest,
} from "./call.js";
export {
  callDropReason,
  callDropDetail,
  type CallDropReason,
  type CallDropRecovery,
  VOICE_SETTINGS,
  bridgeStateSchema,
  callStandbySavingsSchema,
  type CallStandby,
  type CallStandbySavings,
  PHONE_HANDOVER_STATES,
  type PhoneHandover,
  type BridgeFeatures,
  type BridgeSessionState,
  type BridgeState,
  type CallMedia,
  type CallPhase,
  type CallPlacement,
  type EndedDelivery,
  type MovedFrom,
  MOVED_REQUEST_STATUSES,
  type MovedRequestStatus,
  ENDED_DELIVERIES,
  type RequestInFlight,
  type VoiceSetting,
} from "./surface-state.js";
export {
  COMMAND_NAMES,
  ICE_CONNECTION_STATES,
  PEER_CONNECTION_STATES,
  REJECT_REASONS,
  commandArgsSchemas,
  commandResultSchemas,
  isCommandName,
  rejectReasonSchema,
  type CommandArgs,
  type CommandName,
  type CommandResult,
  type IceConnectionState,
  type PeerConnectionState,
  type RejectReason,
} from "./surface-commands.js";
export {
  SURFACE_PROTOCOL,
  SURFACE_ROLES,
  ackEnvelopeSchema,
  bridgeEnvelopeSchema,
  commandEnvelopeSchema,
  rejectedEnvelopeSchema,
  surfaceEnvelopeSchema,
  surfaceEventBodySchema,
  receivedBridgeEnvelopeSchema,
  receivedSurfaceEventBodySchema,
  callEndedBySchema,
  type CallEndedBy,
  type ReceivedCallEndedBy,
  type ReceivedSurfaceEventBody,
  surfaceIdentitySchema,
  type AckEnvelope,
  type BridgeEnvelope,
  type CommandEnvelope,
  type EventEnvelope,
  type HelloEnvelope,
  type RejectedEnvelope,
  type StateEnvelope,
  type SurfaceEnvelope,
  type SurfaceEventBody,
  type SurfaceIdentity,
  type SurfaceRole,
} from "./surface-envelopes.js";
export { SOCKET_CLOSE, bridgeFrameSchema, receivedBridgeFrameSchema, type BridgeFrame, type HeartbeatFrame } from "./websocket-frames.js";
export { CORRELATION_ID_NAMES, correlationIdsSchema, type CorrelationIds } from "./correlation.js";

export {
  SAY_NOTICE_OUTCOMES,
  sayNoticeSchema,
  sayNoticesSchema,
  type SayNotice,
  type SayNoticeOutcome,
} from "./say-notice.js";
export { BRIDGE_RUN_DIR, BRIDGE_STATE_DIR, bridgeSocketPath } from "./bridge-socket.js";
export { sessionReportSchema, sessionRetirementSchema, type SessionReport, type SessionRetirement } from "./session-report.js";
export { contextClaimSchema, contextClaimedSchema, contextFallbackReasonSchema, contextFallbackSchema, contextReceiptSchema, contextRowSchema, type ContextClaim, type ContextFallback, type ContextFallbackReason, type ContextReceipt, type ContextRow } from "./context-delivery.js";

export { phoneLinkFailureCauseSchema, phoneLinkReadinessSchema, type PhoneLinkFailureCause } from "./phone-link-readiness.js";
export { mailboxFailureCauseSchema, type MailboxFailureCause } from "./mailbox-failure.js";

export { DELEGATION_RE, DELEGATION_TAG_RE, ENVELOPE_RE, EXCHANGE_RE, envelopeTag, quotedLine, quotedTurnText, requestHeader, UNNAMED_SPEAKER, userLineLabel, VOICE_LINE_LABEL } from "./claude-envelope.js";

export { HEALTH_PATH, READY_PATH, RING_PATH, REJOIN_HEADER, SAY_PATH, SURFACE_SNAPSHOT_PATH, SURFACE_COMMANDS_PATH, REPLY_TOKEN_PATH, SESSION_REPORT_PATH, SESSION_RETIREMENT_PATH, REQUEST_CLAIM_PATH, REQUEST_DELIVERED_PATH, REQUEST_DROPPED_PATH, CONTEXT_CLAIM_PATH, CONTEXT_RECEIPT_PATH, CONTEXT_FALLBACK_PATH, SESSION_ID_HEADER, CALL_DROP_HEADER, TOKEN_GENERATION_HEADER } from "./plugin-routes.js";

export { receivedPollingSnapshotSchema, surfaceAnswerSchema, type PollingAnswer, type PollingSnapshot } from "./surface-polling.js";

export { SHELL_LIFECYCLE_PATHS, SHELL_INVITATION_PATH, SHELL_STATUS_PATH, LISTEN_PATH, LISTEN_DELIVERY_PATHS, LISTEN_RECEIPT_PATH, shellStatusSchema } from "./shell-routes.js";
