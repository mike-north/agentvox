/**
 * The phone's connection to the bridge during a remote call, through the mailbox: the same shape
 * as the laptop page's {@link BridgeConnection} (`start`, `stop`, `send`, confirmed state, link
 * health), over the two sealed call-time objects instead of a socket (see `mailbox/call-objects.ts`).
 *
 * It follows confirmed state exactly as the socket does: it polls the bridge's sealed
 * `{ run, rev, state, acks }`; the first state always counts and after that only a newer `rev`;
 * a different `run` means the bridge restarted, and every command issued under the old run settles
 * as `bridge-restarted`. The link reads `connecting` until the first state, `open` while the
 * object keeps changing (each bridge write, heartbeats included, seals with a fresh nonce), and
 * `lost` once it has not changed for {@link STATUS_STALE_MS}.
 *
 * Commands become the phone's desired state, never commands in the bucket: `call.setMuted` sets
 * `muted` and `call.hangUp` sets `call: "ended"` in the one `{ seq, muted, call }` object, which
 * is rewritten whole with a rising `seq` on every change, so the newest write carries everything
 * the phone has said (a mute and then a hang-up before any poll are both in it). A command
 * settles from the first ack whose `seq` covers the write that carried it: rejected when that ack
 * holds a rejection of the command, applied at the ack's `rev` otherwise (the object may have
 * changed nothing). A write the mailbox refused settles what only it carried as `failed`; the
 * caller (`MuteControl`) retries. Commands the object cannot say (`remoteLink.mint`,
 * `conversation.end`, …) settle `not-allowed` at once, without touching the network.
 *
 * DOM-free, with `fetch` and timers injected, so its rules are unit tested.
 *
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md ("Step 5: the phone on the mailbox transport")
 * @see ./bridge-connection.ts
 */
import type { BridgeState, CommandArgs, CommandName, CommandResult, RejectReason } from "@agtvox/contracts";
import {
  DESIRED_STATE_COMMANDS,
  openMailboxState,
  sealDesiredState,
  type DesiredState,
  type DesiredStateCommand,
  type MailboxState,
} from "../mailbox/call-objects.js";
import type { MailboxLink } from "../mailbox/link.js";
import type { CommandOutcome, LinkState } from "./bridge-connection.js";

/** Interval between GETs of the bridge's object. */
export const STATUS_POLL_MS = 3000;

/**
 * How long the bridge's object may go unchanged before the link reads lost: three of the bridge's
 * 5 s heartbeats, so one slow write or missed poll does not flap the link.
 */
export const STATUS_STALE_MS = 15_000;

/** A remote link whose page copy carries the call-time URLs. */
export type MailboxCallLink = MailboxLink & { readonly statusGetUrl: string; readonly controlPutUrl: string };

export interface MailboxConnectionOptions {
  readonly link: MailboxCallLink;
  /** A confirmed state to render: the first, then each newer revision or a new run. */
  readonly onState: (state: BridgeState, rev: number, run: string) => void;
  /** The link changed; called only on a change. */
  readonly onLink: (link: LinkState) => void;
  readonly fetchFn?: typeof fetch;
  /** Runs `fn` after `ms`; returns a cancel. Defaults to `setTimeout`. */
  readonly setTimer?: (fn: () => void, ms: number) => () => void;
  /** Clock in ms for the staleness window. Defaults to `Date.now`. */
  readonly now?: () => number;
}

/** A command carried by the desired-state write with `seq`, until an ack covers it. */
interface PendingStatement {
  readonly name: DesiredStateCommand;
  readonly seq: number;
  /** The bridge run it was issued under (the last one known); null if none was known yet. */
  readonly run: string | null;
  readonly applied: (rev: number) => void;
  readonly failed: (reason: RejectReason | "bridge-restarted", message: string) => void;
}

function defaultSetTimer(fn: () => void, ms: number): () => void {
  const handle = setTimeout(fn, ms);
  return () => {
    clearTimeout(handle);
  };
}

function sameBytes(a: Uint8Array | null, b: Uint8Array): boolean {
  if (a?.length !== b.length) return false;
  return a.every((byte, i) => byte === b[i]);
}

function isDesiredStateCommand(name: CommandName): name is DesiredStateCommand {
  return (DESIRED_STATE_COMMANDS as readonly CommandName[]).includes(name);
}

/** The phone's connection to the bridge through the mailbox; see the module comment. */
export class MailboxConnection {
  readonly #opts: MailboxConnectionOptions;
  readonly #fetch: typeof fetch;
  readonly #setTimer: (fn: () => void, ms: number) => () => void;
  readonly #now: () => number;
  #started = false;
  #stopped = false;
  #cancelPoll: (() => void) | null = null;
  /** The poll in flight (or the last one), so polls never overlap. */
  #polling: Promise<void> = Promise.resolve();
  /** Desired-state writes, one at a time in order, so the object ends up holding the newest. */
  #writes: Promise<void> = Promise.resolve();
  #run: string | null = null;
  #rev = -1;
  #greeted = false;
  #link: LinkState | null = null;
  /** The last sealed body read that opened, and when a different one was last read. */
  #lastBody: Uint8Array | null = null;
  #changedAt = 0;
  /** What the phone states; `#seq` numbers the latest write of it. */
  #desired: Omit<DesiredState, "seq"> = { muted: false, call: "up" };
  #seq = 0;
  /** The highest `seq` whose write the mailbox accepted. */
  #landedSeq = 0;
  #pending: PendingStatement[] = [];

  constructor(opts: MailboxConnectionOptions) {
    this.#opts = opts;
    this.#fetch = opts.fetchFn ?? ((input, init) => fetch(input, init));
    this.#setTimer = opts.setTimer ?? defaultSetTimer;
    this.#now = opts.now ?? Date.now;
  }

