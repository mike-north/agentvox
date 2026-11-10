/**
 * The Tier A stand-in speaking what the bridge appends as commentary, at a speaking pace, and
 * cut off the way the real model is.
 *
 * GPT-Live speaks a commentary over seconds. A permission question that reaches it mid-speech
 * takes the floor: the real model stops half-way through the reply, asks the question, and never
 * comes back to the rest. Another commentary does not: the real model finishes the reply and
 * speaks the newer one after it. This plays both for scenarios about what reaches the model while
 * it speaks, so a bridge that asks mid-reply sees the cut the real model makes, and a bridge that
 * waits does not.
 *
 * Responsible for turning commentary into output transcript fragments over time and recording
 * what was spoken, cut and asked. Not responsible for the scenario's checks, or for thinking and
 * instructions appends (silent context: they never take the floor).
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations ("Transcript deltas")
 */
import type { RecordedCommand, VoiceStandIn } from "./voice-stand-in.js";

/**
 * Words per output transcript fragment, and the time each fragment takes to speak: about 200 words a
 * minute, in fragments closer together than the bridge's sentence flush, as the real model's arrive.
 */
const WORDS_PER_FRAGMENT = 2;
const FRAGMENT_MS = 600;

/** What the stand-in spoke for one commentary. */
export interface SpokenCommentary {
  /** The commentary as the bridge sent it. */
  readonly command: RecordedCommand;
  /** The words it spoke for it: the result a framed commentary carries, or the question for a permission. */
  readonly spoken: string;
  /** Whether a newer commentary arrived before it finished, so it stopped part-way. */
  readonly cut: boolean;
}

/** The text a commentary asks the model to say: the result a framed one carries, else all of it. */
export function speakableResult(content: string): string {
  const marker = "Claude's result: ";
  const at = content.lastIndexOf(marker);
  return at === -1 ? content : content.slice(at + marker.length);
}

/** Whether `content` is the bridge announcing a permission request. */
export function isPermissionAnnouncement(content: string): boolean {
  return content.startsWith("Claude wants to ");
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** How the stand-in speaks: a pause part-way through the first reply, as the real model sometimes makes. */
export interface ReplySpeakerOptions {
  readonly pauseInFirstReply?: { readonly afterWords: number; readonly ms: number };
}

/**
 * Speaks every commentary the bridge sends, oldest first, until `signal` aborts or `stop()` is
 * called. A permission announcement is spoken as a one-sentence question.
 */
export class ReplySpeaker {
  readonly #standIn: VoiceStandIn;
  readonly #options: ReplySpeakerOptions;
  #paused = false;
  readonly #log: SpokenCommentary[] = [];
  #handled = 0;
  #stopped = false;
  #speaking: RecordedCommand | null = null;
  readonly #done: Promise<void>;

  constructor(standIn: VoiceStandIn, signal: AbortSignal, options: ReplySpeakerOptions = {}) {
    this.#standIn = standIn;
    this.#options = options;
    this.#done = this.#run(signal);
  }

  /** What has been spoken so far, in order. */
  get spoken(): readonly SpokenCommentary[] {
    return this.#log;
  }

  /** The commentary being spoken right now, or null between them. */
  get speaking(): RecordedCommand | null {
    return this.#speaking;
  }

  /** Stops after the fragment in progress and waits for the loop to end. */
  async stop(): Promise<void> {
    this.#stopped = true;
    await this.#done;
  }

  #commentaries(): RecordedCommand[] {
    return this.#standIn.record.commands.filter((c) => c.type === "session.commentary.append");
  }

  async #run(signal: AbortSignal): Promise<void> {
    while (!this.#halted(signal)) {
      const next = this.#commentaries()[this.#handled];
      if (next === undefined) {
        await pause(100);
        continue;
      }
      this.#handled += 1;
      const content = next.content ?? "";
      if (isPermissionAnnouncement(content)) {
        const question = "May I go ahead with that?";
        this.#say(question);
        await pause(FRAGMENT_MS * 2);
        this.#log.push({ command: next, spoken: question, cut: false });
        continue;
      }
      const words = speakableResult(content).split(/\s+/u).filter((w) => w !== "");
      const said: string[] = [];
      let cut = false;
      this.#speaking = next;
      // The first reply long enough to pause in, once.
      const pauseAt = this.#paused ? undefined : this.#options.pauseInFirstReply;
      if (pauseAt !== undefined && words.length > pauseAt.afterWords) this.#paused = true;
      for (let i = 0; i < words.length; i += WORDS_PER_FRAGMENT) {
        if (this.#halted(signal)) break;
        // A permission question takes the floor mid-reply; any other commentary waits its turn.
        if (this.#commentaries().slice(this.#handled).some((c) => isPermissionAnnouncement(c.content ?? ""))) {
          cut = true;
          break;
        }
        const fragment = words.slice(i, i + WORDS_PER_FRAGMENT).join(" ");
        this.#say(fragment);
        said.push(fragment);
        await pause(FRAGMENT_MS);
        if (pauseAt !== undefined && this.#paused && i < pauseAt.afterWords && i + WORDS_PER_FRAGMENT >= pauseAt.afterWords) await pause(pauseAt.ms);
      }
      this.#speaking = null;
      this.#log.push({ command: next, spoken: said.join(" "), cut });
    }
  }

  /** Whether to stop speaking: asked to, or the scenario's time is up. Re-read after every await. */
  #halted(signal: AbortSignal): boolean {
    return this.#stopped || signal.aborted;
  }

  /** One output fragment, timed as speech that takes {@link FRAGMENT_MS}, with the space that ends a sentence. */
  #say(text: string): void {
    const at = this.#standIn.nowMs();
    this.#standIn.voiceFragment(`${text} `, at, at + FRAGMENT_MS);
  }
}
