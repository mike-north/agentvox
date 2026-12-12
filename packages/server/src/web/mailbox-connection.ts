/**
 * The phone's connection to the bridge during a remote call, through the mailbox: the same shape
 * as the laptop page's {@link BridgeConnection} (`start`, `stop`, `send`, confirmed state, link
 * health), over the two sealed call-time objects instead of a socket (see `mailbox/call-objects.ts`).
 * It runs on the call's own channel ({@link CallRoutes}), which only the phone whose offer the
 * bridge accepted received, inside its claimant answer; nothing in the link reaches it.
 *
 * It follows confirmed state exactly as the socket does: it polls the bridge's sealed
 * `{ run, rev, state, acks }`; the first state always counts and after that only a newer `rev`;
 * a different `run` means the bridge restarted, and every command issued under the old run settles
 * as `bridge-restarted`. The link reads `connecting` until the first state, `open` while the
 * object keeps changing (each bridge write, heartbeats included, seals with a fresh nonce), and
 * `lost` once no fresh publication has arrived for {@link STATUS_STALE_MS}. The freshness timer
 * expires even between reads and aborts any read in flight. Recovery reads have their own deadline.
 *
 * Commands become the phone's desired state, never commands in the bucket: `call.setMuted` sets
 * `muted`, `call.reportMicrophone` sets `microphoneLost` and `call.hangUp` sets `call: "ended"` in
 * the one `{ seq, muted, call, microphoneLost }` object, which
 * is rewritten whole with a rising `seq` on every change, so the newest write carries everything
 * the phone has said (a mute and then a hang-up before any poll are both in it). A command
 * settles from the first ack whose `seq` covers the write that carried it: rejected when that ack
 * holds a rejection of the command, applied at the ack's `rev` otherwise (the object may have
 * changed nothing). A write the mailbox refused settles what only it carried as `failed`; the
 * caller (`MuteControl`) retries. Once the object shows the run's call `idle`, the bridge reads no
 * more of the phone's desired state, so a statement no ack covers, and any made after, ends at
 * once: a hang-up applies, anything else settles `not-allowed-now` (see `#endForOverCall`).
 * Commands the object cannot say (`remoteLink.mint`, `conversation.end`, …) settle `not-allowed`
 * at once, without touching the network.
 *
 * When media closes before the next poll, `finish` keeps a read-only follower long enough to
 * reconcile the independent media-plane observation with the bridge's final ending. It stops
 * within the existing staleness budget, aborts a stalled status read, and returns null rather than
 * treating stale/live or unreadable state as an intentional end. It never replays a command.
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
import type { CallRoutes } from "../mailbox/link.js";
import type { CommandOutcome, LinkState } from "./bridge-connection.js";

/** Interval between GETs of the bridge's object. */
export const STATUS_POLL_MS = 3000;

/**
 * How long the bridge's object may go unchanged before the link reads lost: three of the bridge's
 * 5 s heartbeats, so one slow write or missed poll does not flap the link.
 */
export const STATUS_STALE_MS = 15_000;

export interface MailboxConnectionOptions {
  /** The accepted call's channel: its call-time URLs and the call key that seals both objects. */
  readonly call: CallRoutes;
  /** A confirmed state to render: the first, then each newer revision or a new run. */
  readonly onState: (state: BridgeState, rev: number, run: string) => void;
  /** The link changed; called only on a change. */
  readonly onLink: (link: LinkState) => void;
  readonly fetchFn?: typeof fetch;
  /** The continuation owner sees every fresh publication, even at an unchanged revision. */
  readonly onPublication?: (state: MailboxState) => void;
  /** Reload preserves the desired-state counter, including an unacknowledged write. */
  readonly nextSeq?: () => number;
  /** Runs `fn` after `ms`; returns a cancel. Defaults to `setTimeout`. */
  readonly setTimer?: (fn: () => void, ms: number) => () => void;
}

