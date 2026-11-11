/**
 * A page script that makes the page's microphone silent at its source: every `getUserMedia` call
 * that asks for audio is answered with a live track of silence, generated in the page, instead of
 * Chrome's fake capture device. Video, if asked for, still comes from the real device.
 *
 * Chrome's fake capture plays the run's recording from its start each time a page opens the
 * microphone, so a scenario's second call would otherwise hear the user's request again. Muting on
 * the page cannot stop that, since the page enables Mute only once a call is live. Installed before
 * the page loads (`HeadlessChrome.silenceMicrophoneOnNextPage`), the script is in place before the
 * page's first request for the microphone, so no recorded sound can reach the call.
 *
 * It is plain JavaScript in a string, not a serialised function, so that no transpiler helper can
 * end up in the page. It reads only `globalThis.navigator.mediaDevices` and `globalThis.AudioContext`.
 *
 * @see https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia
 * @see https://developer.mozilla.org/en-US/docs/Web/API/AudioContext/createMediaStreamDestination
 * @see https://chromedevtools.github.io/devtools-protocol/tot/Page/#method-addScriptToEvaluateOnNewDocument
 */
export const SILENT_MICROPHONE_SCRIPT = `(() => {
  const devices = globalThis.navigator && globalThis.navigator.mediaDevices;
  if (!devices || typeof devices.getUserMedia !== "function") return;
  const real = devices.getUserMedia.bind(devices);
  devices.getUserMedia = async (constraints) => {
    if (!constraints || !constraints.audio) return real(constraints);
    const context = new globalThis.AudioContext();
    const silence = context.createGain();
    silence.gain.value = 0;
    const source = context.createOscillator();
    const destination = context.createMediaStreamDestination();
    source.connect(silence);
    silence.connect(destination);
    source.start();
    const stream = destination.stream;
    if (constraints.video) {
      const video = await real({ video: constraints.video });
      for (const track of video.getVideoTracks()) stream.addTrack(track);
    }
    return stream;
  };
})();`;
