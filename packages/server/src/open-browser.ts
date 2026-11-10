/**
 * Opens the companion page in the user's default browser by running the platform's opener
 * (`open`, `xdg-open`, or `cmd /c start`). The opener is started with a scrubbed environment
 * ({@link scrubbedEnv}), so a loader hook or credential in the bridge's own environment never
 * reaches it. Best effort: a failure to open is not reported, because the page address is printed
 * regardless.
 *
 * The process spawner is a parameter so tests can observe what would be run and with what
 * environment without opening a browser.
 */
import { execFile } from "node:child_process";
import { scrubbedEnv } from "./claude/run-command.js";

/** Starts `file` with `args`; the opener's environment is `options.env`. Outcome is ignored. */
export type OpenerSpawn = (file: string, args: readonly string[], options: { readonly env: Record<string, string> }) => void;

/** The production spawner: `execFile`, with its result ignored. */
const execOpener: OpenerSpawn = (file, args, options) => {
  execFile(file, [...args], { env: options.env }, () => {
    // best effort
  });
};

/** Opens `url` with the opener for `platform`, started with a scrubbed environment. */
export function openBrowser(
  url: string,
  platform: NodeJS.Platform = process.platform,
  spawn: OpenerSpawn = execOpener,
): void {
  const [file, args] =
    platform === "darwin"
      ? ["open", [url]]
      : platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  spawn(file, args, { env: scrubbedEnv() });
}
