/**
 * Lifecycle of the voice connection as the UI sees it. Kept in its own DOM-free module so code
 * that only reasons about the call (such as `call-view.ts`) can be type-checked and tested
 * without the browser APIs `voice-client.ts` depends on.
 */
export type VoiceState = "idle" | "connecting" | "live" | "closing";