  /** Starts polling the bridge's object; it keeps polling until {@link stop}. */
  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#changedAt = this.#now();
    this.#setLink("connecting");
    this.#pollNow();
  }

  /** Stops polling for good. Commands still pending never settle. */
  stop(): void {
    this.#stopped = true;
    this.#cancelPoll?.();
    this.#cancelPoll = null;
  }

  /** Resolves once the poll and the writes in flight have been handled. */
  async settled(): Promise<void> {
    await Promise.all([this.#polling, this.#writes]);
  }

  /** States what `command` asks for in the desired-state object and resolves with how it ended. */
  send<N extends CommandName>(name: N, args: CommandArgs<N>): Promise<CommandOutcome<N>> {
    if (!isDesiredStateCommand(name)) {
      return Promise.resolve({ ok: false, reason: "not-allowed", message: `The phone cannot send ${name} through the mailbox.` });
    }
    if (name === "call.setMuted") this.#desired = { ...this.#desired, muted: (args as CommandArgs<"call.setMuted">).muted };
    else this.#desired = { ...this.#desired, call: "ended" };
    this.#seq += 1;
    const seq = this.#seq;
    const written: DesiredState = { seq, ...this.#desired };
    const outcome = new Promise<CommandOutcome<N>>((resolve) => {
      this.#pending.push({
        name,
        seq,
        run: this.#run,
        // `call.setMuted` and `call.hangUp` return nothing, so their result is `undefined`.
        applied: (rev) => {
          resolve({ ok: true, rev, result: undefined as CommandResult<N> });
        },
        failed: (reason, message) => {
          resolve({ ok: false, reason, message });
        },
      });
    });
    this.#writes = this.#writes.then(() => this.#write(written));
    return outcome;
  }

  async #write(desired: DesiredState): Promise<void> {
    const { link } = this.#opts;
    let landed = false;
    try {
      const body = await sealDesiredState(link.key, link.id, desired);
      const res = await this.#fetch(link.controlPutUrl, {
        method: "PUT",
        headers: { "content-type": "application/octet-stream" },
        body: body.slice(),
      });
      landed = res.ok;
    } catch {
      landed = false;
    }
    if (landed) {
      this.#landedSeq = Math.max(this.#landedSeq, desired.seq);
      return;
    }
    // A later write, queued behind this one, carries everything this one said.
    if (desired.seq !== this.#seq) return;
    const unlanded = this.#pending.filter((p) => p.seq > this.#landedSeq);
    this.#pending = this.#pending.filter((p) => p.seq <= this.#landedSeq);
    for (const p of unlanded) p.failed("failed", "The phone could not reach the mailbox.");
  }

  #pollNow(): void {
    this.#polling = this.#polling
      .then(() => this.#tick())
      .then(() => {
        if (!this.#stopped) this.#cancelPoll = this.#setTimer(() => {
          this.#cancelPoll = null;
          this.#pollNow();
        }, STATUS_POLL_MS);
      });
  }

  async #tick(): Promise<void> {
    if (this.#isStopped()) return;
    const { link } = this.#opts;
    const res = await this.#fetch(link.statusGetUrl, { cache: "no-store" }).catch(() => null);
    if (this.#isStopped()) return;
    if (res?.ok === true) {
      const body = new Uint8Array(await res.arrayBuffer());
      if (!sameBytes(this.#lastBody, body)) {
        const object = await openMailboxState(link.key, link.id, body).catch(() => null);
        if (object !== null && !this.#isStopped()) {
          this.#lastBody = body;
          this.#changedAt = this.#now();
          this.#onObject(object);
        }
      }
    }
    if (this.#isStopped()) return;
    const stale = this.#now() - this.#changedAt > STATUS_STALE_MS;
    if (stale) this.#setLink("lost");
    else if (this.#greeted) this.#setLink("open");
  }

  /**
   * Whether {@link stop} was called. A method rather than a field read so checks made after an
   * `await` are not narrowed away: `stop` may run while a poll awaits.
   */
  #isStopped(): boolean {
    return this.#stopped;
  }

  #onObject(object: MailboxState): void {
    const newRun = this.#run !== null && object.run !== this.#run;
    if (newRun) this.#dropStatementsNotFor(object.run);
    if (!this.#greeted || newRun || object.rev > this.#rev) {
      this.#greeted = true;
      this.#run = object.run;
      this.#rev = object.rev;
      this.#opts.onState(object.state, object.rev, object.run);
    }
    this.#settleFrom(object);
  }

  /** Settles every pending command that an ack in `object` covers. */
  #settleFrom(object: MailboxState): void {
    const acks = [...object.acks].sort((a, b) => a.seq - b.seq);
    const still: PendingStatement[] = [];
    for (const p of this.#pending) {
      const ack = p.run === null || p.run === object.run ? acks.find((a) => a.seq >= p.seq) : undefined;
      if (ack === undefined) {
        still.push(p);
        continue;
      }
      const answer = ack.outcomes.find((o) => o.name === p.name)?.answer;
      if (answer?.type === "rejected") p.failed(answer.reason, answer.message);
      else p.applied(ack.rev);
    }
    this.#pending = still;
  }

  /** Settles every command issued under a run other than `run`; the new bridge never saw it. */
  #dropStatementsNotFor(run: string): void {
    const dropped = this.#pending.filter((p) => p.run !== null && p.run !== run);
    this.#pending = this.#pending.filter((p) => p.run === null || p.run === run);
    for (const p of dropped) p.failed("bridge-restarted", "The bridge restarted before it answered.");
  }

  #setLink(link: LinkState): void {
    if (link === this.#link) return;
    this.#link = link;
    this.#opts.onLink(link);
  }
}
