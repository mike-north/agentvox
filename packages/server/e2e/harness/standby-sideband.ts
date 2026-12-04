/**
 * Observes the real sideband for the standby probes and sends their experimental thinking notes.
 * Raw transcripts stay in memory. The observer timestamps receipt before the bridge groups
 * speech into sentences and leaves every product command and event on its normal path.
 *
 * @see https://developers.openai.com/api/docs/guides/live-conversations
 * @see https://developers.openai.com/api/docs/guides/live-delegation
 */
import type { ConnectClientEvent, ConnectServerEvent } from "openai/resources/live/sideband/sideband";
import type { SidebandLike } from "../../src/openai/live-session.js";

type ProbeEvent = Extract<ConnectServerEvent, {
  type: "session.input_transcript.delta" | "session.output_transcript.delta" |
    "session.thinking.appended" | "session.commentary.appended" | "error";
}>;

export class StandbySideband {
  readonly received: { readonly at: number; readonly event: ProbeEvent }[] = [];
  readonly commentary: { readonly at: number; readonly event: Extract<ConnectClientEvent, { type: "session.commentary.append" }> }[] = [];
  readonly bridgeAppends: { readonly at: number; readonly type: string }[] = [];
  #sideband: SidebandLike | null = null;
  #transportErrors = 0;

  attach(sideband: SidebandLike): SidebandLike {
    this.#sideband = sideband;
    sideband.on("error", () => { this.#transportErrors += 1; });
    sideband.on("event", (event) => {
      switch (event.type) {
        case "session.input_transcript.delta":
        case "session.output_transcript.delta":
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

  /** True when the note was handed to the open transport without a synchronous send failure. */
  sendThinking(request: string, id: string): boolean {
    const sideband = this.#sideband;
    if (sideband?.isOpen !== true) return false;
    const errors = this.#transportErrors;
    try {
      sideband.send({ type: "session.thinking.append", delegation_id: request, event_id: id, content: "Claude is still working." });
    } catch {
      return false;
    }
    return this.#transportErrors === errors;
  }
}