/** One bounded attempt to learn why this call ended after its media has already stopped. */
interface FinalStateRead {
  readonly run: string | null;
  readonly resolve: (state: BridgeState | null) => void;
  cancelDeadline: () => void;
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
  #started = false;
  #stopped = false;
  #cancelPoll: (() => void) | null = null;
  #cancelStaleness: (() => void) | null = null;
  /** The poll in flight (or the last one), so polls never overlap. */
  #polling: Promise<void> = Promise.resolve();
  /** A requested final read reuses an active poll rather than overlapping it. */
  #pollInFlight = false;
  /** The status read in flight; each poll owns a fresh controller so an aborted read is recoverable. */
  #statusAbort: AbortController | null = null;
  /** The newest authenticated object accepted by this follower's run/revision rules. */
  #latest: MailboxState | null = null;
  #finalRead: FinalStateRead | null = null;
  #finalPromise: Promise<BridgeState | null> | null = null;
  /** Desired-state writes, one at a time in order, so the object ends up holding the newest. */
  #writes: Promise<void> = Promise.resolve();
  #run: string | null = null;
  #rev = -1;
  #greeted = false;
  /** Whether an accepted object of the current run has shown the call up (not `idle`). */
  #callWasUp = false;
  #link: LinkState | null = null;
  /** The last sealed publication that advanced or refreshed the current state. */
  #lastBody: Uint8Array | null = null;
  /** What the phone states; `#seq` numbers the latest write of it. */
  #desired: Omit<DesiredState, "seq"> = { muted: false, call: "up", microphoneLost: false };
  #seq = 0;
  /** The highest `seq` whose write the mailbox accepted. */
  #landedSeq = 0;
  #pending: PendingStatement[] = [];
  #statusUrl: string;
  #controlUrl: string;
  #routesRevision = 0;
  #acknowledgedRoutes = 0;

  constructor(opts: MailboxConnectionOptions) {
    this.#opts = opts;
    this.#fetch = opts.fetchFn ?? ((input, init) => fetch(input, init));
    this.#setTimer = opts.setTimer ?? defaultSetTimer;
    this.#statusUrl = opts.call.statusGetUrl;
    this.#controlUrl = opts.call.controlPutUrl;
    this.#routesRevision = opts.call.rejoin?.routes.revision ?? 0;
  }

