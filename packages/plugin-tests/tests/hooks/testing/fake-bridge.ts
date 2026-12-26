/**
 * Test stand-ins for what sits beneath the vox hooks module in a session: the bridge on
 * 127.0.0.1:7331 (answered through the `http.fetch` hook), the engine's state store, the session's
 * id, working directory and start, its environment, and the toasts and processes the band asks
 * for. A test can make the host refuse `http.fetch` as Claude Code does with nonessential traffic
 * disabled ({@link Engine.fetchRefusal}); the band's `curl` runs are then answered by the same
 * fake bridge. The plugin's `*.test.tsx` files share it; the engine never loads it as a hooks
 * module.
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

/** What a stand-in process run exits with. */
export interface ProcessOutcome {
  readonly exitCode: number;
  readonly stderr?: string;
}

export const BRIDGE = "http://127.0.0.1:7331";

/** The state of a running bridge with no call, bound to `sessionId` (unbound when null). */
export function idleState(sessionId: string | null): BridgeState {
  return {
    tcp: "listening",
    call: { phase: "idle", media: null, placement: null },
    muted: false,
    session:
      sessionId === null
        ? null
        : {
            agent: "claude-code",
            label: "agentvox",
            cwd: "/repo",
            id: sessionId,
            bindingGeneration: 1,
            reachable: true,
            activitySeen: true,
          },
    agent: { requests: [], lastEnded: null },
    permission: null,
    remoteLink: null,
    features: { remoteLinks: true, voice: { missing: [] } },
  };
}

/** The state of a live laptop call on a bridge bound to `sessionId`. */
export function liveState(
  sessionId: string | null,
  overrides: Partial<BridgeState> = {},
): BridgeState {
  return { ...idleState(sessionId), call: { phase: "live", media: "laptop", placement: null }, ...overrides };
}

