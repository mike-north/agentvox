/**
 * Keeps a call's microphone on the system's default audio input.
 *
 * A capture made without a device id stays on the device that was the default when it opened, so
 * a headset connected mid-call would otherwise go unused. This module watches for device changes
 * and for the captured track ending, opens the new default when it differs from the device in
 * use, and hands the new capture to its host to swap into the call. It decides when and what to
 * capture; the host (the voice client) owns the call's media, the sender and the mute state.
 *
 * It never offers a choice of device and never drops the call: when a switch fails, the old
 * device stays in use if it still exists, and the host is told so the page can say it plainly.
 * A failed open is tried once more after {@link RETRY_OPEN_MS} while that device is still the
 * default, since a Bluetooth headset's microphone is often not ready at its first device event.
 * At most one capture is open at a time; events that land while one is pending are folded into
 * one more check after it, so the call ends on whatever is the default by then.
 * Device identity is only compared here, never logged or sent anywhere.
 *
 * @see https://w3c.github.io/mediacapture-main/#dom-mediadevices-enumeratedevices (the system
 *   default input is listed first; Chrome also lists a virtual "default" entry whose groupId and
 *   label follow the real default device)
 * @see https://w3c.github.io/mediacapture-main/#event-mediadevices-devicechange
 * @see https://w3c.github.io/mediacapture-main/#event-mediastreamtrack-ended (fired when the
 *   device goes away, not when the page stops the track)
 */

import type { MicrophoneSwitchProblem } from "./microphone-problem.js";

export type { MicrophoneSwitchProblem } from "./microphone-problem.js";

/** The browser's device surface; older browsers may lack enumeration or device-change events. */
export type InputDevices = Pick<MediaDevices, "getUserMedia"> &
  Partial<Pick<MediaDevices, "enumerateDevices" | "addEventListener" | "removeEventListener">>;

/** The part of a captured track whose lifetime is followed. */
type FollowedTrack = Pick<MediaStreamTrack, "readyState" | "addEventListener" | "removeEventListener">;

/** What the follower needs from the owner of the call's media. */
export interface MicrophoneHost {
  /**
   * Puts `stream`'s audio track into the call in place of the current one, carrying the mute
   * state over and releasing the old capture. Calling this transfers ownership of `stream` to
   * the host while the promise is pending. A rejection returns ownership to the follower, which
   * releases `stream` itself while the call keeps what it had.
   */
  readonly swap: (stream: MediaStream) => Promise<void>;
  /** A problem the page should state, or null once the call's microphone is fine again. */
  readonly onProblem: (problem: MicrophoneSwitchProblem | null) => void;
}

/**
 * The input the browser treats as the system default: Chrome's virtual "default" entry when
 * present, otherwise the first input, which the spec reserves for the default.
 */
function defaultInput(devices: readonly MediaDeviceInfo[]): MediaDeviceInfo | undefined {
  const inputs = devices.filter((device) => device.kind === "audioinput");
  return inputs.find((device) => device.deviceId === "default") ?? inputs[0];
}

/**
 * What makes one default differ from another. Chrome keeps the virtual entry's id at "default"
 * and changes its groupId and label; Safari puts a different device, with its own id, first.
 */
function identityOf(device: MediaDeviceInfo): string {
  return JSON.stringify([device.deviceId, device.groupId, device.label]);
}

/**
 * How long to wait before trying a failed open again. A just-connected Bluetooth microphone can
 * refuse the first open (`NotReadableError`) while the headset switches profile; about a second is
 * enough for it, and short enough that the user is barely left on the old device.
 */
export const RETRY_OPEN_MS = 1_000;

function release(stream: MediaStream): void {
  stream.getTracks().forEach((track) => {
    track.stop();
  });
}

