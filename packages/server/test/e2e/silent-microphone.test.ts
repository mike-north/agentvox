/**
 * The page script that makes a page's microphone silent at its source, run against stand-in
 * browser objects: a request for audio is answered with the stream of a generated source at zero
 * gain, never the real device; any other request still reaches the real device. The call-loop
 * scenario `quoted-phrase-dropped` checks the same in Chrome, counting the second call's voiced
 * microphone packets at the voice stand-in.
 *
 * @see https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia
 * @see https://developer.mozilla.org/en-US/docs/Web/API/AudioContext/createMediaStreamDestination
 */
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { SILENT_MICROPHONE_SCRIPT } from "../../e2e/harness/silent-microphone.js";

/** A fake browser: what the script may call, recording what it did. */
function browser() {
  const did: string[] = [];
  const gains: { gain: { value: number } }[] = [];
  const generated = { id: "generated", tracks: [] as string[], addTrack: (t: string) => generated.tracks.push(t) };
  const node = (name: string) => ({ connect: (to: { name: string }) => did.push(`${name}->${to.name}`), name });
  class AudioContext {
    createGain() {
      const gain = { ...node("gain"), gain: { value: 1 } };
      did.push("gain");
      gains.push(gain);
      return gain;
    }
    createOscillator() {
      return { ...node("source"), start: () => did.push("start") };
    }
    createMediaStreamDestination() {
      return { ...node("destination"), stream: generated };
    }
  }
  const real = (constraints: unknown) => {
    did.push(`real ${JSON.stringify(constraints)}`);
    return Promise.resolve({ id: "real", getVideoTracks: () => ["camera"] });
  };
  const mediaDevices = { getUserMedia: real };
  return { did, gains, generated, context: { navigator: { mediaDevices }, AudioContext }, mediaDevices };
}

describe("the silent microphone script", () => {
  it("answers a request for audio with a generated source at zero gain, not the device", async () => {
    const b = browser();
    runInNewContext(SILENT_MICROPHONE_SCRIPT, b.context);
    const stream = (await b.mediaDevices.getUserMedia({ audio: { echoCancellation: true } })) as { id: string };
    expect(stream.id).toBe("generated");
    expect(b.did).toEqual(["gain", "source->gain", "gain->destination", "start"]);
    expect(b.did.some((d) => d.startsWith("real"))).toBe(false);
  });

  it("sets the gain to zero", async () => {
    const b = browser();
    runInNewContext(SILENT_MICROPHONE_SCRIPT, b.context);
    await b.mediaDevices.getUserMedia({ audio: true });
    expect(b.gains.map((g) => g.gain.value)).toEqual([0]);
  });

  it("still takes video from the real device, without its audio", async () => {
    const b = browser();
    runInNewContext(SILENT_MICROPHONE_SCRIPT, b.context);
    await b.mediaDevices.getUserMedia({ audio: true, video: true });
    expect(b.did).toContain('real {"video":true}');
    expect(b.generated.tracks).toEqual(["camera"]);
  });

  it("passes a request without audio to the real device unchanged", async () => {
    const b = browser();
    runInNewContext(SILENT_MICROPHONE_SCRIPT, b.context);
    const stream = (await b.mediaDevices.getUserMedia({ video: true })) as { id: string };
    expect(stream.id).toBe("real");
  });

  it("does nothing on a page with no media devices", () => {
    expect(() => {
      runInNewContext(SILENT_MICROPHONE_SCRIPT, { navigator: {} });
    }).not.toThrow();
  });
});
