/**
 * The surface command dispatcher: the one place every surface command enters the bridge,
 * whatever transport carried it. It decides whether a command may run, runs it through its
 * handler, and answers with the envelope the sender receives.
 *
 * Checks run in a fixed order, so a command is refused for the most basic reason that applies:
 * an unknown name (`unknown-command`), a command outside the sender's role's allow list
 * (`not-allowed`), a secret-result command on a `stored` transport (`not-allowed`), arguments
 * that do not fit the command's schema (`invalid-args`), and only then the handler, which may
 * refuse with a {@link CommandRefusal} or fail (`failed`).
 *
 * Invariants:
 *  - an `ack` means the command was applied: its `rev` is read after the handler resolved, so the
 *    state at that revision reflects it. A call-start ack carries the SDP while the call is
 *    still connecting; a later state can mark it live once that answer has been written;
 *  - a command is identified by (surface id, command id): a repeat, even while the first is still
 *    running, runs nothing. A replay of a successful call start waits for the original write
 *    and receives a refusal if that write was abandoned. One bounded, insertion-ordered map
 *    holds every surface's outcomes (oldest evicted first), since a POST names its own surface id
 *    and the number of ids is otherwise unbounded;
 *  - every command is logged as `surface.command` and, when applied, `surface.ack`, except the
 *    {@link SELF_RECORDING_COMMANDS} (`allow-list.ts`): their handler writes its own bounded
 *    record, so the dispatcher's two lines per run would make the log's size the sender's choice.
 *    A refused run of one is still logged as `surface.rejected`;
 *  - arguments and results never reach an event: `call.start` carries an SDP offer, and the
 *    results of `call.start` and both invitation mints carry an SDP answer and a link whose fragment
 *    is the key. Events name the command, the outcome and the ids; a mint failure may also
 *    carry its safe, classified cause, never the upstream error.
 *
 * It does not deliver answers (each transport sends them to the sender only) or know what a
 * command does (the handlers, wired in `server.ts`).
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Commands")
 */
import { errorMessage } from "../util/error-message.js";
import {
  commandArgsSchemas,
  isCommandName,
  type AckEnvelope,
  type CommandArgs,
  type CommandName,
  type CommandResult,
  type RejectReason,
  type PhoneLinkFailureCause,
  type RejectedEnvelope,
  type SurfaceIdentity,
} from "@agtvox/contracts";
import { z } from "zod";
import type { EventSink } from "../observability/events.js";
import { SECRET_RESULT_COMMANDS, SELF_RECORDING_COMMANDS, SURFACE_ALLOW_LIST, type CommandTransport } from "./allow-list.js";

/** How many (surface, command) outcomes the dispatcher remembers for idempotency, by default. */
export const DEFAULT_REMEMBERED_COMMANDS = 1024;

/** The reasons a handler may give for not applying a command it was allowed to run. */
export type HandlerRefusalReason = Exclude<RejectReason, "unknown-command" | "invalid-args" | "not-allowed">;

/**
 * Thrown by a handler that declines to apply a command: `not-allowed-now` (not in the current
 * state), `unavailable` (not configured) or `failed` (an upstream failed). Its message reaches
 * the sender.
 */
export class CommandRefusal extends Error {
  constructor(
    readonly reason: HandlerRefusalReason,
    message: string,
    readonly causeCode?: PhoneLinkFailureCause,
  ) {
    super(message);
    this.name = "CommandRefusal";
  }
}

/** Associates safe diagnostic metadata with a rejection without changing its wire envelope. */
const refusalCauses = new WeakMap<RejectedEnvelope, PhoneLinkFailureCause>();

