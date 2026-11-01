/** Public surface of the relay package: the server factory and the pieces the bridge reuses. */
export { createRelayServer, DEFAULT_RELAY_OPTIONS, BRIDGE_WS_PATH, type RelayServer, type RelayServerOptions } from "./server.js";
export { SessionRegistry, type Registration, type RegisterResult } from "./registry.js";
export { BridgeLink, type ForwardResult } from "./bridge-link.js";
export { generateSessionCode, normalizeSessionCode, formatSessionCode } from "./session-codes.js";
export * from "./protocol.js";
