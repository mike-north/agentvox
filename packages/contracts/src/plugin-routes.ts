/** Local HTTP endpoints and poll headers shared by the bridge and the Claude Code plugin. */

export const HEALTH_PATH = "/api/health";
export const READY_PATH = "/api/tools/ready";
export const RING_PATH = "/api/tools/ring";

/** Opts a polling client into the retained phone call phase and deadline. */
export const REJOIN_HEADER = "x-agentvox-rejoin";

export const SAY_PATH = "/api/tools/say";
export const SURFACE_SNAPSHOT_PATH = "/api/surface/snapshot";
export const SURFACE_COMMANDS_PATH = "/api/surface/commands";
export const REPLY_TOKEN_PATH = "/api/reply-token";
export const SESSION_REPORT_PATH = "/api/session-report";
export const SESSION_RETIREMENT_PATH = "/api/session-retirement";
export const REQUEST_CLAIM_PATH = "/api/requests/claim";
export const REQUEST_DELIVERED_PATH = "/api/requests/delivered";
export const REQUEST_DROPPED_PATH = "/api/requests/dropped";
export const CONTEXT_CLAIM_PATH = "/api/context/claim";
export const CONTEXT_RECEIPT_PATH = "/api/context/receipt";
export const CONTEXT_FALLBACK_PATH = "/api/context/fallback";

/** The header naming the caller's own session, which a plugin sends to collect its notices. */
export const SESSION_ID_HEADER = "x-agentvox-session-id";

/** The poll header (`1`) by which a client asks for the call's last unexpected end in state. */
export const CALL_DROP_HEADER = "x-agentvox-call-drop";

/**
 * The poll header (`1`) by which a client asks for the public number of the call's reply token in
 * state (`call.tokenGeneration`): the bound session's plugin, which hands each new token over.
 */
export const TOKEN_GENERATION_HEADER = "x-agentvox-token-generation";
