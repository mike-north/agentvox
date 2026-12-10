/**
 * Opens the companion page in the user's default browser by running the platform's opener
 * (`open`, `xdg-open`, or `cmd /c start`). The opener is started with a scrubbed environment
 * ({@link scrubbedEnv}), so a loader hook or credential in the bridge's own environment never
 * reaches it. Best effort: a failure to open is not reported, because the page address is printed
 * regardless. That holds for an opener that cannot even be started (a sandbox refusing to run it
 * makes `spawn` throw at once on macOS), so opening never fails the command that asked for it.
 *
 * The process spawner is a parameter so tests can observe what would be run and with what
 * environment without opening a browser.
 */
import { spawn } from "node:child_process";
import { scrubbedEnv } from "./claude/run-command.js";

/** Starts `file` with `args`; the opener's environment is `options.env`. Outcome is ignored. */
export type OpenerSpawn = (file: string, args: readonly string[], options: { readonly env: Record<string, string> }) => void;

/** The desktop owns the opener's lifetime, which may include waiting for the browser to exit. */
const launchOpener: OpenerSpawn = (file, args, options) => {
  const child = spawn(file, args, { ...options, detached: true, stdio: "ignore", windowsHide: true });
  child.once("error", () => { /* The caller already has the page address. */ });
  child.unref();
};

/** Opens `url` with the opener for `platform`, started with a scrubbed environment. */
export function openBrowser(
  url: string,
  platform: NodeJS.Platform = process.platform,
  launch: OpenerSpawn = launchOpener,
): void {
  const [file, args] =
    platform === "darwin"
      ? ["open", [url]]
      : platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  try {
    launch(file, args, { env: scrubbedEnv() });
  } catch {
    // The caller already has the page address.
  }
}