/** Follows the default input for one call; {@link stop} ends it, and it is not reused. */
export class DefaultMicrophoneFollower {
  readonly #devices: InputDevices;
  readonly #constraints: MediaTrackConstraints;
  readonly #host: MicrophoneHost;
  #track: FollowedTrack | null = null;
  /**
   * The default input as of the last capture or attempt; undefined until first read. A failed
   * attempt also moves it, so a default that cannot be opened is retried on the next change
   * rather than on every repeated device event.
   */
  #baseline: string | null | undefined = undefined;
  #stopped = false;
  /** A check is running; further changes coalesce into one more check after it. */
  #busy = false;
  #again = false;
  /** The default whose failed open has had (or is waiting for) its one retry. */
  #retried: string | null = null;
  /** The default whose retry is due now; the next check opens it even though it has not moved. */
  #retryDue: string | null = null;
  #retryTimer: ReturnType<typeof setTimeout> | null = null;
  readonly #changed = (): void => {
    this.#schedule();
  };

  /** @param constraints the audio processing the call's first capture asked for. */
  constructor(devices: InputDevices, constraints: MediaTrackConstraints, host: MicrophoneHost) {
    this.#devices = devices;
    this.#constraints = constraints;
    this.#host = host;
  }

  /** Starts following, from the call's first captured track. */
  follow(track: FollowedTrack): void {
    if (this.#stopped || this.#track !== null) return;
    // Without enumeration there is no way to tell what the default is; leave the capture alone.
    if (this.#devices.enumerateDevices === undefined) return;
    this.#retrack(track);
    this.#devices.addEventListener?.("devicechange", this.#changed);
    this.#schedule();
  }

  /** Stops following; a check in flight releases anything it opens and reports nothing. */
  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    if (this.#retryTimer !== null) clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
    this.#devices.removeEventListener?.("devicechange", this.#changed);
    this.#track?.removeEventListener("ended", this.#changed);
    this.#track = null;
  }

  #retrack(track: FollowedTrack): void {
    this.#track?.removeEventListener("ended", this.#changed);
    this.#track = track;
    track.addEventListener("ended", this.#changed);
  }

  #schedule(): void {
    if (this.#stopped) return;
    if (this.#busy) {
      this.#again = true;
      return;
    }
    this.#busy = true;
    void this.#drain();
  }

  async #drain(): Promise<void> {
    try {
      do {
        this.#again = false;
        await this.#check();
      } while (this.#changedMeanwhile() && !this.#isStopped());
    } finally {
      this.#busy = false;
    }
  }

  /** Moves the call to the default input if it changed or the device in use went away. */
  async #check(): Promise<void> {
    const track = this.#track;
    if (this.#isStopped() || track === null) return;
    const target = defaultInput(await this.#enumerate());
    if (this.#isStopped()) return;
    const identity = target === undefined ? null : identityOf(target);
    const ended = track.readyState === "ended";
    const first = this.#baseline === undefined;
    if (first) this.#baseline = identity;
    const retry = identity !== null && identity === this.#retryDue;
    this.#retryDue = null;
    if (!ended && !retry) {
      // The first read records what the call opened on; an unreadable list is no reason to move.
      if (first || identity === null || identity === this.#baseline) return;
    }
    this.#baseline = identity;
    // A different default earns its own retry; the one already spent belongs to another device.
    if (identity !== this.#retried) this.#retried = null;
    if (target === undefined) {
      this.#host.onProblem("lost");
      return;
    }
    const problem = (): MicrophoneSwitchProblem => (track.readyState === "ended" ? "lost" : "kept-previous");
    let stream: MediaStream;
    try {
      stream = await this.#devices.getUserMedia({
        audio: target.deviceId === "" ? this.#constraints : { ...this.#constraints, deviceId: { exact: target.deviceId } },
      });
    } catch {
      if (this.#isStopped()) return;
      this.#host.onProblem(problem());
      if (identity !== null) this.#retryOnce(identity);
      return;
    }
    const next = stream.getAudioTracks()[0];
    if (this.#isStopped() || next === undefined) {
      release(stream);
      if (!this.#isStopped()) this.#host.onProblem(problem());
      return;
    }
    try {
      await this.#host.swap(stream);
    } catch {
      release(stream);
      if (!this.#isStopped()) this.#host.onProblem(problem());
      return;
    }
    if (this.#isStopped()) return;
    this.#retrack(next);
    this.#retried = null;
    this.#host.onProblem(null);
  }

  /** Arms the one delayed retry of a default that failed to open, unless it has had it. */
  #retryOnce(identity: string): void {
    if (this.#retried === identity) return;
    this.#retried = identity;
    if (this.#retryTimer !== null) clearTimeout(this.#retryTimer);
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null;
      this.#retryDue = identity;
      this.#schedule();
    }, RETRY_OPEN_MS);
  }

  /**
   * Read through a method so a check sees a {@link stop} that happened while it awaited the
   * browser; a field read would be narrowed by the compiler as if nothing could change it.
   */
  #isStopped(): boolean {
    return this.#stopped;
  }

  /** Whether a change arrived while a check ran; read through a method for the reason above. */
  #changedMeanwhile(): boolean {
    return this.#again;
  }

  /** A rejected or missing enumeration reads as no devices, which never moves a live call. */
  async #enumerate(): Promise<MediaDeviceInfo[]> {
    try {
      return (await this.#devices.enumerateDevices?.()) ?? [];
    } catch {
      return [];
    }
  }
}
