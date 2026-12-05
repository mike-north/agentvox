/** Shared vocabulary for event payloads, independent of the components that emit them. */

/** Hook names use the path segment each endpoint is served under. */
export const HOOK_NAMES = ["user-prompt-submit", "stop", "post-tool-use", "notification", "permission-request"] as const;
export type HookName = (typeof HOOK_NAMES)[number];
