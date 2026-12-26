/**
 * Headless Chrome for the call test loop: the companion page runs in it with a fake microphone
 * that plays a scenario's request audio.
 *
 * Chrome is started through the shared launcher (`headless-chrome.ts`: muted, scratch profile,
 * own process group, stopped by pid) and driven here over the DevTools protocol with the `ws`
 * client the bridge already uses.
 *
 * @see https://chromedevtools.github.io/devtools-protocol/
 * @see https://webrtc.org/getting-started/testing (fake media flags)
 */
import type { ChildProcess } from "node:child_process";
import WebSocket from "ws";
import { childEnv } from "./child-env.js";
import { launchChrome, stopProcessGroup } from "./headless-chrome.js";
import { OUTBOUND_MICROPHONE_STATS, PLAY_INTO_MICROPHONE, SILENT_MICROPHONE_SCRIPT } from "./silent-microphone.js";

/** How long one DevTools call may go unanswered before it fails; no call the loop makes takes close to this. */
export const DEVTOOLS_CALL_TIMEOUT_MS = 30_000;

/**
 * One DevTools protocol connection to a page target. Every call settles: with Chrome's answer,
 * with a timeout naming the call, or, when the socket closes or errors, with that failure for
 * every call still waiting. A stalled or vanished Chrome therefore fails the awaiting step
 * instead of leaving it, and the run's lock, held forever.
 */
export class PageSession {
  readonly #ws: WebSocket;
  readonly #callTimeoutMs: number;
  #nextId = 0;
  readonly #pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  /** Console lines the page logged, for the report. */
  readonly console: string[] = [];

  private constructor(ws: WebSocket, callTimeoutMs: number) {
    this.#ws = ws;
    this.#callTimeoutMs = callTimeoutMs;
    ws.on("close", () => {
      this.#rejectAll(new Error("devtools: the socket closed"));
    });
    ws.on("error", (err: Error) => {
      this.#rejectAll(new Error(`devtools: socket error: ${err.message}`));
    });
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

  static async open(url: string, callTimeoutMs = DEVTOOLS_CALL_TIMEOUT_MS): Promise<PageSession> {
    const ws = new WebSocket(url, { handshakeTimeout: callTimeoutMs });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        resolve();
      });
      ws.once("error", reject);
    });
    return PageSession.over(ws, callTimeoutMs);
  }

  /** A session over `ws`, a DevTools socket that is already open. */
  static over(ws: WebSocket, callTimeoutMs = DEVTOOLS_CALL_TIMEOUT_MS): PageSession {
    return new PageSession(ws, callTimeoutMs);
  }

  #rejectAll(reason: Error): void {
    for (const [id, call] of [...this.#pending]) {
      this.#pending.delete(id);
      call.reject(reason);
    }
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    this.#nextId += 1;
    const id = this.#nextId;
    return new Promise((resolve, reject) => {
      if (this.#ws.readyState !== WebSocket.OPEN) {
        reject(new Error(`devtools: ${method}: the socket is not open`));
        return;
      }
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`devtools: ${method} got no answer in ${String(this.#callTimeoutMs)} ms`));
      }, this.#callTimeoutMs);
      this.#pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.#ws.send(JSON.stringify({ id, method, params }), (err?: Error | null) => {
        if (err === undefined || err === null) return;
        this.#pending.delete(id);
        clearTimeout(timer);
        reject(new Error(`devtools: ${method}: ${err.message}`));
      });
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

  /** Presses a visible control with trusted browser input, as pickup requires. */
  async click(id: string): Promise<void> {
    const point = await this.evaluate(`(() => {
      const rect = document.getElementById(${JSON.stringify(id)})?.getBoundingClientRect();
      return rect && { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    })()`);
    if (typeof point !== "object" || point === null || !("x" in point) || typeof point.x !== "number" ||
        !("y" in point) || typeof point.y !== "number") throw new Error(`page: missing control ${id}`);
    await this.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 });
    await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 });
  }

  close(): void {
    this.#ws.close();
  }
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
    const launched = await launchChrome({
      env: childEnv(),
      profileDir: opts.profileDir,
      args: [
        `--use-file-for-fake-audio-capture=${opts.wav}`,
        // On macOS the out-of-process audio service is sandboxed and cannot read the capture file:
        // the fake microphone then delivers silence with no error. In-process, it plays the file.
        "--disable-features=AudioServiceOutOfProcess",
      ],
      onSpawn: opts.onSpawn,
    });
    const page = await PageSession.open(launched.pageWebSocketUrl);
    await page.send("Runtime.enable");
    await page.send("Page.enable");
    await page.send("Page.navigate", { url: opts.url });
    return new HeadlessChrome(launched.child, page);
  }

  /**
   * Opens `url` in the tab, replacing whatever page it held. A failure names Chrome's reason and
   * never the URL, which may carry a secret (a phone link's key fragment).
   */
  async navigate(url: string): Promise<void> {
    const result = (await this.page.send("Page.navigate", { url })) as { errorText?: string };
    if (result.errorText !== undefined && result.errorText !== "") throw new Error(`chrome: navigation failed: ${result.errorText}`);
  }

  /**
   * From the next page this tab loads on, the page's microphone is silence ({@link
   * SILENT_MICROPHONE_SCRIPT}) rather than the run's recording; the page it holds now is unchanged.
   */
  async silenceMicrophoneOnNextPage(): Promise<void> {
    await this.page.send("Page.addScriptToEvaluateOnNewDocument", { source: SILENT_MICROPHONE_SCRIPT });
  }

  /**
   * Plays `clip` (a WAV file's bytes) into the silent microphone of the page the tab holds, which
   * must have been loaded after {@link silenceMicrophoneOnNextPage} and have opened its microphone.
   * Resolves once the clip has started, to its length in seconds.
   */
  async playIntoMicrophone(clip: Buffer): Promise<number> {
    return (await this.startMicrophoneClip(clip)).seconds;
  }

  /** Starts a clip and returns the browser's timestamp at the audio source, before CDP returns. */
  async startMicrophoneClip(clip: Buffer): Promise<{ seconds: number; startedAt: number }> {
    const result = await this.page.evaluate(`globalThis[${JSON.stringify(PLAY_INTO_MICROPHONE)}](${JSON.stringify(clip.toString("base64"))})`) as { seconds?: unknown; startedAt?: unknown } | null;
    if (typeof result?.seconds !== "number" || result.seconds <= 0 || typeof result.startedAt !== "number") {
      throw new Error("page: no silent microphone to play into");
    }
    return { seconds: result.seconds, startedAt: result.startedAt };
  }

  /** Samples the silent microphone's source energy and the packets sent from its WebRTC sender. */
  async outboundMicrophoneStats(): Promise<{ trackId: string; packets: number; energy: number } | null> {
    const stats = await this.page.evaluate(`globalThis[${JSON.stringify(OUTBOUND_MICROPHONE_STATS)}]()`) as {
      trackId?: unknown; packets?: unknown; energy?: unknown;
    } | null;
    if (typeof stats?.trackId !== "string" || typeof stats.packets !== "number" || typeof stats.energy !== "number") return null;
    return { trackId: stats.trackId, packets: stats.packets, energy: stats.energy };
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