/** One request the band made of the bridge. */
export interface Hit {
  /** How the request was made: through the host's fetch, or by a `curl` process. */
  readonly via: "fetch" | "curl";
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
  /** Session report status, including unsupported validation. */
  reportStatus: number;
  /** The private ring route response. */
  ringAnswer: unknown;
  /** When set, a poll answers 200 with this body instead of a snapshot. */
  pollBody: string | null;
  /** Say notices the next poll that names a session in its header carries once; never a model row. */
  nextNotices: unknown[] | null;
  /** The session id header of every snapshot poll, in order; undefined where the poll sent none. */
  readonly pollSessionHeaders: (string | undefined)[];
  /** Runs while the bridge serves the next snapshot poll, then clears: a change mid-request. */
  duringPoll: (() => void) | null;
  /** Spoken requests the next claims are answered with, oldest first. */
  readonly claims: { id: string; text: string; context?: { rows: { id: string; text: string }[]; fallback: string } }[];
  /** Context rows awaiting a compatible session's claim. */
  readonly contextRows: { id: string; text: string }[];
  /** Delays delivery of the next fetched context claim after the bridge has selected its row. */
  holdContextClaimUntil: Promise<void> | null;
  /**
   * What `POST /api/reply-token` answers: a status and body, as the bridge's route would (its
   * `{ token, handoff }`, or nulls); 404 by default, as a bridge without the route answers.
   */
  replyToken: { status: number; body: unknown };
  /** Runs while the bridge serves the next `POST /api/reply-token`, then clears: a change mid-request. */
  duringReplyToken: (() => void) | null;
  /**
   * When true, the next `POST /api/reply-token` (by fetch) is answered, with what {@link replyToken}
   * held when it arrived, only once the test calls {@link releaseReplyToken}; then clears. Lets a
   * test run polls while an ask is in flight.
   */
  holdReplyToken: boolean;
  /** Delivers every held `POST /api/reply-token` answer, oldest first. */
  releaseReplyToken(): void;
  /** The token-number opt-in header of every snapshot poll, in order; undefined where the poll sent none. */
  readonly pollTokenGenerationHeaders: (string | undefined)[];
  /** Every request the band made, in order. */
  readonly hits: Hit[];
  /** Moves the state on by one revision. */
  change(patch: Partial<BridgeState>): void;
  /** A new bridge process: a new run, revision 0, no queued answers. */
  restart(run: string, state: BridgeState, rev?: number): void;
  /**
   * Answers a command posted without `answer: "poll"` (on the request itself). By default
   * `call.place` is placed as `call-1` and `page.focus` finds no tab; a test replaces it.
   */
  respond: (posted: Posted) => AckEnvelope | RejectedEnvelope;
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
  /** The attached surface roster, as the host reports it. */
  surfaces: ("terminal" | "desktop")[];
  readonly toasts: string[];
  readonly processes: (readonly string[])[];
  /** The environment each process run was given, in the order of {@link processes}. */
  readonly processEnvs: (Readonly<Record<string, string>> | undefined)[];
  /** The private socket selected for each bridge fetch. */
  readonly fetchSocketPaths: (string | undefined)[];
  /** URLs supplied to the engine, for checking that an unsupported transport cannot reach TCP. */
  readonly fetchUrls: string[];
  /** How a process run ends; by default it exits 0. A test replaces it (say, to start the bridge). */
  onProcess: (argv: readonly string[]) => ProcessOutcome;
  /** Runs as the next claim is answered, to model a session change in flight. */
  duringClaim: (() => void) | null;
  /** Runs while the host answers the next surface check. */
  duringSurfaces: (() => void) | null;
  /** The environment `$.env.get` reads; empty by default. */
  readonly env: Record<string, string>;
  /** Plugin storage and filesystem seams survive an engine reload in these tests. */
  readonly persistent: Map<string, unknown>;
  readonly existingPaths: Set<string>;
  storeFails: boolean;
  storeWriteFails: boolean;
  /**
   * When set, the host refuses every `$.http.fetch` with this reason, as Claude Code does when
   * nonessential network traffic is disabled; null (the default) lets fetches through.
   */
  fetchRefusal: string | null;
  /** How many fetches the host refused for {@link fetchRefusal}. */
  refusedFetches: number;
  /** When true, `curl` cannot run (as on a host without processes); false by default. */
  curlMissing: boolean;
  /** Whether the band's check finds the bridge's socket private to the user; true by default. */
  socketPrivate: boolean;
  /** How many times the band ran that check. These runs are not in {@link processes}. */
  socketChecks: number;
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
  /** The held `POST /api/reply-token` answers, each delivered by calling it (see `holdReplyToken`). */
  const heldReplyTokens: (() => void)[] = [];

