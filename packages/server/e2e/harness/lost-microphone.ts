/**
 * What the lost-microphone scenarios need from the harness: the wording the bridge and the voice
 * model share (read from the checkout under test), the page-side script that takes the call's
 * microphone away with no other device to move to, and the judgements the scenarios make about the
 * result.
 *
 * The judgements are pure functions of the run's evidence, so `pnpm test` fails when one is
 * weakened, not only a loop run. Responsible for nothing that starts or drives a process.
 *
 * @see https://w3c.github.io/mediacapture-main/#event-mediastreamtrack-ended
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { LoggedEvent } from "../../src/observability/events.js";
import type { Check } from "./scenario.js";
import type { RecordedCommand } from "./voice-stand-in.js";

/** The phrases the lost-microphone note and the voice model's instructions share (`MICROPHONE_NOTE_PHRASES`). */
export interface MicrophoneNotePhrases {
  /** The label the note opens with. */
  readonly lost: string;
  /** The one line the voice model says about the loss. */
  readonly spokenLine: string;
  readonly finishSentence: string;
}

/** Path of the notes module within a checkout. */
export const MICROPHONE_NOTES_SOURCE = "packages/server/src/core/microphone-notes.ts";

function isPhrases(value: unknown): value is MicrophoneNotePhrases {
  if (typeof value !== "object" || value === null) return false;
  const table = value as Record<string, unknown>;
  return (["lost", "spokenLine", "finishSentence"] as const).every((key) => typeof table[key] === "string" && table[key] !== "");
}

/** The checkout's microphone note phrases, or null when it has none; never a guess. */
export async function loadMicrophoneNotePhrases(checkout: string): Promise<MicrophoneNotePhrases | null> {
  const file = join(checkout, MICROPHONE_NOTES_SOURCE);
  if (!existsSync(file)) return null;
  const loaded = (await import(pathToFileURL(file).href)) as { MICROPHONE_NOTE_PHRASES?: unknown };
  return isPhrases(loaded.MICROPHONE_NOTE_PHRASES) ? loaded.MICROPHONE_NOTE_PHRASES : null;
}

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

/** The line a note asks the voice model to say: its quoted first-person sentence. */
export function spokenLineIn(note: string): string | null {
  return /in the first person: "([^"]+)"/u.exec(note)?.[1] ?? null;
}

/** What a lost-microphone run saw. */
export interface LossEvidence {
  readonly events: readonly LoggedEvent[];
  /** Everything the bridge appended for the voice model. */
  readonly commands: readonly RecordedCommand[];
  readonly phrases: MicrophoneNotePhrases | null;
  /** The line the stand-in spoke in answer to the note; null if it spoke none. */
  readonly spoken: string | null;
  /** The `lost` value of each report the page wrote to the bridge ({@link reportedLostValues}). */
  readonly sent: readonly (boolean | null)[];
}

const COMMENTARY = "session.commentary.append";

/** The commentaries carrying the lost-microphone note. */
export function lossNotes(commands: readonly RecordedCommand[], phrases: MicrophoneNotePhrases | null): RecordedCommand[] {
  if (phrases === null) return [];
  return commands.filter((c) => c.type === COMMENTARY && c.content?.startsWith(phrases.lost) === true);
}

/**
 * The checks a lost microphone owes: the page told the bridge once; the voice model was given the
 * note once; and the line it says is the shared phrase. The `lost` value is read from what the page
 * wrote (the bridge never logs a command's arguments); the note is the bridge-side corroboration,
 * since only a loss makes the bridge send one.
 */
export function lostMicrophoneChecks(evidence: LossEvidence): Check[] {
  const { events, commands, phrases, spoken, sent } = evidence;
  const reports = events.filter((e) => e.kind === "surface.command" && (e.data as { name?: unknown }).name === REPORT_COMMAND);
  const notes = lossNotes(commands, phrases);
  const told = notes.length === 1 ? spokenLineIn(notes[0]?.content ?? "") : null;
  const shared = phrases?.spokenLine ?? null;
  return [
    { name: "the checkout under test defines the microphone note phrases", ok: phrases !== null, evidence: phrases === null ? "no MICROPHONE_NOTE_PHRASES in the checkout's microphone-notes module" : JSON.stringify(phrases) },
    { name: "the page sent exactly one call.reportMicrophone", ok: reports.length === 1, evidence: `${String(reports.length)} ${REPORT_COMMAND} commands` },
    { name: "the page wrote exactly one report, and it says lost", ok: sent.length === 1 && sent[0] === true, evidence: `lost values the page sent: ${JSON.stringify(sent)}` },
    { name: "exactly one commentary carries the lost-microphone note", ok: notes.length === 1, evidence: `${String(notes.length)} of ${String(commands.filter((c) => c.type === COMMENTARY).length)} commentaries` },
    { name: "the note asks for the shared spoken line", ok: shared !== null && told === shared, evidence: `note asks for ${JSON.stringify(told)}; shared phrase ${JSON.stringify(shared)}` },
    { name: "the voice line is the shared phrase", ok: shared !== null && spoken === shared, evidence: `voice said ${JSON.stringify(spoken)}; shared phrase ${JSON.stringify(shared)}` },
  ];
}
