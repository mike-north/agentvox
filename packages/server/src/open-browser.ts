/**
 * Opens the companion page in the user's default browser by running the platform's opener
 * (`open`, `xdg-open`, or `cmd /c start`). The opener is started with a scrubbed environment
 * ({@link scrubbedEnv}), so a loader hook or credential in the bridge's own environment never
 * reaches it. Best effort: opening never fails the command that asked for it. An opener the system
 * refuses at once (`spawn` throws, as it does for EPERM) is reported to the caller, so it can tell
 * the person to open the address themselves. A failure that arrives later is not reported.
 *
 * The process spawner is a parameter so tests can observe what would be run and with what
 * environment without opening a browser.
 */
import { spawn } from "node:child_process";
import { scrubbedEnv } from "./claude/run-command.js";

/** Starts `file` with `args`; the opener's environment is `options.env`. Throws when it is refused at once. */
export type OpenerSpawn = (file: string, args: readonly string[], options: { readonly env: Record<string, string> }) => void;

/** The desktop owns the opener's lifetime, which may include waiting for the browser to exit. */
const launchOpener: OpenerSpawn = (file, args, options) => {
  const child = spawn(file, args, { ...options, detached: true, stdio: "ignore", windowsHide: true });
  child.once("error", () => { /* The caller already has the page address. */ });
  child.unref();
};

/**
 * Opens `url` with the opener for `platform`, started with a scrubbed environment. False means the
 * opener was refused at once, so no page will appear. True does not promise that one will: the
 * opener can still fail later, or find no browser.
 */
export function openBrowser(
  url: string,
  platform: NodeJS.Platform = process.platform,
  launch: OpenerSpawn = launchOpener,
): boolean {
  const [file, args] =
    platform === "darwin"
      ? ["open", [url]]
      : platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  try {
    launch(file, args, { env: scrubbedEnv() });
    return true;
  } catch {
    return false;
  }
}
