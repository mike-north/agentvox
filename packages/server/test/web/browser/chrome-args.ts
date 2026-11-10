/**
 * The command line for the device-follow check's throwaway Chrome (`device-follow.mjs`).
 *
 * The check's stand-in for the voice model plays a continuous tone through the page's audio
 * element, so Chrome must run with its audio muted: without `--mute-audio` that tone reaches the
 * machine's speakers. The other flags give it a private profile, fake media devices that need no
 * permission prompt, and playback that needs no gesture.
 *
 * Written in erasable TypeScript only, so Node runs it as is from the plain-JS runner.
 *
 * @see https://webrtc.org/getting-started/testing (fake media flags)
 * @see https://peter.sh/experiments/chromium-command-line-switches/#mute-audio
 */

/** Silences every sound the Chrome makes; the check must never be heard. */
export const MUTE_AUDIO = "--mute-audio";

/** The arguments for one check run, with its own profile directory. */
export function deviceFollowChromeArgs(profileDir: string): string[] {
  return [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    "--autoplay-policy=no-user-gesture-required",
    MUTE_AUDIO,
    "about:blank",
  ];
}
