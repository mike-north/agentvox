/**
 * The polling surface transport: a surface that cannot hold a connection (a band's
 * `$.http.fetch`, a mod's timer) reads the bridge with `GET /api/surface/snapshot` and sends its
 * commands to `POST /api/surface/commands` with `answer: "poll"`. Each request is answered at
 * once; there is no long polling.
 *
 * A poll carries two independent cursors, because one cannot stand for the other:
 *  - `since` is the state revision the caller holds. The state is left out only when the caller
 *    names this bridge run and `since` equals the current revision; otherwise (first poll, a
 *    different run, a revision from the future) the full state for the caller's role is sent;
 *  - `seen` is the highest answer sequence the caller has processed. An ack can be a no-op at the
 *    revision the caller already holds and a rejection has no revision at all, so a revision
 *    cannot say whether an answer was received. Answers stay queued until `seen` reaches them, so
 *    a lost response loses nothing. `seen` counts only within the run the caller names.
 *
 * Answers are the dispatcher's `ack` and `rejected` envelopes, unchanged, wrapped as
 * `{ seq, envelope }`. The sequence is per surface and per bridge run. The queue is bounded
 * globally and evicts the oldest answer first; a caller that retries the command id of an evicted
 * answer gets the dispatcher's identical remembered outcome under a fresh sequence. Entries are
 * keyed by (surface id, command id), so retrying a command whose answer is still queued adds
 * nothing.
 *
 * Commands dispatch as `stored`, so a secret-result command (`call.start`, `remoteLink.mint`)
 * is queued as a `not-allowed` rejection and its result never reaches the queue. Events are not
 * polled: state alone is enough to render.
 *
 * A `control` surface polling through the private listener that names its own session in the
 * `x-agentvox-session-id` header also receives, once, any say notices the bridge is holding for
 * that session (`notices`, see `say-notice-handoff.ts`). They are a transient display hand-off,
 * not state and not an answer: they carry no sequence, are never redelivered, and go to no other
 * role or session. The session id selects attributed notices but does not authorize a TCP caller
 * to read or consume them. A caller that sends no such header (an older plugin) sees the answer
 * exactly as before.
 *
 * A private-listener poll that names a session is therefore not idempotent: answering it removes
 * what it hands over. Anything added around the snapshot route later (response caching,
 * conditional responses, coalescing concurrent polls, retry wrappers) must vary on that header
 * and must never replay or share such an answer.
 *
 * It does not decide who may send what (the dispatcher's allow list) or what a role may see
 * (`surface-visibility.ts`).
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Transports")
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Task 20; "Where the plan cannot follow the design", items 10 and 11)
 */
import {
  SURFACE_ROLES,
  surfaceIdentitySchema,
  type AckEnvelope,
  type BridgeState,
  type RejectedEnvelope,
  type SayNotice,
  type SurfaceIdentity,
} from "@agtvox/contracts";
import { z } from "zod";
import type { CommandDispatcher, IncomingCommand } from "../bridge/commands.js";
import type { BridgeStateStore } from "../bridge/state-store.js";
import type { Router } from "./router.js";
import { sendJson } from "./router.js";
import { visibleState, type StateExtensions } from "./surface-visibility.js";

/** Where a surface polls for state and answers. */
export const SURFACE_SNAPSHOT_PATH = "/api/surface/snapshot";

/** How many unseen answers the queue keeps across all surfaces, by default. */
export const DEFAULT_MAX_PENDING_ANSWERS = 1024;

/** One command's answer, numbered so a poll can say it has processed it. */
export interface PollingAnswer {
  /** Position in the sending surface's answers for this bridge run; the first is 1. */
  readonly seq: number;
  readonly envelope: AckEnvelope | RejectedEnvelope;
}

/** What a poll returns. */
export interface PollingSnapshot {
  readonly run: string;
  readonly rev: number;
  /** The state for the caller's role; absent when the caller already holds this run's `rev`. */
  readonly state?: BridgeState;
  /** Every answer for this surface above the caller's `seen`, oldest first. */
  readonly answers: readonly PollingAnswer[];
  /** Transient say hand-offs for the caller's own session; present only when there are any. */
  readonly notices?: readonly SayNotice[];
}

export interface SurfacePollingDeps {
  readonly store: BridgeStateStore;
  readonly dispatch: CommandDispatcher["dispatch"];
  /** The global bound on queued answers; defaults to {@link DEFAULT_MAX_PENDING_ANSWERS}. */
  readonly maxPendingAnswers?: number;
  /** Where a bound session's plugin collects its say notices; absent means none are offered. */
  readonly notices?: { take(sessionId: string): readonly SayNotice[] };
}

/** The header naming the caller's own session, which a plugin sends over the private listener. */
export const SESSION_ID_HEADER = "x-agentvox-session-id";

/** The poll header (`1`) by which a client asks for the call's last unexpected end in state. */
export const CALL_DROP_HEADER = "x-agentvox-call-drop";

/**
 * The poll header (`1`) by which a client asks for the public number of the call's reply token in
 * state (`call.tokenGeneration`): the bound session's plugin, which hands each new token over.
 */
