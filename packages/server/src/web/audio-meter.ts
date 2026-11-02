/**
 * Level meter for the call's two audio streams (the microphone and the model's voice), feeding
 * the page's visualiser and its "who is speaking" judgement.
 *
 * It only listens: the analysers are not connected to the audio output, so metering never changes
 * what is played (the model's voice is played by the page's `<audio>` element). The
 * `AudioContext` is created on first use and resumed from user gestures, since browsers start it
 * suspended until one happens.
 */

import { spikesFromSpectrum } from "./spiky-rings.js";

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
    void this.#context?.resume().catch(() => undefined);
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

  /** The model's voice spectrum folded onto the rings' vertices (see spiky-rings.ts), 0..1 each. */
  outputSpikes(): number[] {
    const tap = this.#output;
    if (tap === null) return spikesFromSpectrum([]);
    tap.analyser.getByteFrequencyData(tap.spectrum);
    return spikesFromSpectrum(tap.spectrum);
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