/** What a connection can confirm about writing a command answer to its peer. */
export class CommandResponse {
  readonly #controller = new AbortController();
  readonly signal: AbortSignal = this.#controller.signal;
  #settle: (written: boolean) => void = () => undefined;
  readonly written = new Promise<boolean>((resolve) => { this.#settle = resolve; });
  #settled = false;

  finish(): void {
    if (this.#settled) return;
    this.#settled = true;
    this.#settle(true);
  }

  abort(): void {
    if (this.#settled) return;
    this.#settled = true;
    this.#controller.abort();
    this.#settle(false);
  }
}

/**
 * The retry guidance for a start whose answer could not be written to any connection of the page
 * that sent it. The page may still be open (its connection dropped and did not come back in
 * time), so this names the lost connection rather than claiming the page left.
 */
export const PAGE_LOST_SETUP_MESSAGE = "The connection to Agent Vox dropped while the call was being set up. Start the call again.";

/** What each command does, given the sending surface and its validated arguments. */
export type CommandHandlers = {
  readonly [N in CommandName]: (surface: SurfaceIdentity, args: CommandArgs<N>, response?: CommandResponse) => Promise<CommandResult<N>>;
};

/** A command as a transport received it: an id, any name, unvalidated arguments. */
export interface IncomingCommand {
  readonly id: string;
  readonly name: string;
  readonly args: unknown;
}

/** The dispatcher's answer to one command, for its sender only. */
export type CommandAnswer = AckEnvelope | RejectedEnvelope;

export interface CommandDispatcherDeps {
  readonly handlers: CommandHandlers;
  /** The state store's current revision, read once the handler has applied the command. */
  readonly currentRev: () => number;
  /** Where command, ack and rejection events go; none are emitted without it. */
  readonly emit?: EventSink;
  /** How many (surface, command) outcomes to remember; defaults to {@link DEFAULT_REMEMBERED_COMMANDS}. */
  readonly rememberCommands?: number;
}

/** Each command's argument schema, typed per name so a generic name keeps its own types. */
type ArgsSchemas = { readonly [N in CommandName]: z.ZodType<CommandArgs<N>> };
const ARGS_SCHEMAS: ArgsSchemas = commandArgsSchemas;

export class CommandDispatcher {
  readonly #handlers: CommandHandlers;
  readonly #currentRev: () => number;
  readonly #emit: EventSink | undefined;
  readonly #limit: number;
  /** Outcomes by (surface id, command id), oldest first. */
  readonly #outcomes = new Map<string, Promise<CommandAnswer>>();

  constructor(deps: CommandDispatcherDeps) {
    this.#handlers = deps.handlers;
    this.#currentRev = deps.currentRev;
    this.#emit = deps.emit;
    this.#limit = Math.max(1, deps.rememberCommands ?? DEFAULT_REMEMBERED_COMMANDS);
  }

  /**
   * Runs `command` from `surface`, received over `transport`, unless the same command was seen
   * before; resolves to the answer for its sender. Only the first dispatch supplies the response
   * lifetime for handlers that need it. Never rejects.
   */
  dispatch(surface: SurfaceIdentity, command: IncomingCommand, transport: CommandTransport, response?: CommandResponse): Promise<CommandAnswer> {
    // JSON of a two-string array cannot collide the way joined text could ("a:b" + "c" vs "a" + "b:c").
    const key = JSON.stringify([surface.id, command.id]);
    const known = this.#outcomes.get(key);
    if (known !== undefined) return known;
    const outcome = this.#run(surface, command, transport, response);
    // The original writer needs the SDP immediately. A replay can only use it once the
    // original connection has written it, even if the replay arrived during that write.
    const replay = command.name === "call.start" && response !== undefined
      ? Promise.race([
        outcome.then((answer) => answer.type === "rejected" ? answer : response.written.then((written) =>
          written ? answer : lostSetupAnswer(command.id))),
        response.written.then((written) => written ? outcome : lostSetupAnswer(command.id)),
      ])
      : outcome;
    this.#outcomes.set(key, replay);
    while (this.#outcomes.size > this.#limit) {
      const oldest = this.#outcomes.keys().next();
      if (oldest.done === true) break;
      this.#outcomes.delete(oldest.value);
    }
    return outcome;
  }

  async #run(surface: SurfaceIdentity, command: IncomingCommand, transport: CommandTransport, response?: CommandResponse): Promise<CommandAnswer> {
    const ids = { surface: surface.id, command: command.id };
    const started = Date.now();
    // The exception to the two lines every command leaves: see SELF_RECORDING_COMMANDS.
    const selfRecording = (SELF_RECORDING_COMMANDS as readonly string[]).includes(command.name);
    if (!selfRecording) {
      this.#emit?.({
        level: "info",
        src: "surface",
        kind: "surface.command",
        msg: `${surface.role} ${surface.host} sent ${command.name}`,
        ids,
        data: { name: command.name },
      });
    }
    const answer = await this.#answer(surface, command, transport, response);
    const durMs = Date.now() - started;
    if (answer.type === "ack") {
      if (!selfRecording) {
        this.#emit?.({
          level: "info",
          src: "surface",
          kind: "surface.ack",
          msg: `${command.name} applied at rev ${String(answer.rev)}`,
          ids,
          data: { name: command.name, rev: answer.rev },
          durMs,
        });
      }
    } else {
      this.#emit?.({
        level: answer.reason === "failed" ? "error" : "warn",
        src: "surface",
        kind: "surface.rejected",
        msg: `${command.name} rejected: ${answer.reason}`,
        ids,
        data: { name: command.name, reason: answer.reason, ...(refusalCauses.has(answer) ? { cause: refusalCauses.get(answer) } : {}) },
        durMs,
      });
    }
    return answer;
  }

  async #answer(surface: SurfaceIdentity, command: IncomingCommand, transport: CommandTransport, response?: CommandResponse): Promise<CommandAnswer> {
    const { id, name } = command;
    if (!isCommandName(name)) return rejected(id, "unknown-command", `There is no command named "${name}".`);
    if (!SURFACE_ALLOW_LIST[surface.role].includes(name)) {
      return rejected(id, "not-allowed", `A ${surface.role} surface may not send ${name}.`);
    }
    if (transport === "stored" && SECRET_RESULT_COMMANDS.includes(name)) {
      return rejected(id, "not-allowed", `${name} answers with a secret, so it needs a connection transport.`);
    }
    return this.#apply(surface, id, name, command.args, response);
  }

  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- N ties one command's schema, handler and result together inside the body (correlated union, TypeScript #47109)
  async #apply<N extends CommandName>(
    surface: SurfaceIdentity,
    commandId: string,
    name: N,
    rawArgs: unknown,
    response?: CommandResponse,
  ): Promise<CommandAnswer> {
    const parsed = ARGS_SCHEMAS[name].safeParse(rawArgs);
    if (!parsed.success) return rejected(commandId, "invalid-args", z.prettifyError(parsed.error));
    const handler: CommandHandlers[N] = this.#handlers[name];
    let result: CommandResult<N>;
    try {
      result = await handler(surface, parsed.data, response);
    } catch (error) {
      if (error instanceof CommandRefusal) {
        const answer = rejected(commandId, error.reason, error.message);
        if (error.causeCode !== undefined) refusalCauses.set(answer, error.causeCode);
        return answer;
      }
      return rejected(commandId, "failed", errorMessage(error));
    }
    const rev = this.#currentRev();
    return result === undefined ? { type: "ack", commandId, rev } : { type: "ack", commandId, rev, result };
  }
}

function rejected(commandId: string, reason: RejectReason, message: string): RejectedEnvelope {
  return { type: "rejected", commandId, reason, message };
}

/** Retires the old holder's exchange while the replacement keeps the setup. */
export function supersededSetupAnswer(commandId: string): RejectedEnvelope {
  return rejected(commandId, "superseded", "Another connection took over this call setup.");
}

/** The refusal sent to a page whose unwritten SDP answer was abandoned or voided. */
export function lostSetupAnswer(commandId: string): RejectedEnvelope {
  return rejected(commandId, "not-allowed-now", PAGE_LOST_SETUP_MESSAGE);
}