  const bridge: FakeBridge = {
    run: "run-1",
    rev: 0,
    state,
    down: false,
    refuseCommands: false,
    reportStatus: 200,
    ringAnswer: { ok: true, message: "Ringing. Press Start call." },
    pollBody: null,
    nextNotices: null,
    pollSessionHeaders: [],
    duringPoll: null,
    claims: [],
    contextRows: [],
    holdContextClaimUntil: null,
    replyToken: { status: 404, body: { error: "not found" } },
    duringReplyToken: null,
    holdReplyToken: false,
    releaseReplyToken() {
      for (const release of heldReplyTokens.splice(0)) release();
    },
    pollTokenGenerationHeaders: [],
    hits: [],
    respond: (posted) => {
      const rev = bridge.rev;
      if (posted.command.name === "call.place") {
        return { type: "ack", commandId: posted.command.id, rev, result: { outcome: "placing", call: "call-1" } };
      }
      if (posted.command.name === "page.focus") {
        return { type: "ack", commandId: posted.command.id, rev, result: { focused: false } };
      }
      return { type: "ack", commandId: posted.command.id, rev };
    },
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
    surfaces: [],
    toasts: [],
    processes: [],
    processEnvs: [],
    fetchSocketPaths: [],
    fetchUrls: [],
    onProcess: () => ({ exitCode: 0 }),
    duringClaim: null,
    duringSurfaces: null,
    persistent: new Map(),
    existingPaths: new Set(),
    storeFails: false,
    storeWriteFails: false,
    env: { HOME: "/tmp/vox-engine-home", CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/cc-socks/123.sock", CLAUDE_CODE_MESSAGING_TOKEN: "fake-session-token" },
    fetchRefusal: null,
    refusedFetches: 0,
    curlMissing: false,
    socketPrivate: true,
    socketChecks: 0,
    stored: (key) => kept.get(key)?.value ?? null,
  };

  on("store.get", (_, e) => {
    if (engine.storeFails) throw new Error("store unavailable");
    return { value: engine.persistent.get(e.key) };
  });
  on("store.set", (_, e) => {
    if (engine.storeFails || engine.storeWriteFails) throw new Error("store unavailable");
    engine.persistent.set(e.key, e.value);
    return { value: undefined };
  });
  on("store.keys", () => {
    if (engine.storeFails) throw new Error("store unavailable");
    return { value: [...engine.persistent.keys()] };
  });
  on("store.delete", (_, e) => {
    if (engine.storeFails) throw new Error("store unavailable");
    engine.persistent.delete(e.key);
    return { value: undefined };
  });
  on("fs.exists", (_, e) => ({ value: engine.existingPaths.has(e.path) }));
  on("state.get", (_, e) => ({ value: kept.get(e.key) ?? { value: null, version: 0 } }));
  on("state.set", (_, e) => {
    const version = (kept.get(e.key)?.version ?? 0) + 1;
    kept.set(e.key, { value: e.value, version });
    return { value: { isSet: true as const, version } };
  });
  on("session.start", (_, e) => {
    engine.surfaces = e.surface === "terminal" || e.surface === "desktop" ? [e.surface] : [];
    return { cwd: "/repo" };
  });
  on("session.surfaces", () => {
    const during = engine.duringSurfaces;
    engine.duringSurfaces = null;
    during?.();
    return { value: engine.surfaces };
  });
  on("command.run", () => ({}));
  on("session.id", () => ({ value: engine.sessionId }));
  on("session.cwd", () => ({ value: "/repo" }));
  on("env.get", (_, e) => ({ value: engine.env[e.name] }));
  on("ui.toast", (_, e) => {
    engine.toasts.push(e.text);
    return { value: undefined };
  });
  on("process.run", (_, e) => {
    if (e.argv[0] === "curl") {
      if (engine.curlMissing) throw new Error("spawn curl ENOENT");
      return { value: curl(e.argv, e.init?.stdin) };
    }
    if (e.argv[1]?.endsWith("/scripts/private-socket.sh") === true) {
      engine.socketChecks += 1;
      return { value: { exitCode: engine.socketPrivate ? 0 : 1, stdout: "", stderr: "", isStdoutTruncated: false, isStderrTruncated: false } };
    }
    engine.processes.push(e.argv);
    engine.processEnvs.push(e.init?.env);
    const outcome = engine.onProcess(e.argv);
    return {
      value: {
        exitCode: outcome.exitCode,
        stdout: "",
        stderr: outcome.stderr ?? "",
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    };
  });
  /**
   * The fake bridge answering one request, however it was made. Throws as a refused connection
   * would when the bridge is down or the URL is not the bridge's.
   */
  const serve = (
    via: Hit["via"],
    method: string,
    rawUrl: string,
    rawBody: string | undefined,
    headers: Readonly<Record<string, string>> = {},
  ): { value: { status: number; ok: boolean; headers: Record<string, string>; text: string } } => {
    const url = new URL(rawUrl);
    const body: unknown = rawBody === undefined ? null : JSON.parse(rawBody);
    bridge.hits.push({
      via,
      method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      body,
    });
    if ((url.origin !== BRIDGE && !(via === "fetch" && url.origin === "http://127.0.0.1:0")) || bridge.down)
      throw new Error("connect ECONNREFUSED 127.0.0.1:7331");
    if (url.pathname === "/api/surface/snapshot") {
      if (bridge.pollBody !== null) {
        return { value: { status: 200, ok: true, headers: {}, text: bridge.pollBody } };
      }
      bridge.pollSessionHeaders.push(headers["x-agentvox-session-id"]);
      bridge.pollTokenGenerationHeaders.push(headers["x-agentvox-token-generation"]);
      const during = bridge.duringPoll;
      bridge.duringPoll = null;
      during?.();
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
      const base: Record<string, unknown> = { run: bridge.run, rev: bridge.rev, answers: queued };
      if (bridge.nextNotices !== null && headers["x-agentvox-session-id"] !== undefined) {
        base["notices"] = bridge.nextNotices;
        bridge.nextNotices = null;
      }
      if (sameRun && query["since"] === String(bridge.rev)) return json(200, base);
      return json(200, { ...base, state: bridge.state });
    }
    if (url.pathname === "/api/session-report") {
      const value = body as { socketPath?: string; token?: string };
      const status = bridge.reportStatus === 200 && (!value.socketPath || !value.token) ? 400 : bridge.reportStatus;
      return json(status, { ok: status === 200 });
    }
    if (url.pathname === "/api/tools/ring") return json(200, bridge.ringAnswer);
    if (url.pathname === "/api/surface/commands") {
      if (bridge.refuseCommands) throw new Error("connect ECONNREFUSED 127.0.0.1:7331");
      const posted = body as Posted;
      commandSender.set(posted.command.id, posted.surface.id);
      return posted.answer === "poll" ? json(202, { ok: true }) : json(200, bridge.respond(posted));
    }
    if (url.pathname === "/api/reply-token") {
      const during = bridge.duringReplyToken;
      bridge.duringReplyToken = null;
      during?.();
      return json(bridge.replyToken.status, bridge.replyToken.body);
    }
    if (url.pathname === "/api/requests/claim") {
      const request = bridge.claims.shift() ?? null;
      const during = engine.duringClaim;
      engine.duringClaim = null;
      during?.();
      return json(200, { request });
    }
    if (url.pathname === "/api/context/claim") {
      const claim = body as { compatible?: boolean };
      return json(200, { row: claim.compatible === true ? (bridge.contextRows.shift() ?? null) : null });
    }
    return json(200, { ok: true });
  };

  /** A `curl` run as `bridge-http.ts` makes it: `-X <method>`, the URL last, the body on stdin. */
  const curl = (argv: readonly string[], stdin: string | undefined) => {
    const method = argv[argv.indexOf("-X") + 1] ?? "GET";
    const url = argv[argv.length - 1] ?? "";
    const body = argv.includes("--data-binary") ? stdin : undefined;
    try {
      const sent: Record<string, string> = {};
      argv.forEach((arg, i) => {
        if (argv[i - 1] !== "-H") return;
        const colon = arg.indexOf(":");
        sent[arg.slice(0, colon).toLowerCase()] = arg.slice(colon + 1).trim();
      });
      const { value } = serve("curl", method, url, body, sent);
      return { exitCode: 0, stdout: `${value.text}\n${String(value.status)}`, stderr: "", isStdoutTruncated: false, isStderrTruncated: false };
    } catch {
      return {
        exitCode: 7,
        stdout: "",
        stderr: "curl: (7) Failed to connect to 127.0.0.1 port 7331: Connection refused",
        isStdoutTruncated: false,
        isStderrTruncated: false,
      };
    }
  };

  on("http.fetch", (_, e) => {
    engine.fetchSocketPaths.push((e.init as { socketPath?: string } | undefined)?.socketPath);
    engine.fetchUrls.push(e.url);
    if (engine.fetchRefusal !== null) {
      engine.refusedFetches += 1;
      return { deny: engine.fetchRefusal };
    }
    const sent = Object.fromEntries(Object.entries(e.init?.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
    const served = serve("fetch", e.init?.method ?? "GET", e.url, e.init?.body, sent);
    const path = new URL(e.url).pathname;
    if (path === "/api/context/claim" && bridge.holdContextClaimUntil !== null) {
      const release = bridge.holdContextClaimUntil;
      bridge.holdContextClaimUntil = null;
      return release.then(() => served);
    }
    if (!bridge.holdReplyToken || path !== "/api/reply-token") return served;
    bridge.holdReplyToken = false;
    return new Promise<typeof served>((resolve) => {
      heldReplyTokens.push(() => {
        resolve(served);
      });
    });
  });
  return engine;
}
