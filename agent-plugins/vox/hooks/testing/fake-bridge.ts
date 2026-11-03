/**
 * Test stand-ins for what sits beneath the vox hooks module in a session: the bridge on
 * 127.0.0.1:7331 (answered through the `http.fetch` hook), the engine's state store, the session's
 * id and start, and the toasts and processes the band asks for. The plugin's `*.test.tsx` files
 * share it; the engine never loads it as a hooks module.
 *
 * The fake bridge follows the polling transport as the architecture plan specifies it (Task 20):
 * a poll naming the current run and revision gets no `state`; answers stay queued per surface
 * until a poll naming this run says it has `seen` them; a new run starts the revision and the
 * answer sequence again. It never applies a command by itself: a test decides each answer with
 * {@link FakeBridge.answer} and each state change with {@link FakeBridge.change}.
 *
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Tasks 20 and 21)
 * @see ../../../../packages/server/src/http/surface-polling.ts
 */
import type { On } from "claude-code";

import type { AckEnvelope, BridgeState, PollingAnswer, RejectedEnvelope } from "../surface";

export const BRIDGE = "http://127.0.0.1:7331";

/** The state of a running bridge with no call, bound to `sessionId` (unbound when null). */
export function idleState(sessionId: string | null): BridgeState {
  return {
    call: { phase: "idle", media: null },
    muted: false,
    session:
      sessionId === null
        ? null
        : {
            agent: "claude-code",
            label: "agentvox",
            cwd: "/repo",
            id: sessionId,
            reachable: true,
            activitySeen: true,
          },
    agent: { requests: [], lastEnded: null },
    permission: null,
    remoteLink: null,
    features: { remoteLinks: true },
  };
}

/** The state of a live laptop call on a bridge bound to `sessionId`. */
export function liveState(
  sessionId: string | null,
  overrides: Partial<BridgeState> = {},
): BridgeState {
  return { ...idleState(sessionId), call: { phase: "live", media: "laptop" }, ...overrides };
}

/** One request the band made of the bridge. */
export interface Hit {
  readonly method: string;
  /** The path, without the bridge's origin or the query. */
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly body: unknown;
}

/** A command as the band posted it. */
export interface Posted {
  readonly surface: { readonly host: string; readonly role: string; readonly id: string };
  readonly command: {
    readonly type: string;
    readonly id: string;
    readonly name: string;
    readonly args: unknown;
  };
  readonly answer?: string;
}

export interface FakeBridge {
  run: string;
  rev: number;
  state: BridgeState;
  /** When true every request fails as a refused connection would. */
  down: boolean;
  /** When true a posted command fails as a refused connection would; polls still answer. */
  refuseCommands: boolean;
  /** When set, a poll answers 200 with this body instead of a snapshot. */
  pollBody: string | null;
  /** Spoken requests the next claims are answered with, oldest first. */
  readonly claims: { id: string; text: string }[];
  /** Every request the band made, in order. */
  readonly hits: Hit[];
  /** Moves the state on by one revision. */
  change(patch: Partial<BridgeState>): void;
  /** A new bridge process: a new run, revision 0, no queued answers. */
  restart(run: string, state: BridgeState, rev?: number): void;
  /** Queues an answer for the surface that sent `commandId`. */
  answer(envelope: AckEnvelope | RejectedEnvelope): void;
  /** The polls the band made. */
  polls(): Hit[];
  /** The commands the band posted, in order (a retry appears again). */
  commands(): Posted[];
  /** Paths of every request other than polls. */
  otherPaths(): string[];
}

/** What the engine stand-ins recorded. */
export interface Engine {
  readonly bridge: FakeBridge;
  /** The session id `$.session.id()` answers; a test changes it to stand for `/clear` or resume. */
  sessionId: string;
  readonly toasts: string[];
  readonly processes: (readonly string[])[];
  /** The plugin's stored values, by key. */
  stored(key: string): unknown;
}

function json(
  status: number,
  body: unknown,
): { value: { status: number; ok: boolean; headers: Record<string, string>; text: string } } {
  return {
    value: { status, ok: status >= 200 && status < 300, headers: {}, text: JSON.stringify(body) },
  };
}

/**
 * Registers the stand-ins on the test's `on` and returns them. The bridge starts in run `run-1`
 * at revision 0 with `state`.
 */
