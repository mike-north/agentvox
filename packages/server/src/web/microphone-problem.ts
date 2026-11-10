/**
 * Why a call's microphone is not on the system's default input, as the page states it. Kept in
 * its own DOM-free module so `call-view.ts` can reason about it without the browser APIs that
 * `default-microphone.ts` depends on.
 *
 * `kept-previous`: the new default could not be opened, so the call stays on the device it had.
 * `lost`: the device in use went away and no other could be opened, so the user cannot be heard.
 */
export type MicrophoneSwitchProblem = "kept-previous" | "lost";
