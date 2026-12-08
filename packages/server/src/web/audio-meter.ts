/**
 * Level meter for the call's two audio streams (the microphone and the model's voice), feeding
 * the page's visualiser and its "who is speaking" judgement.
 *
 * The analysers have no path to audio output, so metering never plays captured sound. Local
 * call cues use the same audio context as the analysers. The
 * `AudioContext` is created on first use and resumed from user gestures, since browsers start it
 * suspended until one happens.
 */

import { waveFromSamples } from "./wave-ring.js";
import { scheduleCallCue } from "./call-cues.js";

/** Bars the visualiser draws; the frequency spectrum is folded onto them symmetrically. */
export const BAR_COUNT = 27;

/** One stream's analyser and its reusable sample buffers. */
interface Tap {
  readonly stream: MediaStream;
  readonly source: MediaStreamAudioSourceNode;
  readonly analyser: AnalyserNode;
  readonly samples: Float32Array<ArrayBuffer>;
  readonly spectrum: Uint8Array<ArrayBuffer>;
}

/** Root-mean-square of time-domain samples, scaled so ordinary speech lands around 0.1–0.6. */
function levelOf(tap: Tap | null): number {
  if (tap === null) return 0;
  tap.analyser.getFloatTimeDomainData(tap.samples);
  let sum = 0;
  for (const v of tap.samples) sum += v * v;
  return Math.min(1, Math.sqrt(sum / tap.samples.length) * 4);
}

export class AudioMeter {
  #context: AudioContext | null = null;
  #mic: Tap | null = null;
  #output: Tap | null = null;

  /** Resumes the audio context; call from a user gesture. */
  resume(): void {
    this.#context ??= new AudioContext();
    void this.#context.resume().catch(() => undefined);
  }

  /** Plays a local cue when audio is allowed and the condition it signals still applies. */
  cue(kind: Parameters<typeof scheduleCallCue>[1], stillRelevant: () => boolean): void {
    const context = this.#context ??= new AudioContext();
    void context.resume().then(() => {
      if (stillRelevant()) scheduleCallCue(context, kind);
    }).catch(() => undefined);
  }

  /** Points the meter at the call's current streams; null detaches. */
  attach(microphone: MediaStream | null, output: MediaStream | null): void {
    this.#mic = this.#retap(this.#mic, microphone);
    this.#output = this.#retap(this.#output, output);
  }

  /** Current microphone and output levels, each 0..1. */
  levels(): { readonly mic: number; readonly output: number } {
    return { mic: levelOf(this.#mic), output: levelOf(this.#output) };
  }

  /**
   * Bar heights (0..1) for the microphone, shaped like the design's diamond: the lowest
   * frequencies drive the middle bars and the spectrum mirrors outwards, scaled by the level.
   */
  micBars(): number[] {
    const tap = this.#mic;
    const bars = new Array<number>(BAR_COUNT).fill(0);
    if (tap === null) return bars;
    tap.analyser.getByteFrequencyData(tap.spectrum);
    const middle = (BAR_COUNT - 1) / 2;
    // Speech energy sits in the lower part of the spectrum; fold its first half onto the bars.
    const usable = Math.floor(tap.spectrum.length / 2);
    for (let i = 0; i < BAR_COUNT; i++) {
      const distance = Math.abs(i - middle) / middle;
      const bin = Math.floor(distance * (usable - 1));
      const energy = (tap.spectrum[bin] ?? 0) / 255;
      const envelope = 1 - distance * 0.85;
      bars[i] = Math.min(1, energy * envelope * 1.3);
    }
    return bars;
  }

  /** The model's latest voice samples shaped for the outer ring (see wave-ring.ts). */
  outputWave(): number[] {
    const tap = this.#output;
    if (tap === null) return waveFromSamples([]);
    tap.analyser.getFloatTimeDomainData(tap.samples);
    return waveFromSamples(tap.samples);
  }

  #retap(current: Tap | null, stream: MediaStream | null): Tap | null {
    if (current?.stream === stream) return current;
    current?.source.disconnect();
    if (stream === null || stream.getAudioTracks().length === 0) return null;
    this.#context ??= new AudioContext();
    const analyser = this.#context.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.6;
    const source = this.#context.createMediaStreamSource(stream);
    source.connect(analyser);
    return {
      stream,
      source,
      analyser,
      samples: new Float32Array(analyser.fftSize),
      spectrum: new Uint8Array(analyser.frequencyBinCount),
    };
  }
}