export function standIn(on: On, sessionId: string, state: BridgeState): Engine {
  const kept = new Map<string, { value: unknown; version: number }>();
  const answers = new Map<string, (PollingAnswer & { surfaceId: string })[]>();
  const lastSeq = new Map<string, number>();
  const commandSender = new Map<string, string>();

  const bridge: FakeBridge = {
    run: "run-1",
    rev: 0,
    state,
    down: false,
    refuseCommands: false,
    pollBody: null,
    claims: [],
    hits: [],
    change(patch) {
      bridge.state = { ...bridge.state, ...patch };
      bridge.rev += 1;
    },
    restart(run, next, rev = 0) {
      bridge.run = run;
      bridge.rev = rev;
      bridge.state = next;
      answers.clear();
      lastSeq.clear();
      commandSender.clear();
    },
    answer(envelope) {
      const surfaceId = commandSender.get(envelope.commandId);
      if (surfaceId === undefined) throw new Error(`no command ${envelope.commandId} was posted`);
      const seq = (lastSeq.get(surfaceId) ?? 0) + 1;
      lastSeq.set(surfaceId, seq);
      const queue = answers.get(surfaceId) ?? [];
      queue.push({ seq, envelope, surfaceId });
      answers.set(surfaceId, queue);
    },
    polls: () => bridge.hits.filter((hit) => hit.path === "/api/surface/snapshot"),
    commands: () =>
      bridge.hits
        .filter((hit) => hit.path === "/api/surface/commands")
        .map((hit) => hit.body as Posted),
    otherPaths: () =>
      bridge.hits.map((hit) => hit.path).filter((path) => path !== "/api/surface/snapshot"),
  };

  const engine: Engine = {
    bridge,
    sessionId,
    toasts: [],
    processes: [],
    stored: (key) => kept.get(key)?.value ?? null,
  };

  on("state.get", (_, e) => ({ value: kept.get(e.key) ?? { value: null, version: 0 } }));
  on("state.set", (_, e) => {
    const version = (kept.get(e.key)?.version ?? 0) + 1;
    kept.set(e.key, { value: e.value, version });
    return { value: { isSet: true as const, version } };
  });
  on("session.start", () => ({ cwd: "/repo" }));
  on("command.run", () => ({}));
  on("session.id", () => ({ value: engine.sessionId }));
  on("ui.toast", (_, e) => {
    engine.toasts.push(e.text);
    return { value: undefined };
  });
  on("process.run", (_, e) => {
    engine.processes.push(e.argv);
    return {
      value: {
        exitCode: 0,
        stdout: "",
        stderr: "",
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    };
  });
  on("http.fetch", (_, e) => {
    const url = new URL(e.url);
    const body: unknown = e.init?.body === undefined ? null : JSON.parse(e.init.body);
    bridge.hits.push({
      method: e.init?.method ?? "GET",
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      body,
    });
    if (url.origin !== BRIDGE || bridge.down)
      throw new Error("connect ECONNREFUSED 127.0.0.1:7331");
    if (url.pathname === "/api/surface/snapshot") {
      if (bridge.pollBody !== null) {
        return { value: { status: 200, ok: true, headers: {}, text: bridge.pollBody } };
      }
      const query = Object.fromEntries(url.searchParams);
      const surfaceId = query["surfaceId"] ?? "";
      const sameRun = query["run"] === bridge.run;
      const seen = query["seen"] === undefined ? undefined : Number(query["seen"]);
      if (sameRun && seen !== undefined) {
        answers.set(
          surfaceId,
          (answers.get(surfaceId) ?? []).filter((answer) => answer.seq > seen),
        );
      }
      const queued = (answers.get(surfaceId) ?? []).map(({ seq, envelope }) => ({ seq, envelope }));
      const base = { run: bridge.run, rev: bridge.rev, answers: queued };
      if (sameRun && query["since"] === String(bridge.rev)) return json(200, base);
      return json(200, { ...base, state: bridge.state });
    }
    if (url.pathname === "/api/surface/commands") {
      if (bridge.refuseCommands) throw new Error("connect ECONNREFUSED 127.0.0.1:7331");
      const posted = body as Posted;
      commandSender.set(posted.command.id, posted.surface.id);
      return json(202, { ok: true });
    }
    if (url.pathname === "/api/requests/claim") {
      return json(200, { request: bridge.claims.shift() ?? null });
    }
    return json(200, { ok: true });
  });
  return engine;
}
