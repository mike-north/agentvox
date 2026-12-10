/**
 * Observes the real sideband for the standby probes and sends their experimental thinking notes.
 * Raw transcripts stay in memory. The observer timestamps receipt before the bridge groups
 * speech into sentences and leaves every product command and event on its normal path.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations
 * @see https://developers.openai.com/api/docs/guides/live-delegation
 */
import type { ConnectClientEvent, ConnectServerEvent } from "openai/resources/live/sideband/sideband";
import { z } from "zod";
import type { SidebandLike } from "../../src/openai/live-session.js";

type ProbeEvent = Extract<ConnectServerEvent, {
  type: "session.input_transcript.delta" | "session.output_transcript.delta" |
    "session.paused" | "session.resumed" | "session.delegation.created" |
    "session.thinking.appended" | "session.commentary.appended" | "error";
}>;

const wakePolicyEcho = z.object({ type: z.literal("speech"), vad_threshold: z.number().optional() }).nullable();
const idleTimeoutEcho = z.number().nullable();

/** Reads just the documented standby fields, which the SDK's session resource does not declare. */
function standbyEcho(session: unknown): string {
  const wakePolicy = typeof session === "object" && session !== null && "wake_policy" in session
    ? session.wake_policy : undefined;
  const idleTimeout = typeof session === "object" && session !== null && "idle_timeout_s" in session
    ? session.idle_timeout_s : undefined;
  const wake = wakePolicyEcho.safeParse(wakePolicy);
  const idle = idleTimeoutEcho.safeParse(idleTimeout);
  return `wake_policy=${wake.success ? JSON.stringify(wake.data) : wakePolicy === undefined ? "absent" : "invalid"}; idle_timeout_s=${idle.success ? JSON.stringify(idle.data) : idleTimeout === undefined ? "absent" : "invalid"}`;
}

export class StandbySideband {
  readonly received: { readonly at: number; readonly event: ProbeEvent }[] = [];
  readonly commentary: { readonly at: number; readonly event: Extract<ConnectClientEvent, { type: "session.commentary.append" }> }[] = [];
  readonly bridgeAppends: { readonly at: number; readonly type: string }[] = [];
  readonly outputAudioAt: number[] = [];
  readonly #eventTypes = new Set<string>();
  #startedEcho: string | undefined;
  #sideband: SidebandLike | null = null;
  #transportErrors = 0;

  attach(sideband: SidebandLike): SidebandLike {
    this.#sideband = sideband;
    sideband.on("error", () => { this.#transportErrors += 1; });
    sideband.on("event", (event) => {
      this.#eventTypes.add(event.type);
      switch (event.type) {
        case "session.started":
          this.#startedEcho = standbyEcho(event.session);
          break;
        case "session.output_audio.delta":
          this.outputAudioAt.push(Date.now());
          break;
        case "session.input_transcript.delta":
        case "session.output_transcript.delta":
        case "session.paused":
        case "session.resumed":
        case "session.delegation.created":
        case "session.thinking.appended":
        case "session.commentary.appended":
        case "error":
          this.received.push({ at: Date.now(), event });
          break;
      }
    });
    return {
      get isOpen() { return sideband.isOpen; },
      on: sideband.on.bind(sideband),
      close: () => { sideband.close(); },
      send: (event) => {
        const at = Date.now();
        sideband.send(event);
        if (event.type === "session.commentary.append") this.commentary.push({ at, event });
        if (event.type === "session.commentary.append" || event.type === "session.thinking.append" || event.type === "session.instructions.append") {
          this.bridgeAppends.push({ at, type: event.type });
        }
      },
    };
  }

  /** Report evidence from the server, including events the bridge does not handle. */
  reportNotes(): readonly string[] {
    return [
      `Sideband session.started echoed config: ${this.#startedEcho ?? "wake_policy=absent; idle_timeout_s=absent (session.started not received)"}.`,
      `Distinct sideband server event types: ${[...this.#eventTypes].sort().join(", ") || "none"}.`,
    ];
  }

  /** Require matching server acceptance in the observation window and no explicit rejection. */
  acceptedAppend(id: string | null | undefined, kind: "thinking" | "commentary", from: number, through: number, rejectThrough = through): boolean {
    if (id == null) return false;
    const events = this.received.filter(({ at, event }) => {
      const clientEventId = event.type === "error" ? event.error.client_event_id ?? event.client_event_id : event.client_event_id;
      return at >= from && at < rejectThrough && clientEventId === id;
    });
    return events.some(({ at, event }) => at < through && event.type === `session.${kind}.appended`)
      && !events.some(({ event }) => event.type === "error");
  }

  /** True when the note was handed to the open transport without a synchronous send failure. */
  sendThinking(request: string | null, id: string): boolean {
    const sideband = this.#sideband;
    if (sideband?.isOpen !== true) return false;
    const errors = this.#transportErrors;
    try {
      sideband.send({ type: "session.thinking.append", delegation_id: request, event_id: id, content: "The call remains open." });
    } catch {
      return false;
    }
    return this.#transportErrors === errors;
  }
}
