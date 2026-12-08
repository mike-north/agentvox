/**
 * The one place Agent Vox starts Chrome for automation. The call test loop and the browser checks
 * (`pnpm browser:device-follow`) both launch through it, and `scripts/check-chrome-launch-guard.ts`
 * fails the build when any other file spawns Chrome.
 *
 * It guarantees, for every Chrome it starts:
 * - **Muted.** `--mute-audio` is always on and no caller can turn it off: the stand-in voices these
 *   tools play must never reach the machine's speakers. The page still decodes and analyses what
 *   it receives; only Chrome's output is silenced.
 * - **A throwaway profile.** Chrome runs in the caller's scratch `profileDir`, never the user's own
 *   profile, and the module never touches the user's running Chrome.
 * - **Its own process group.** Chrome is spawned detached, so the group can be stopped as a unit.
 * - **Stopped by pid.** It is ended by the pid this module spawned (the process group that pid
 *   leads), never by name or port.
 *
 * A launch rejected by the OS carries the original spawn error so callers can report it.
 *
 * It does not drive the page: callers speak the DevTools protocol themselves, from the page
 * WebSocket URL a launch returns. It has no dependencies and uses erasable TypeScript only, so
 * Node runs it as is from plain-JS check runners as well as from the loop.
 *
 * @see https://chromedevtools.github.io/devtools-protocol/
 * @see https://webrtc.org/getting-started/testing (fake media flags)
 * @see https://peter.sh/experiments/chromium-command-line-switches/#mute-audio
 */
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Where Chrome lives on macOS, overridable for other machines with `VOX_E2E_CHROME`. */
export const CHROME_PATH = process.env["VOX_E2E_CHROME"] ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

/** Silences every sound this Chrome makes. Always present in {@link chromeArgs}. */
export const MUTE_AUDIO = "--mute-audio";

/** How long Chrome may take to open its DevTools port. */
const LAUNCH_TIMEOUT_MS = 20_000;

/** Flags the launcher owns, by name; a caller passing one in any form is a mistake, not a customisation. */
const LAUNCHER_OWNED_FLAGS = ["--mute-audio", "--user-data-dir", "--remote-debugging-port", "--headless"];

/**
 * The only shape of caller flag accepted: `--name` or `--name=value`. A bare `--` ends Chrome's
 * switch parsing (turning later flags, the mute included, into positional arguments), and Chrome
 * also reads single-dash forms (`-user-data-dir=…`) as switches, so neither is allowed.
 */
const CALLER_FLAG = /^--[A-Za-z0-9][A-Za-z0-9-]*(?:=.*)?$/s;

/** What a caller supplies; everything else about the command line is the launcher's. */
export interface ChromeLaunchOptions {
  /** A scratch directory for this Chrome's profile; never the user's own. */
  readonly profileDir: string;
  /** The child environment when the caller needs to isolate Chrome from its own process. */
  readonly env?: NodeJS.ProcessEnv;
  /** Flags beyond the launcher's (fake capture file, feature switches). Launcher-owned flags are refused. */
  readonly args?: readonly string[];
  /** The first page; `about:blank` unless given. */
  readonly url?: string;
  /** Told the pid at once, so a failure after the spawn still lets the caller stop it. */
  readonly onSpawn?: (pid: number) => void;
}

/** A started Chrome: its process and the DevTools WebSocket of its first page. */
export interface LaunchedChrome {
  readonly child: ChildProcess;
  readonly pid: number;
  /** The first page's DevTools WebSocket URL. */
  readonly pageWebSocketUrl: string;
}

/**
 * The command line for one Chrome: the caller's extra flags first, then the launcher's own, so a
 * caller's duplicate can never override them: headless, the scratch profile, fake media devices
 * that need no permission prompt, playback that needs no gesture, and {@link MUTE_AUDIO}; the
 * first page last. Throws on a caller flag that is not `--name[=value]`, that is launcher-owned,
 * or on a `url` that could be read as a flag.
 */
export function chromeArgs(opts: Pick<ChromeLaunchOptions, "profileDir" | "args" | "url">): string[] {
  for (const arg of opts.args ?? []) {
    if (!CALLER_FLAG.test(arg)) throw new Error(`headless-chrome: ${JSON.stringify(arg)} is not a --name or --name=value flag`);
    const name = arg.split("=", 1)[0];
    if (LAUNCHER_OWNED_FLAGS.includes(name ?? "")) throw new Error(`headless-chrome: ${name ?? arg} belongs to the launcher and cannot be passed`);
  }
  const url = opts.url ?? "about:blank";
  if (url.startsWith("-")) throw new Error("headless-chrome: the url must not start with '-'");
  return [
    ...(opts.args ?? []),
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${opts.profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    "--autoplay-policy=no-user-gesture-required",
    MUTE_AUDIO,
    url,
  ];
}

/**
 * Starts Chrome and waits until its first page is ready to be driven. Rejects if Chrome is missing,
 * the OS refuses to start it, the DevTools port never opens, or Chrome opens no page. On a
 * successful spawn, `onSpawn` learns the pid before the launcher waits for DevTools.
 */
export async function launchChrome(opts: ChromeLaunchOptions): Promise<LaunchedChrome> {
  if (!existsSync(CHROME_PATH)) throw new Error(`chrome: not found at ${CHROME_PATH} (set VOX_E2E_CHROME)`);
  const child = spawn(CHROME_PATH, chromeArgs(opts), { detached: true, stdio: "ignore", env: opts.env });
  await once(child, "spawn");
  if (child.pid === undefined) throw new Error("chrome: no pid");
  opts.onSpawn?.(child.pid);
  const portFile = join(opts.profileDir, "DevToolsActivePort");
  const deadline = Date.now() + LAUNCH_TIMEOUT_MS;
  while (!existsSync(portFile)) {
    if (Date.now() > deadline) throw new Error("chrome: DevTools port never opened");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const port = readFileSync(portFile, "utf8").split("\n")[0]?.trim() ?? "";
  const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { type: string; webSocketDebuggerUrl: string }[];
  const target = targets.find((t) => t.type === "page");
  if (target === undefined) throw new Error("chrome: no page target");
  return { child, pid: child.pid, pageWebSocketUrl: target.webSocketDebuggerUrl };
}

/** How long a stopped Chrome may take to exit after SIGTERM before its group gets SIGKILL. */
const CHROME_EXIT_GRACE_MS = 5000;

/**
 * Stops the process group led by `child` (which this module spawned): the group is always
 * signalled, so helpers die even when the leader is already gone, and the wait is bounded. A
 * leader that ended on a signal (a crash, an outside kill) has a `signalCode` and no `exitCode`,
 * and counts as exited.
 */
export async function stopProcessGroup(child: ChildProcess): Promise<void> {
  if (child.pid === undefined) return;
  const pid = child.pid;
  const gone = (): boolean => child.exitCode !== null || child.signalCode !== null;
  if (gone()) {
    signalGroup(pid, "SIGKILL");
    return;
  }
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => {
      resolve();
    });
    if (gone()) resolve();
  });
  signalGroup(pid, "SIGTERM");
  const graceOver = new Promise<void>((resolve) => setTimeout(resolve, CHROME_EXIT_GRACE_MS));
  await Promise.race([exited, graceOver]);
  // Whatever is left of the group (the leader past its grace, or helpers it left) is killed.
  signalGroup(pid, "SIGKILL");
  await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 1000))]);
}

/** Signals the process group `pid` leads; the pid must be one this module spawned detached. */
export function signalGroup(pid: number, signal: NodeJS.Signals): void {
  if (pid <= 1) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // Already gone.
  }
}
