/**
 * Headless Chrome for the call test loop: the companion page runs in it with a fake microphone
 * that plays a scenario's request audio.
 *
 * Chrome is started as its own process group with a scratch profile, driven over the DevTools
 * protocol with the `ws` client the bridge already uses, and stopped by the pid this module
 * spawned, never by name or port. Nothing here touches the user's own Chrome or profile.
 *
 * @see https://chromedevtools.github.io/devtools-protocol/
 * @see https://webrtc.org/getting-started/testing (fake media flags)
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import WebSocket from "ws";

/** Where Chrome lives on macOS, overridable for other machines with `VOX_E2E_CHROME`. */
export const CHROME_PATH = process.env["VOX_E2E_CHROME"] ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

/** How long Chrome may take to open its DevTools port. */
const LAUNCH_TIMEOUT_MS = 20_000;

/** One DevTools protocol connection to a page target. */
class PageSession {
  readonly #ws: WebSocket;
  #nextId = 0;
  readonly #pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  /** Console lines the page logged, for the report. */
  readonly console: string[] = [];

  private constructor(ws: WebSocket) {
    this.#ws = ws;
    ws.on("message", (raw: Buffer) => {
      const message = JSON.parse(raw.toString("utf8")) as {
        id?: number;
        result?: unknown;
        error?: { message: string };
        method?: string;
        params?: { type?: string; args?: { value?: unknown; description?: string }[] };
      };
      if (message.id !== undefined) {
        const pending = this.#pending.get(message.id);
        this.#pending.delete(message.id);
        if (message.error !== undefined) pending?.reject(new Error(message.error.message));
        else pending?.resolve(message.result);
        return;
      }
      if (message.method === "Runtime.consoleAPICalled") {
        const args = (message.params?.args ?? []).map((a) => (a.value !== undefined ? JSON.stringify(a.value) : (a.description ?? ""))).join(" ");
        this.console.push(`${message.params?.type ?? "log"}: ${args}`);
      }
    });
  }

  static async open(url: string): Promise<PageSession> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        resolve();
      });
      ws.once("error", reject);
    });
    return new PageSession(ws);
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    this.#nextId += 1;
    const id = this.#nextId;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /** Evaluates `expression` in the page as if from a user gesture, returning its value. */
  async evaluate(expression: string): Promise<unknown> {
    const result = (await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true })) as {
      result?: { value?: unknown };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (result.exceptionDetails !== undefined) {
      throw new Error(`page: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "exception"}`);
    }
    return result.result?.value;
  }

  close(): void {
    this.#ws.close();
  }
}

/**
 * The command line the loop starts Chrome with: headless, a scratch profile in `profileDir`, a
 * fake microphone playing `wav`, and no sound out of the machine's speakers. The page still
 * decodes and analyses the voice it receives; `--mute-audio` silences only Chrome's output, so a
 * Tier B run does not play the real voice model aloud on the person's machine.
 *
 * @see https://webrtc.org/getting-started/testing (fake media flags)
 * @see https://peter.sh/experiments/chromium-command-line-switches/#mute-audio
 */
export function chromeArgs(opts: { profileDir: string; wav: string }): string[] {
  return [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${opts.profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    `--use-file-for-fake-audio-capture=${opts.wav}`,
    "--autoplay-policy=no-user-gesture-required",
    "--mute-audio",
    // On macOS the out-of-process audio service is sandboxed and cannot read the capture file:
    // the fake microphone then delivers silence with no error. In-process, it plays the file.
    "--disable-features=AudioServiceOutOfProcess",
    "about:blank",
  ];
}

/** A running headless Chrome and the one page the loop drives in it. */
export class HeadlessChrome {
  readonly pid: number;
  readonly #child: ChildProcess;
  readonly page: PageSession;

  private constructor(child: ChildProcess, page: PageSession) {
    if (child.pid === undefined) throw new Error("chrome: no pid");
    this.pid = child.pid;
    this.#child = child;
    this.page = page;
  }

  /**
   * Starts Chrome with a scratch profile in `profileDir` and a fake microphone playing `wav`,
   * and opens `url` in its first tab. `onSpawn` learns the pid at once, so a failure after the
   * spawn still lets the caller stop it.
   */
  static async launch(opts: { profileDir: string; wav: string; url: string; onSpawn: (pid: number) => void }): Promise<HeadlessChrome> {
    if (!existsSync(CHROME_PATH)) throw new Error(`chrome: not found at ${CHROME_PATH} (set VOX_E2E_CHROME)`);
    const child = spawn(
      CHROME_PATH,
      chromeArgs(opts),
      { detached: true, stdio: "ignore" },
    );
    if (child.pid !== undefined) opts.onSpawn(child.pid);
    const portFile = join(opts.profileDir, "DevToolsActivePort");
    const deadline = Date.now() + LAUNCH_TIMEOUT_MS;
    while (!existsSync(portFile)) {
      if (Date.now() > deadline) throw new Error("chrome: DevTools port never opened");
      await new Promise((r) => setTimeout(r, 100));
    }
    const port = readFileSync(portFile, "utf8").split("\n")[0]?.trim() ?? "";
    const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { type: string; webSocketDebuggerUrl: string }[];
    const target = targets.find((t) => t.type === "page");
    if (target === undefined) throw new Error("chrome: no page target");
    const page = await PageSession.open(target.webSocketDebuggerUrl);
    await page.send("Runtime.enable");
    await page.send("Page.enable");
    await page.send("Page.navigate", { url: opts.url });
    return new HeadlessChrome(child, page);
  }

  /**
   * Opens `url` in the tab, replacing whatever page it held. A failure names Chrome's reason and
   * never the URL, which may carry a secret (a phone link's key fragment).
   */
  async navigate(url: string): Promise<void> {
    const result = (await this.page.send("Page.navigate", { url })) as { errorText?: string };
    if (result.errorText !== undefined && result.errorText !== "") throw new Error(`chrome: navigation failed: ${result.errorText}`);
  }

  /** Waits until `expression` is truthy in the page, failing with `what` after `timeoutMs`. */
  async waitUntil(what: string, expression: string, timeoutMs = 30_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        if (await this.page.evaluate(expression)) return;
      } catch {
        // The page may be mid-navigation; try again.
      }
      if (Date.now() > deadline) throw new Error(`page: timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  /** Stops this Chrome (its whole process group) and waits for it to exit. */
  async stop(): Promise<void> {
    this.page.close();
    await stopProcessGroup(this.#child);
  }
}

/** How long a stopped Chrome may take to exit after SIGTERM before its group gets SIGKILL. */
const CHROME_EXIT_GRACE_MS = 5000;

/**
 * Stops the process group led by `child` (which this harness spawned): the group is always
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

/** Signals the process group `pid` leads; the pid must be one this harness spawned detached. */
export function signalGroup(pid: number, signal: NodeJS.Signals): void {
  if (pid <= 1) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // Already gone.
  }
}
