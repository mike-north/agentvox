/** Local HTTP endpoints and poll headers shared by the bridge and the Claude Code plugin. */

/** Answers whether a bridge is running. @public */
export const HEALTH_PATH = "/api/health";
/** Binds the calling session so the user can start a call to it. @public */
export const READY_PATH = "/api/tools/ready";
/** Offers the user a call from the calling session. @public */
export const RING_PATH = "/api/tools/ring";

/** Opts a polling client into the retained phone call phase and deadline. @public */
export const REJOIN_HEADER = "x-agentvox-rejoin";

/** Takes a reply for the voice agent to speak. @public */
export const SAY_PATH = "/api/tools/say";
/** Answers a polling surface with state, command answers and notices. @public */
export const SURFACE_SNAPSHOT_PATH = "/api/surface/snapshot";
/** Takes a surface's commands. @public */
export const SURFACE_COMMANDS_PATH = "/api/surface/commands";
/** Gives the bound session's plugin the current call's reply token. @public */
export const REPLY_TOKEN_PATH = "/api/reply-token";
/** Takes the plugin's report of its session's state. @public */
export const SESSION_REPORT_PATH = "/api/session-report";
/** Takes word that a session has ended. @public */
export const SESSION_RETIREMENT_PATH = "/api/session-retirement";
/** Hands a waiting spoken request to the plugin that claims it. @public */
export const REQUEST_CLAIM_PATH = "/api/requests/claim";
/** Takes word that a claimed request reached the session. @public */
export const REQUEST_DELIVERED_PATH = "/api/requests/delivered";
/** Takes word that a claimed request could not be delivered. @public */
export const REQUEST_DROPPED_PATH = "/api/requests/dropped";
/** Hands a request's conversation context to the plugin that claims it. @public */
export const CONTEXT_CLAIM_PATH = "/api/context/claim";
/** Takes word that claimed context reached the session. @public */
export const CONTEXT_RECEIPT_PATH = "/api/context/receipt";
/** Takes word that claimed context must travel another way. @public */
export const CONTEXT_FALLBACK_PATH = "/api/context/fallback";

/** The header naming the caller's own session, which a plugin sends to collect its notices. @public */
export const SESSION_ID_HEADER = "x-agentvox-session-id";

/** The poll header (`1`) by which a client asks for the call's last unexpected end in state. @public */
export const CALL_DROP_HEADER = "x-agentvox-call-drop";

/**
 * The poll header (`1`) by which a client asks for the public number of the call's reply token in
 * state (`call.tokenGeneration`): the bound session's plugin, which hands each new token over.
 *
 * @public
 */
export const TOKEN_GENERATION_HEADER = "x-agentvox-token-generation";
