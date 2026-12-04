/**
 * A page script that makes the page's microphone silent at its source. Every `getUserMedia` call
 * that asks for audio gets a live track generated in the page, instead of Chrome's fake capture
 * device. That track carries silence and nothing else, except a clip the harness plays into it
 * ({@link PLAY_INTO_MICROPHONE}). Video, if asked for, still comes from the real device.
 *
 * Chrome's fake capture plays the run's recording from its start each time a page opens the
 * microphone, so a scenario's second call would otherwise hear the user's request again. Muting on
 * the page cannot stop that, since the page enables Mute only once a call is live. Installed before
 * the page loads (`HeadlessChrome.silenceMicrophoneOnNextPage`), the script is in place before the
 * page's first request for the microphone, so no recorded sound can reach the call. A scenario that
 * needs the user to say something else on that call plays it in, at the moment it chooses.
 *
 * It is plain JavaScript in a string, not a serialised function, so that no transpiler helper can
 * end up in the page. It reads only `globalThis.navigator.mediaDevices`, `globalThis.AudioContext`
 * and `globalThis.atob`.
 *
 * @see https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia
 * @see https://developer.mozilla.org/en-US/docs/Web/API/AudioContext/createMediaStreamDestination
 * @see https://developer.mozilla.org/en-US/docs/Web/API/BaseAudioContext/decodeAudioData
 * @see https://chromedevtools.github.io/devtools-protocol/tot/Page/#method-addScriptToEvaluateOnNewDocument
 */

/**
 * The page function that plays a clip into the newest silent microphone. It takes the clip's bytes
 * as base64 (any format the page can decode) and resolves to its duration and wall-clock start,
 * or null when the page has opened no microphone yet.
 */
export const PLAY_INTO_MICROPHONE = "__voxE2ePlayIntoMicrophone";

export const OUTBOUND_MICROPHONE_STATS = "__voxE2eOutboundMicrophoneStats";

export const SILENT_MICROPHONE_SCRIPT = `(() => {
  const devices = globalThis.navigator && globalThis.navigator.mediaDevices;
  if (!devices || typeof devices.getUserMedia !== "function") return;
  const real = devices.getUserMedia.bind(devices);
  const microphones = [];
  const peers = [];
  if (globalThis.RTCPeerConnection) {
    globalThis.RTCPeerConnection = class extends globalThis.RTCPeerConnection {
      constructor(...args) {
        super(...args);
        peers.push(this);
      }
    };
  }
  globalThis[${JSON.stringify(OUTBOUND_MICROPHONE_STATS)}] = async () => {
    const microphone = microphones[microphones.length - 1];
    const track = microphone?.destination.stream.getAudioTracks()[0];
    const peer = peers.findLast((peer) => peer.connectionState === "connected" &&
      peer.getSenders().some((sender) => sender.track === track));
    if (!peer || !track) return null;
    const stats = await peer.getStats(track);
    const outbound = Array.from(stats.values()).find((entry) => entry.type === "outbound-rtp" && entry.kind === "audio");
    const source = outbound && stats.get(outbound.mediaSourceId);
    return { trackId: track.id, packets: outbound?.packetsSent, energy: source?.totalAudioEnergy };
  };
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
    microphones.push({ context, destination });
    const stream = destination.stream;
    if (constraints.video) {
      const video = await real({ video: constraints.video });
      for (const track of video.getVideoTracks()) stream.addTrack(track);
    }
    return stream;
  };
  globalThis[${JSON.stringify(PLAY_INTO_MICROPHONE)}] = async (base64) => {
    const microphone = microphones[microphones.length - 1];
    if (!microphone) return null;
    const text = globalThis.atob(base64);
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
    if (typeof microphone.context.resume === "function") await microphone.context.resume();
    const clip = await microphone.context.decodeAudioData(bytes.buffer);
    const player = microphone.context.createBufferSource();
    player.buffer = clip;
    player.connect(microphone.destination);
    const startedAt = Date.now();
    player.start();
    return { seconds: clip.duration, startedAt };
  };
})();`;