  /** Starts polling the bridge's object; it keeps polling until {@link stop}. */
  start(): void {
    if (this.#started || this.#stopped) return;
    this.#started = true;
    this.#armStaleness();
    this.#setLink("connecting");
    this.#pollNow();
  }

  /** Stops polling for good. Commands still pending never settle. */
  stop(): void {
    this.#stopped = true;
    this.#cancelPoll?.();
    this.#cancelPoll = null;
    this.#cancelStaleness?.();
    this.#cancelStaleness = null;
    this.#statusAbort?.abort();
    this.#statusAbort = null;
    const finalRead = this.#finalRead;
    this.#finalRead = null;
    finalRead?.cancelDeadline();
    finalRead?.resolve(null);
  }

  /**
   * Reads the bridge's final state after local media ends. An idle state or intentional ending
   * in the same run is authoritative; stale/live, unreadable or unavailable state is not. The
   * whole read, including an unresponsive GET, is bounded by the existing status staleness window.
   * Idempotent, read-only, and stops the follower on either outcome.
   */
  finish(): Promise<BridgeState | null> {
    if (this.#finalPromise !== null) return this.#finalPromise;
    if (this.#stopped) return Promise.resolve(null);
    this.#finalPromise = new Promise((resolve) => {
      const finalRead: FinalStateRead = { run: this.#run, resolve, cancelDeadline: () => undefined };
      this.#finalRead = finalRead;
      finalRead.cancelDeadline = this.#setTimer(() => { this.#completeFinal(null); }, STATUS_STALE_MS);
    });
    if (!this.#finishFromLatest()) {
      this.#cancelPoll?.();
      this.#cancelPoll = null;
      this.#pollNow();
    }
    return this.#finalPromise;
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
    else if (name === "call.reportMicrophone") {
      this.#desired = { ...this.#desired, microphoneLost: (args as CommandArgs<"call.reportMicrophone">).lost };
    } else this.#desired = { ...this.#desired, call: "ended" };
    if (this.#callIsOver() && this.#latest !== null) {
      // The call is already over and its final object read: no ack can come, and nothing reads a write.
      const rev = this.#latest.rev;
      return new Promise<CommandOutcome<N>>((resolve) => {
        this.#endForOverCall(
          {
            name,
            applied: (r) => {
              resolve({ ok: true, rev: r, result: undefined as CommandResult<N> });
            },
            failed: (reason, message) => {
              resolve({ ok: false, reason, message });
            },
          },
          rev,
        );
      });
    }
    const seq = this.#nextSeq();
    const written: DesiredState = { ...this.#desired, seq };
    const outcome = new Promise<CommandOutcome<N>>((resolve) => {
      this.#pending.push({
        name,
        seq,
        run: this.#run,
        // No command the object can say returns anything, so the result is `undefined`.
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
    const { call } = this.#opts;
    let landed = false;
    try {
      const body = await sealDesiredState(call.callKey, call.id, {
        ...desired,
        ...(this.#routesRevision === 0 ? {} : { routesRevision: this.#routesRevision }),
      });
      const res = await this.#fetch(this.#controlUrl, {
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

  /** The counter orders declarations across both media replacement and a page reload. */
  #nextSeq(): number {
    this.#seq = this.#opts.nextSeq?.() ?? this.#seq + 1;
    return this.#seq;
  }

  #pollNow(): void {
    if (this.#stopped || this.#pollInFlight) return;
    this.#pollInFlight = true;
    this.#polling = this.#polling
      .then(() => this.#tick())
      .finally(() => { this.#pollInFlight = false; })
      .then(() => {
        if (!this.#stopped) this.#cancelPoll = this.#setTimer(() => {
          this.#cancelPoll = null;
          this.#pollNow();
        }, STATUS_POLL_MS);
      });
  }

  #armStaleness(): void {
    this.#cancelStaleness?.();
    this.#cancelStaleness = this.#setTimer(() => {
      this.#cancelStaleness = null;
      this.#statusAbort?.abort();
      if (!this.#isStopped()) this.#setLink("lost");
    }, STATUS_STALE_MS);
  }

  async #tick(): Promise<void> {
    if (this.#isStopped()) return;
    const { call } = this.#opts;
    const statusAbort = new AbortController();
    this.#statusAbort = statusAbort;
    const { signal } = statusAbort;
    // Once stale, give each recovery read a fresh budget.
    const cancelDeadline = this.#cancelStaleness === null
      ? this.#setTimer(() => { statusAbort.abort(); }, STATUS_STALE_MS)
      : undefined;
    const aborted = new Promise<null>((resolve) => {
      signal.addEventListener("abort", () => { resolve(null); }, { once: true });
    });
    const bytes = await Promise.race([this.#readStatus(signal), aborted]);
    cancelDeadline?.();
    if (this.#statusAbort === statusAbort) this.#statusAbort = null;
    if (bytes === null || signal.aborted || this.#isStopped()) return;
    const body = new Uint8Array(bytes);
    if (sameBytes(this.#lastBody, body)) return;
    const object = await openMailboxState(call.callKey, call.id, body).catch(() => null);
    if (object === null || this.#isStopped()) return;
    // Heartbeats may keep the current revision, but an older revision cannot refresh it.
    const fresh = object.run !== this.#run || object.rev >= this.#rev;
    if (fresh) {
      this.#lastBody = body;
      this.#armStaleness();
      this.#opts.onPublication?.(object);
      const routes = object.routes;
      if (routes !== undefined && routes.revision > this.#routesRevision) {
        this.#routesRevision = routes.revision;
        this.#statusUrl = routes.status;
        this.#controlUrl = routes.control;
      }
      // A landed declaration is durable in the desired-state slot until the bridge reads it.
      if (this.#routesRevision > this.#acknowledgedRoutes && object.state.call.phase === "live") {
        if (this.#seq === 0) this.#desired = { ...this.#desired, muted: object.state.muted };
        const declaration: DesiredState = { ...this.#desired, seq: this.#nextSeq() };
        this.#acknowledgedRoutes = this.#routesRevision;
        this.#writes = this.#writes.then(async () => {
          await this.#write(declaration);
          if (this.#landedSeq < declaration.seq) this.#acknowledgedRoutes = 0;
        });
      }
    }
    this.#onObject(object);
    if (fresh && !this.#isStopped()) this.#setLink("open");
  }

  /** Reads one complete status response; transport failures and unreadable bodies are no state. */
  async #readStatus(signal: AbortSignal): Promise<ArrayBuffer | null> {
    try {
      const res = await this.#fetch(this.#statusUrl, { cache: "no-store", signal });
      return res.ok ? await res.arrayBuffer() : null;
    } catch {
      return null;
    }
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
      if (newRun) this.#callWasUp = false;
      if (object.state.call.phase !== "idle") this.#callWasUp = true;
      this.#run = object.run;
      this.#rev = object.rev;
      this.#latest = object;
      this.#opts.onState(object.state, object.rev, object.run);
    }
    this.#settleFrom(object);
    this.#endUnansweredForOverCall();
    this.#finishFromLatest();
  }

  /** A newer run cannot testify about this call; only an accepted terminal state in its run can. */
  #finishFromLatest(): boolean {
    const finalRead = this.#finalRead;
    const object = this.#latest;
    if (finalRead === null || object === null) return false;
    if (finalRead.run !== null && finalRead.run !== object.run) {
      this.#completeFinal(null);
      return true;
    }
    if (object.state.call.phase !== "idle" && object.state.call.phase !== "ending") return false;
    this.#completeFinal(object.state);
    return true;
  }

  /** Settles the bounded read independently of a network operation that may never complete. */
  #completeFinal(state: BridgeState | null): void {
    const finalRead = this.#finalRead;
    if (finalRead === null) return;
    this.#finalRead = null;
    finalRead.cancelDeadline();
    this.stop();
    finalRead.resolve(state);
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

  /**
   * Whether the newest accepted object shows this run's call over for good: an earlier accepted
   * object of the run showed it up, and now it reads `idle`. An `idle` object before the call was
   * ever up is a setup window, not an ending. `idle` is the final state: the service writes it from
   * the same synchronous turn in which `noteCallEnded` stops its read of the phone's desired state,
   * so nothing it says can be read after that. `ending` is not final, since the bridge still reads
   * and answers the phone's statements while a hang-up waits for the session to close.
   */
  #callIsOver(): boolean {
    const latest = this.#latest;
    return this.#callWasUp && latest !== null && latest.run === this.#run && latest.state.call.phase === "idle";
  }

  /**
   * How a statement ends when the call is over and no ack will cover it. A hang-up has what it
   * asked for, so it applies at the final revision. A mute or a microphone report has nothing left
   * to act on; it is refused `not-allowed-now`, which `REJECT_REASONS` defines as allowed but not
   * in the bridge's current state. It is the phone's own conclusion from the final state, not an
   * answer the bridge gave. The mute control stops on it and shows the bridge's mute; the
   * microphone report stops (it retries only after `failed`); a hang-up's outcome is not read.
   */
  #endForOverCall(p: Pick<PendingStatement, "name" | "applied" | "failed">, rev: number): void {
    if (p.name === "call.hangUp") p.applied(rev);
    else p.failed("not-allowed-now", "The call is over, so it can no longer take this.");
  }

  /** Ends every statement of this run that no ack covers, once the call is over. */
  #endUnansweredForOverCall(): void {
    if (!this.#callIsOver() || this.#latest === null) return;
    const { rev, run } = this.#latest;
    const unanswerable = this.#pending.filter((p) => p.run === run);
    this.#pending = this.#pending.filter((p) => p.run !== run);
    for (const p of unanswerable) this.#endForOverCall(p, rev);
  }

  /** Settles every command issued under a run other than `run`; the new bridge never saw it. */
  #dropStatementsNotFor(run: string): void {
    const dropped = this.#pending.filter((p) => p.run !== null && p.run !== run);
    this.#pending = this.#pending.filter((p) => p.run === null || p.run === run);
    for (const p of dropped) p.failed("bridge-restarted", "Agent Vox restarted on your laptop before it answered.");
  }

  #setLink(link: LinkState): void {
    if (link === this.#link) return;
    this.#link = link;
    this.#opts.onLink(link);
  }
}
