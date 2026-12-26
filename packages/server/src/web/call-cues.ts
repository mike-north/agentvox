/** Local audible cues use the browser's output even when the call is silent or paused. */

/** Two rising pitches identify a waiting note. Two falling pitches identify lost input. */
const CUE_PITCHES = { "waiting-note": [660, 880], "microphone-lost": [392, 294] } as const;

/** A cue is short and quiet enough to coexist with call audio. */
export function scheduleCallCue(context: AudioContext, cue: keyof typeof CUE_PITCHES): void {
  const start = context.currentTime + 0.01;
  for (const [index, pitch] of CUE_PITCHES[cue].entries()) {
    const at = start + index * 0.12;
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = "sine";
    oscillator.frequency.value = pitch;
    gain.gain.setValueAtTime(0, at);
    gain.gain.linearRampToValueAtTime(0.07, at + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.001, at + 0.18);
    oscillator.connect(gain).connect(context.destination);
    oscillator.start(at);
    oscillator.stop(at + 0.2);
  }
}
