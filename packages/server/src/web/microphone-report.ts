/**
 * Tells the bridge when the call's microphone is lost and when one is back, so the bridge can have
 * the voice model say it aloud once per loss: the user may not be looking at the screen.
 *
 * It turns the microphone follower's problems (`default-microphone.ts`) into
 * `call.reportMicrophone` statements, sent only when the call moves into `lost` or out of it. A
 * `kept-previous` call still hears the user, so it is never reported as lost. Mute is not
 * consulted: a muted user still needs to learn that the microphone is gone. One report exists per
 * call; the page makes it when the call goes live and drops it when the call ends.
 *
 * It decides what to tell the bridge, not what is said: the bridge's router sends the one note per
 * loss, and the wording lives in `core/microphone-notes.ts`. DOM-free, with its sender and timer
 * injected, so its rules are unit tested.
 */
import type { MicrophoneSwitchProblem } from "./microphone-problem.js";

/** How a report ended, as far as this module cares: applied, or refused and why. */
export type ReportOutcome = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/**
 * How long to wait before stating a report again after its transport could not carry it (the
 * phone's mailbox write was refused). The WebSocket holds and resends commands on its own.
 */
export const REPORT_RETRY_MS = 2_000;

/** At most this many retries of one report, so a mailbox that keeps refusing is not hammered. */
export const MAX_REPORT_RETRIES = 3;

export interface MicrophoneReportOptions {
  /** Sends `call.reportMicrophone { lost }` to the bridge; resolves with its outcome. */
  readonly send: (lost: boolean) => Promise<ReportOutcome>;
  /** Runs `fn` after `ms`; returns a cancel. Defaults to `setTimeout`. */
  readonly setTimer?: (fn: () => void, ms: number) => () => void;
}

function defaultTimer(fn: () => void, ms: number): () => void {
  const timer = setTimeout(fn, ms);
  return () => {
    clearTimeout(timer);
  };
}

/** One call's microphone reports; see the module comment. */
export class MicrophoneLossReport {
  readonly #send: MicrophoneReportOptions["send"];
  readonly #setTimer: NonNullable<MicrophoneReportOptions["setTimer"]>;
  /** What the bridge has been (or is being) told; a call starts with its microphone heard. */
  #lost = false;
  #cancelRetry: (() => void) | null = null;
  #stopped = false;

  constructor(opts: MicrophoneReportOptions) {
    this.#send = opts.send;
    this.#setTimer = opts.setTimer ?? defaultTimer;
  }

  /** The call's microphone problem changed (null: it is fine). */
  observe(problem: MicrophoneSwitchProblem | null): void {
    const lost = problem === "lost";
    if (this.#stopped || lost === this.#lost) return;
    this.#lost = lost;
    this.#cancelRetry?.();
    this.#cancelRetry = null;
    this.#report(lost, 0);
  }

  /** The call is over: nothing more is sent, and a pending retry is dropped. */
  stop(): void {
    this.#stopped = true;
    this.#cancelRetry?.();
    this.#cancelRetry = null;
  }

  #report(lost: boolean, retries: number): void {
    void this.#send(lost).then((outcome) => {
      // Only a transport that could not carry it is worth another try; a refusal is the bridge's answer.
      if (outcome.ok || outcome.reason !== "failed") return;
      if (this.#stopped || this.#lost !== lost || retries >= MAX_REPORT_RETRIES) return;
      this.#cancelRetry = this.#setTimer(() => {
        this.#cancelRetry = null;
        if (!this.#stopped && this.#lost === lost) this.#report(lost, retries + 1);
      }, REPORT_RETRY_MS);
    });
  }
}
