/**
 * Keeps an unwritten call answer with one connection across HTTP and WebSocket. Only a matching
 * surface and command can transfer the answer, and only the current holder can confirm its write.
 * A lost holder leaves the setup available for a short window before the bridge cancels it.
 */
import type { SurfaceIdentity } from "@agtvox/contracts";
import { CommandResponse, lostSetupAnswer, supersededSetupAnswer, type CommandAnswer, type CommandDispatcher, type IncomingCommand } from "../bridge/commands.js";
import { unrefTimer, type CancelTimer } from "../util/timers.js";

/** Starts when the bridge observes the holder's connection loss. Zero abandons it immediately. */
export const SETUP_RECONNECT_MS = 5_000;

/** Recent completed starts that remain available for an explicit resume. */
const REMEMBERED_STARTS = 1_024;

export interface CallAnswerConnection {
  readonly closed: AbortSignal;
  /** Whether the audio page opted into the standby cues capability. */
  readonly standbyCues?: boolean;
  readonly write: (answer: CommandAnswer, complete: (written: boolean) => void) => void;
  /** Settles an HTTP request whose answer was superseded, voided during its write, or stopped. */
  readonly discard?: () => void;
}

interface Holder {
  readonly connection: CallAnswerConnection;
  readonly detach: () => void;
  writing: boolean;
}

interface PendingStart {
  readonly key: string;
  readonly response: CommandResponse;
  readonly answer: Promise<CommandAnswer>;
  holder?: Holder;
  cancelExpiry?: CancelTimer;
  expiresAt?: number;
}

export class PendingCallAnswers {
  readonly #starts = new Map<string, PendingStart>();
  readonly #outcomes = new Map<string, CommandAnswer>();
  #closed = false;

  constructor(
    private readonly dispatch: CommandDispatcher["dispatch"],
    private readonly reconnectMs = SETUP_RECONNECT_MS,
  ) {}

  hold(surface: SurfaceIdentity, command: IncomingCommand, connection: CallAnswerConnection, resume = false): void {
    if (connection.closed.aborted) return;
    if (this.#closed) {
      connection.write(lostSetupAnswer(command.id), () => undefined);
      return;
    }
    const key = JSON.stringify([surface.id, command.id]);
    let start = this.#starts.get(key);
    if (start?.expiresAt !== undefined && performance.now() >= start.expiresAt) {
      this.#abandon(start);
      connection.write(lostSetupAnswer(command.id), () => undefined);
      return;
    }
    if (start === undefined) {
      const outcome = this.#outcomes.get(key);
      if (outcome !== undefined || resume) {
        connection.write(outcome ?? lostSetupAnswer(command.id), () => undefined);
        return;
      }
      const response = new CommandResponse(connection.standbyCues);
      const answer = this.dispatch(surface, command, "connection", response);
      const pending: PendingStart = { key, response, answer };
      start = pending;
      if (!response.signal.aborted) {
        this.#starts.set(key, pending);
        response.signal.addEventListener("abort", () => {
          this.#forget(pending);
          const holder = pending.holder;
          if (holder?.writing === true && holder.connection.discard !== undefined) {
            holder.detach();
            delete pending.holder;
            holder.connection.discard();
          }
        }, { once: true });
      }
    }
    this.#attach(start, command.id, connection);
  }

  #attach(start: PendingStart, id: string, connection: CallAnswerConnection): void {
    if (start.holder?.connection === connection) return;
    const previous = start.holder;
    previous?.detach();
    this.#clearExpiry(start);
    const lost = (): void => {
      if (start.holder !== holder) return;
      holder.detach();
      delete start.holder;
      if (start.response.signal.aborted) return;
      if (this.reconnectMs <= 0) this.#abandon(start);
      else {
        start.expiresAt = performance.now() + this.reconnectMs;
        start.cancelExpiry = unrefTimer(() => { this.#abandon(start); }, this.reconnectMs);
      }
    };
    const holder: Holder = {
      connection,
      writing: false,
      detach: () => { connection.closed.removeEventListener("abort", lost); },
    };
    start.holder = holder;
    connection.closed.addEventListener("abort", lost, { once: true });
    if (previous !== undefined) {
      if (previous.connection.discard !== undefined) previous.connection.discard();
      else previous.connection.write(supersededSetupAnswer(id), () => undefined);
    }
    void start.answer.then((answer) => {
      if (start.holder !== holder) return;
      holder.writing = true;
      const result = answer.type === "ack" && start.response.signal.aborted ? lostSetupAnswer(id) : answer;
      connection.write(result, (written) => {
        if (start.holder !== holder) return;
        if (!written) {
          lost();
          return;
        }
        holder.detach();
        delete start.holder;
        this.#forget(start);
        // A refusal for lack of capacity says nothing about the command, so a retry must run again.
        if (!start.response.signal.aborted && !(result.type === "rejected" && result.reason === "unavailable")) this.#remember(start.key, result);
        start.response.finish();
      });
    });
  }

  #remember(key: string, answer: CommandAnswer): void {
    this.#outcomes.set(key, answer);
    const oldest = this.#outcomes.keys().next();
    if (this.#outcomes.size > REMEMBERED_STARTS && !oldest.done) this.#outcomes.delete(oldest.value);
  }

  #clearExpiry(start: PendingStart): void {
    start.cancelExpiry?.();
    delete start.cancelExpiry;
    delete start.expiresAt;
  }

  #forget(start: PendingStart): void {
    this.#clearExpiry(start);
    if (this.#starts.get(start.key) === start) this.#starts.delete(start.key);
  }

  #abandon(start: PendingStart): void {
    this.#forget(start);
    start.response.abort();
  }

  close(): void {
    this.#closed = true;
    this.#outcomes.clear();
    for (const start of this.#starts.values()) {
      const holder = start.holder;
      holder?.detach();
      delete start.holder;
      this.#abandon(start);
      holder?.connection.discard?.();
    }
  }
}
