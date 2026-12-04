/**
 * Builds bounded notices for retired shell requests and observes their attributed speech.
 * Transcript evidence can confirm what the model said. Playback is estimated from the audio span.
 */
import { Timers, type CancelTimer } from "../util/timers.js";
import { SAY_TOKEN_LIMIT } from "@agtvox/contracts";
import type { ShellDisposition } from "../core/delegation-router.js";
import type { LiveSessionEvents, LiveVoiceSession } from "../openai/live-session.js";

type Settlement = "end" | "stop";
interface Notice {
  readonly speech: string;
  readonly delegationId: string | null;
}

const STOP_OPENING = "I can’t take any more requests.";
const STOP_CLOSING = "The bridge is stopping.";
const END_OPENING = "The shell session ended. This call remains open, but I can’t take any more requests.";
const INSTRUCTION = "Do not delegate or promise more agent work. Speak this whole notice aloud exactly as written.\n";

function appendContent(speech: string): string {
  return INSTRUCTION + speech;
}

export function shellDispositionNotice(notices: readonly ShellDisposition[], reason: Settlement): Notice {
  const opening = reason === "stop" ? STOP_OPENING : END_OPENING;
  const closing = reason === "stop" ? [STOP_CLOSING] : [];
  const detail = [opening, ...notices.map(({ text }) => text), ...closing].join("\n");
  // Each token consumes at least one UTF-8 byte. The count fallback is bounded even at the
  // maximum array length and preserves the distinction between all three dispositions.
  if (Buffer.byteLength(appendContent(detail)) < SAY_TOKEN_LIMIT) return { speech: detail, delegationId: null };
  const counts = { dropped: 0, uncertain: 0, "handed-off": 0 };
  for (const { kind } of notices) counts[kind] += 1;
  const summary = [
    opening,
    `Requests dropped: ${String(counts.dropped)}.`,
    `Requests with unconfirmed receipt: ${String(counts.uncertain)}.`,
    `Requests handed to the host transport: ${String(counts["handed-off"])}.`,
    "No further replies will be spoken for those requests.",
    ...closing,
  ];
  return { speech: summary.join("\n"), delegationId: null };
}

export function shellRefusal(delegationId: string, reason: Settlement): Notice {
  const why = reason === "stop" ? "the bridge is stopping" : "the shell session ended";
  return { speech: `I can’t take that request because ${why}.`, delegationId };
}

function words(text: string): string {
  return text.toLowerCase().replace(/['’]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/** Stop observes late refusals under the same deadline as the closing notice. */
export function reportShellNotice(session: LiveVoiceSession, notice: Notice, stopping = false): Promise<boolean> | null {
  function append(message: Notice): string | null {
    return session.tryAppend({ kind: "commentary", delegationId: message.delegationId, content: appendContent(message.speech) });
  }
  const initial = append(notice);
  if (initial === null) return null;
  return new Promise((resolve) => {
    const pending = new Map([[initial, { expected: words(notice.speech), transcript: "" }]]);
    let refused = false;
    const timers = new Timers();
    let cancelPlayout: CancelTimer | undefined;
    let audioUntil = 0;
    timers.after(12_000, closed);
    function finish(confirmed: boolean): void {
      timers.cancelAll();
      session.off("outputTranscript", output);
      session.off("closed", closed);
      session.off("disconnected", closed);
      if (stopping) session.off("delegation", late);
      resolve(confirmed);
    }
    function closed(): void { finish(false); }
    function late(event: LiveSessionEvents["delegation"][0]): void {
      if (event.delegation.target !== "client") return;
      const notice = shellRefusal(event.delegation.id, "stop");
      const id = append(notice);
      if (id === null) {
        refused = true;
        return;
      }
      cancelPlayout?.();
      pending.set(id, { expected: words(notice.speech), transcript: "" });
    }
    function output(event: LiveSessionEvents["outputTranscript"][0]): void {
      if (event.client_event_id === undefined || event.end_ms <= event.start_ms) return;
      const attempt = pending.get(event.client_event_id);
      if (attempt === undefined) return;
      attempt.transcript = (attempt.transcript + event.delta).slice(-2048);
      audioUntil = Math.max(audioUntil, Date.now() + event.end_ms - event.start_ms);
      // Match the dispositions themselves, in order, in attributed audio and across deltas.
      if (!(` ${words(attempt.transcript)} `).includes(` ${attempt.expected} `)) return;
      pending.delete(event.client_event_id);
      if (pending.size === 0) cancelPlayout = timers.after(audioUntil - Date.now() + 300, () => { finish(!refused); });
    }
    session.on("outputTranscript", output);
    session.on("closed", closed);
    session.on("disconnected", closed);
    if (stopping) session.on("delegation", late);
  });
}