export const TOKEN_GENERATION_HEADER = "x-agentvox-token-generation";
/** Opts a polling client into the retained phone call phase and deadline. */
export const REJOIN_HEADER = "x-agentvox-rejoin";

/** A non-negative integer given as a query parameter. */
const cursorSchema = z.string().regex(/^\d{1,15}$/, "must be a non-negative integer").transform(Number);

/** The query of a poll: the surface's identity, and the cursors it may omit on its first poll. */
const pollQuerySchema = z.strictObject({
  host: surfaceIdentitySchema.shape.host,
  role: z.enum(SURFACE_ROLES),
  surfaceId: surfaceIdentitySchema.shape.id,
  run: z.string().min(1).max(128).exactOptional(),
  since: cursorSchema.exactOptional(),
  seen: cursorSchema.exactOptional(),
});

/** A queued answer with whom it belongs to. */
interface QueuedAnswer extends PollingAnswer {
  readonly surfaceId: string;
}

export class SurfacePolling {
  readonly #store: BridgeStateStore;
  readonly #dispatch: CommandDispatcher["dispatch"];
  readonly #limit: number;
  readonly #notices: SurfacePollingDeps["notices"];
  /** Queued answers by JSON `[surface id, command id]`, oldest first. */
  readonly #answers = new Map<string, QueuedAnswer>();
  /** The last sequence handed to each surface. */
  readonly #lastSeq = new Map<string, number>();

  constructor(deps: SurfacePollingDeps) {
    this.#store = deps.store;
    this.#dispatch = deps.dispatch;
    this.#limit = Math.max(1, deps.maxPendingAnswers ?? DEFAULT_MAX_PENDING_ANSWERS);
    this.#notices = deps.notices;
  }

  /** Mounts `GET` {@link SURFACE_SNAPSHOT_PATH} on `router`, behind its Host and Origin guards. */
  registerSnapshot(router: Router): void {
    router.on("GET", SURFACE_SNAPSHOT_PATH, (req, res, ctx) => {
      const query = pollQuerySchema.safeParse(Object.fromEntries(ctx.url.searchParams));
      if (!query.success) {
        sendJson(res, 400, { error: `invalid poll: ${z.prettifyError(query.error)}` });
        return;
      }
      const { host, role, surfaceId, run, since, seen } = query.data;
      // Older bridges ignore these headers; a query extension would fail their strict poll parser.
      const snapshot = this.#snapshot({ host, role, id: surfaceId }, run, since, seen, {
        callDrop: req.headers[CALL_DROP_HEADER] === "1",
        tokenGeneration: req.headers[TOKEN_GENERATION_HEADER] === "1",
        rejoin: req.headers[REJOIN_HEADER] === "1",
      });
      const session = req.headers[SESSION_ID_HEADER];
      const notices = ctx.listener === "socket" && role === "control" && typeof session === "string"
        ? (this.#notices?.take(session) ?? [])
        : [];
      sendJson(res, 200, notices.length === 0 ? snapshot : { ...snapshot, notices });
    });
  }

  /**
   * Runs `command` from `surface` as a `stored` command and queues its answer for the surface's
   * next poll. Resolves once the answer is queued; never rejects (the dispatcher never does).
   */
  async dispatch(surface: SurfaceIdentity, command: IncomingCommand): Promise<void> {
    const key = JSON.stringify([surface.id, command.id]);
    if (this.#answers.has(key)) return;
    const envelope = await this.#dispatch(surface, command, "stored");
    // A concurrent retry may have queued it while the dispatcher ran.
    if (this.#answers.has(key)) return;
    const seq = (this.#lastSeq.get(surface.id) ?? 0) + 1;
    this.#lastSeq.set(surface.id, seq);
    this.#answers.set(key, { seq, envelope, surfaceId: surface.id });
    while (this.#answers.size > this.#limit) {
      const oldest = this.#answers.keys().next();
      if (oldest.done === true) break;
      this.#answers.delete(oldest.value);
    }
  }

  #snapshot(
    surface: SurfaceIdentity,
    run: string | undefined,
    since: number | undefined,
    seen: number | undefined,
    extensions: StateExtensions,
  ): PollingSnapshot {
    const store = this.#store;
    const sameRun = run === store.run;
    if (sameRun && seen !== undefined) this.#dropSeen(surface.id, seen);
    const answers = [...this.#answers.values()]
      .filter((a) => a.surfaceId === surface.id)
      .map(({ seq, envelope }) => ({ seq, envelope }));
    const base = { run: store.run, rev: store.rev, answers };
    if (sameRun && since === store.rev) return base;
    return { ...base, state: visibleState(store.state, surface.role, extensions) };
  }

  /** Forgets the surface's answers up to `seen`: the caller has processed them. */
  #dropSeen(surfaceId: string, seen: number): void {
    for (const [key, answer] of this.#answers) {
      if (answer.surfaceId === surfaceId && answer.seq <= seen) this.#answers.delete(key);
    }
  }
}
