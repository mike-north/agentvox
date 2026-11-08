/**
 * Presents browser-local hardware identity for a permission-granted call. Names are written only
 * as text into the page: this module has no transport, persistence or logging responsibilities.
 * An explicit output sink identifies a device; the system default never identifies an OS route.
 */

/** Only the live track can identify the microphone; enumeration alone cannot select one. */
type MicrophoneTrack = Pick<MediaStreamTrack, "label" | "readyState" | "getSettings" | "addEventListener" | "removeEventListener">;
/** Stream membership is observed so replacement tracks cannot leave an old name visible. */
type MicrophoneStream = Pick<MediaStream, "addEventListener" | "removeEventListener"> & {
  getAudioTracks(): MicrophoneTrack[];
};
/** Older browsers may expose neither device enumeration nor device-change events. */
type DeviceSource = Partial<Pick<MediaDevices, "enumerateDevices" | "addEventListener" | "removeEventListener">>;

/** Converts missing or withheld browser labels into absence without accepting empty names. */
function deviceLabel(value: string | undefined): string | undefined {
  const label = value?.trim();
  return label === "" ? undefined : label;
}

/**
 * Owns the displayed names and listeners only while this page carries live call media.
 * @internal
 */
export class CallAudioDevices {
  readonly #line: Pick<HTMLElement, "hidden" | "textContent">;
  readonly #audio: Partial<Pick<HTMLAudioElement, "sinkId">>;
  readonly #devices: DeviceSource | undefined;
  #stream: MicrophoneStream | null = null;
  #active = false;
  #listening = false;
  #tracks: MicrophoneTrack[] = [];
  /** Every observation invalidates pending enumeration, including call end and replacement. */
  #revision = 0;
  readonly #changed = (): void => { this.#refresh(); };

  constructor(
    line: Pick<HTMLElement, "hidden" | "textContent">,
    audio: Partial<Pick<HTMLAudioElement, "sinkId">>,
    devices: DeviceSource | undefined,
  ) {
    this.#line = line;
    this.#audio = audio;
    this.#devices = devices;
    this.#clear();
  }

  /** Supplies permission-granted media; null releases all identity even before idle arrives. */
  attach(stream: MicrophoneStream | null): void {
    if (stream === this.#stream) return;
    this.#unlisten();
    this.#stream = stream;
    this.#refresh();
  }

  /** Connecting/idle pages must not disclose even previously authorized device names. */
  setActive(active: boolean): void {
    if (active === this.#active) return;
    this.#active = active;
    if (!active) {
      this.#unlisten();
      // Do not retain private tracks for the next call, which must supply its own stream.
      this.#stream = null;
    }
    this.#refresh();
  }

  /** Clears private text as well as hiding it, and invalidates all outstanding device reads. */
  #clear(): void {
    this.#revision += 1;
    this.#line.hidden = true;
    this.#line.textContent = "";
  }

  /** Observers are symmetric and bounded by this call, never by the lifetime of the page. */
  #unlisten(): void {
    if (this.#listening) {
      this.#devices?.removeEventListener?.("devicechange", this.#changed);
      this.#stream?.removeEventListener("addtrack", this.#changed);
      this.#stream?.removeEventListener("removetrack", this.#changed);
    }
    this.#listening = false;
    this.#unlistenTracks();
  }

  #unlistenTracks(): void {
    for (const track of this.#tracks) {
      track.removeEventListener("ended", this.#changed);
      track.removeEventListener("mute", this.#changed);
      track.removeEventListener("unmute", this.#changed);
    }
    this.#tracks = [];
  }

  /** Enumerates only after call activation, preserving honest immediate fallbacks on failure. */
  #refresh(): void {
    const stream = this.#stream;
    if (!this.#active || stream === null) {
      this.#clear();
      return;
    }
    if (!this.#listening) {
      this.#devices?.addEventListener?.("devicechange", this.#changed);
      stream.addEventListener("addtrack", this.#changed);
      stream.addEventListener("removetrack", this.#changed);
      this.#listening = true;
    }
    this.#unlistenTracks();
    this.#tracks = stream.getAudioTracks();
    for (const track of this.#tracks) {
      track.addEventListener("ended", this.#changed);
      track.addEventListener("mute", this.#changed);
      track.addEventListener("unmute", this.#changed);
    }
    const revision = ++this.#revision;
    const track = this.#tracks.find((candidate) => candidate.readyState === "live");
    const microphone = deviceLabel(track?.label) ?? "Unknown microphone";
    const inputId = track?.getSettings().deviceId;
    const sinkId = this.#audio.sinkId;
    this.#show(microphone, "System default");
    // Enumeration may reject if permission changes; neither rejection nor missing capabilities
    // is a reason to guess a route, ask for permission, or report private hardware in a log.
    void this.#enumerate().then((devices) => {
      if (revision !== this.#revision) return;
      const input = microphone === "Unknown microphone" && inputId
        ? devices.find((device) => device.kind === "audioinput" && device.deviceId === inputId)?.label
        : microphone;
      const output = sinkId && sinkId !== "default"
        ? devices.find((device) => device.kind === "audiooutput" && device.deviceId === sinkId)?.label
        : undefined;
      this.#show(deviceLabel(input) ?? "Unknown microphone", deviceLabel(output) ?? "System default");
    });
  }

  /** Contains both synchronous capability failures and rejected asynchronous device reads. */
  async #enumerate(): Promise<MediaDeviceInfo[]> {
    try { return await this.#devices?.enumerateDevices?.() ?? []; }
    catch { return []; }
  }

  /** textContent treats browser-provided labels as untrusted text, never executable markup. */
  #show(microphone: string, output: string): void {
    this.#line.textContent = `🎙 ${microphone} · 🔈 ${output}`;
    this.#line.hidden = false;
  }
}
