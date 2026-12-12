/** Evidence of a hardware loss in the page: the alert, local audio and the state report. */
import type { LoggedEvent } from "../../src/observability/events.js";
import type { Check } from "./scenario.js";
import type { RecordedCommand } from "./voice-stand-in.js";

/** The surface command the page uses to tell the bridge its microphone is lost or back. */
const REPORT_COMMAND = "call.reportMicrophone";

/** When the call's microphone is taken away: after the call is live, or already while it connects. */
export type LossMoment = "mid-call" | "at-start";

/**
 * Page script that installs the device trap. It records every capture the page opens, and makes
 * the browser list no input and refuse every further capture once the microphone is gone, so the
 * page's follower finds no device to move to. For `at-start` the first capture is ended as it is
 * handed over, so the loss is known before the call is live; for `mid-call` the scenario calls
 * `window.__loseMicrophone()` once the call is live. It also records every frame the page writes to
 * a WebSocket that names `call.reportMicrophone`, in `window.__reportFrames`, so the run can read
 * the `lost` value the page really sent ({@link reportedLostValues}).
 */
export function deviceTrapScript(moment: LossMoment): string {
  return `(() => {
  const devices = navigator.mediaDevices;
  const open = devices.getUserMedia.bind(devices);
  const list = devices.enumerateDevices.bind(devices);
  const state = { gone: false, tracks: [] };
  const lose = () => {
    state.gone = true;
    for (const track of state.tracks) { track.stop(); track.dispatchEvent(new Event('ended')); }
  };
  devices.getUserMedia = async (constraints) => {
    if (state.gone) throw new DOMException('no input device', 'NotFoundError');
    const stream = await open(constraints);
    state.tracks.push(...stream.getAudioTracks());
    if (${moment === "at-start" ? "true" : "false"}) lose();
    return stream;
  };
  devices.enumerateDevices = async () => (state.gone ? [] : list());
  window.__loseMicrophone = lose;
  window.__reportFrames = [];
  window.__cueFrequencies = [];
  const start = OscillatorNode.prototype.start;
  OscillatorNode.prototype.start = function (time) {
    start.call(this, time);
    if (this.context.state === 'running') window.__cueFrequencies.push(this.frequency.value);
  };
  const write = WebSocket.prototype.send;
  WebSocket.prototype.send = function (data) {
    if (typeof data === 'string' && data.includes('call.reportMicrophone')) window.__reportFrames.push(data);
    return write.call(this, data);
  };
  return true;
})()`;
}

/** Page expression that reads the recorded outgoing report frames (after {@link deviceTrapScript}). */
export const READ_REPORT_FRAMES_EXPRESSION = "window.__reportFrames ?? []";

/**
 * The `lost` value of each `call.reportMicrophone` command among `frames` (what the page wrote to
 * its WebSocket), in order. A frame that is not that command, or whose `lost` is not a boolean,
 * yields `null`, so a malformed report is counted rather than dropped.
 */
export function reportedLostValues(frames: unknown): (boolean | null)[] {
  if (!Array.isArray(frames)) return [];
  const values: (boolean | null)[] = [];
  for (const frame of frames as unknown[]) {
    if (typeof frame !== "string") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(frame);
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null) continue;
    const { type, name, args } = parsed as { type?: unknown; name?: unknown; args?: unknown };
    if (type !== "command" || name !== REPORT_COMMAND) continue;
    const lost = typeof args === "object" && args !== null ? (args as { lost?: unknown }).lost : undefined;
    values.push(typeof lost === "boolean" ? lost : null);
  }
  return values;
}

/** Page expression that takes the microphone away (after {@link deviceTrapScript}). */
export const LOSE_MICROPHONE_EXPRESSION = "window.__loseMicrophone() ?? true";

/** What the page and sideband actually did in response to a loss. */
export interface LossEvidence {
  readonly events: readonly LoggedEvent[];
  readonly commands: readonly RecordedCommand[];
  readonly visible: boolean;
  readonly tones: readonly number[];
  readonly sent: readonly (boolean | null)[];
}

/** Requires both pitches of one falling cue, a visible alert and no speech request. */
export function lostMicrophoneChecks({ events, commands, visible, tones, sent }: LossEvidence): Check[] {
  const reports = events.filter((event) => event.kind === "surface.command" && (event.data as { name?: unknown }).name === REPORT_COMMAND);
  const speech = commands.filter((command) => command.type === "session.commentary.append");
  return [
    { name: "the microphone loss is visible", ok: visible, evidence: String(visible) },
    { name: "one falling tone played", ok: tones.length === 2 && (tones[0] ?? 0) > (tones[1] ?? 0), evidence: JSON.stringify(tones) },
    { name: "the bridge saw exactly one loss report", ok: reports.length === 1 && sent.length === 1 && sent[0] === true, evidence: `${String(reports.length)} reports, values ${JSON.stringify(sent)}` },
    { name: "no spoken warning was requested", ok: speech.length === 0, evidence: `${String(speech.length)} speech appends` },
  ];
}
