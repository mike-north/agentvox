/**
 * Diagnostic observer of the six lexical outcome terms named in PR #15. It consumes only the
 * voice model's generated output, never user speech or agent text, and cannot send commands.
 * A candidate means a whole term arrived while a request was in flight before its first
 * attributed `say`; it does not mean the model claimed success or was talking about that request.
 * Negation, quotations, other topics and relayed agent words can all be false positives.
 *
 * The router supplies lifecycle facts. Receipt order defines the window, not audio playback or
 * transcript offsets. A token must begin and finish inside the same request's window. Only a
 * bounded token prefix and request identities are retained; no transcript enters an event.
 * @see https://github.com/mike-north/agentvox/pull/15 (Open questions, item 3)
 * @see ../../../../docs/superpowers/specs/2026-11-02-observability-design.md
 */
import type { EventSink } from "./events.js";

/** @internal The accepted vocabulary: a lexical list, not a classifier of completion meaning. */
export type EarlyOutcomeTerm = "done" | "noted" | "locked in" | "added" | "saved" | "fixed";

/** Unicode word constituents prevent matches inside names, identifiers and larger words. */
const WORD_CHARACTER = /[\p{L}\p{N}\p{M}_]/u;
/** `locked` is the longest token needed; one extra character distinguishes every longer word. */
const TOKEN_PREFIX_LIMIT = 7;

/** A single-token candidate from the fixed vocabulary, or null for everything else. */
function singleTerm(word: string): EarlyOutcomeTerm | null {
  switch (word) {
    case "done": case "noted": case "added": case "saved": case "fixed": return word;
    default: return null;
  }
}

/** @internal Observes lexical candidates without affecting speech, request state or consent. */
export class EarlyOutcomeWords {
  /** Requests whose current call has not yet seen an attributed agent `say` or terminal state. */
  readonly #windows = new Set<string>();
  /** Prefix only: long words cannot be matches and must not grow retained text. */
  #word = "";
  /** Windows already open when this token began, so a mid-token delegation cannot acquire it. */
  #wordWindows = new Set<string>();
  /** Windows that saw `locked` followed only by whitespace; punctuation breaks the phrase. */
  #lockedWindows = new Set<string>();
  readonly #emit: EventSink;

  /** @internal Accepts only a diagnostic sink, keeping the observer independent of control paths. */
  constructor(emit: EventSink) {
    this.#emit = emit;
  }

  /** @internal Opens a window at the ledger's first queued transition, before awaiting delivery. */
  begin(request: string): void {
    this.#windows.add(request);
  }

  /** @internal A first attributed say or terminal lifecycle fact ends only this request's window. */
  end(request: string): void {
    this.#windows.delete(request);
    this.#wordWindows.delete(request);
    this.#lockedWindows.delete(request);
  }

  /** @internal Call or conversation reset discards every window and incomplete lexical fragment. */
  reset(): void {
    this.#windows.clear();
    this.#word = "";
    this.#wordWindows.clear();
    this.#lockedWindows.clear();
  }

  /** @internal Adds generated transcript text; a following delimiter confirms a complete token. */
  output(delta: string): void {
    for (const char of delta) {
      if (WORD_CHARACTER.test(char)) {
        if (this.#word === "") this.#wordWindows = new Set(this.#windows);
        if (this.#word.length < TOKEN_PREFIX_LIMIT) this.#word += char.toLowerCase();
      } else {
        this.#finishWord();
        if (!/\s/u.test(char)) this.#lockedWindows.clear();
      }
    }
  }

  /**
   * @internal The existing output quiet flush confirms an unterminated final word. A phrase may
   * span deltas and whitespace but never this quiet boundary. No extra timer is introduced.
   */
  quiet(): void {
    this.#finishWord();
    this.#lockedWindows.clear();
  }

  /** Emits only fixed vocabulary and existing request ids, one event per occurrence per window. */
  #finishWord(): void {
    const word = this.#word;
    if (word === "") return;
    const term = singleTerm(word) ?? (word === "in" ? "locked in" : null);
    if (term !== null) {
      for (const request of this.#wordWindows) {
        if (!this.#windows.has(request) || (term === "locked in" && !this.#lockedWindows.has(request))) continue;
        this.#emit({
          level: "warn",
          src: "router",
          kind: "voice.early-outcome-word",
          msg: "lexical outcome candidate in generated voice output before this in-flight request's first say",
          ids: { request },
          data: { term },
        });
      }
    }
    this.#lockedWindows = word === "locked" ? this.#wordWindows : new Set();
    this.#word = "";
    this.#wordWindows = new Set();
  }
}
