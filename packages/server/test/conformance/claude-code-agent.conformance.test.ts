/**
 * The agent conformance suite run against the Claude Code adapter, replaying inputs recorded from
 * a real Claude Code session: hook payloads, the plugin's claim-leg calls and `say` calls, at the
 * times they arrived, all sanitized (see the fixtures' README). The harness composes what the
 * bridge composes (`server.ts`): a real {@link ClaudeCodeAdapter} and {@link DelegationRouter}
 * behind the real hook, request and `say` routes on a loopback listener, with a fake voice session,
 * a fake clock and a fake inbox socket that takes a post after the real reply window.
 *
 * Besides the shared suite, the cases only Claude Code has: a request posted to the inbox before
 * the session's id was known, a second request folded into the running turn on the inbox path
 * (both answered at one Stop), and the plugin refusing a request after the session was stopped.
 *
 * @see ../fixtures/agent/README.md
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Task 28)
 * @see ../../../../docs/superpowers/specs/2026-11-02-idle-session-delivery.md (the claim leg)
 * @see https://code.claude.com/docs/en/hooks
 */
import { unboundAgent } from "../support/adapter-delivery.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { DelegationCreatedEvent } from "openai/resources/live/live";
import type { PermissionDecision, VoiceCommand } from "@agtvox/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { ClaudeCodeAdapter } from "../../src/claude/adapter.js";
import type { BoundSession } from "../../src/claude/bound-session.js";
import { delegationIdOfPrompt } from "../../src/claude/envelope.js";
import { registerHookRoutes } from "../../src/claude/hooks-receiver.js";
import { HOOK_NAMES } from "../../src/observability/event-types.js";
import { DEFAULT_REPLY_WINDOW_MS } from "../../src/claude/inbox.js";
import { DelegationRouter } from "../../src/core/delegation-router.js";
import { registerApiRoutes } from "../../src/http/api.js";
import { registerRequestRoutes } from "../../src/http/requests-api.js";
import { Router } from "../../src/http/router.js";
import { approvalPhrase, STOP_PHRASE } from "../../src/openai/trigger-phrases.js";
import { listen, listenPrivately, postJson, postSocketJson, type RunningServer, type RunningSocket } from "../http/helpers.js";
import { privateHome } from "../support/private-home.js";
import {
  describeAgentAdapter,
  eventsOf,
  FakeClock,
  FIXTURE_CODEWORD,
  indexOf,
  settle,
  transitions,
  turnOf,
  voiceAbout,
  type AgentHarness,
  type AgentRun,
  type AgentScenario,
  type LoggedEvent,
  type RequestName,
} from "./agent-adapter-suite.js";

const FIXTURE_DIR = fileURLToPath(new URL("../fixtures/agent/claude-code/", import.meta.url));

/** Which recording stands for each shared scenario. */
const SCENARIO_FIXTURES: Record<AgentScenario, string> = {
  "request-taken-up": "request-taken-up-plugin.jsonl",
  // One recording covers both: an idle session never took the offer up, the bridge withdrew it,
  // and the plugin's next claim arrived only afterwards (the recording proxy held its polls).
  "never-taken-up-while-idle": "offer-withdrawn-before-late-claim.jsonl",
  "offer-withdrawn-before-late-pickup": "offer-withdrawn-before-late-claim.jsonl",
  interrupt: "interrupt.jsonl",
  "permission-answered-by-voice": "permission-answered-by-voice.jsonl",
  "permission-answered-in-terminal": "permission-answered-in-terminal.jsonl",
  "two-requests-in-order": "two-requests-plugin-in-order.jsonl",
  "two-requests-b-never-starts": "two-requests-b-never-starts.jsonl",
};

/** The fake clock's time at a recording's 0 ms. */
const T0 = 1_800_000_000_000;
/**
 * How long the clock runs on after a recording's last input, so every timer the bridge left
 * running (confirmation windows, a permission's voice hold) has fired before the run is read.
 */
const TAIL_MS = 120_000;
/** The id the router gives each spoken request of a recording. */
const REQUEST_IDS: Record<RequestName, string> = { A: "del_fixture_a", B: "del_fixture_b" };
/** The session id and working directory the sanitized payloads carry. */
const FIXTURE_SESSION_ID = "sess-fixture";
const FIXTURE_CWD = "/fixture/project";

const jsonObject = z.record(z.string(), z.unknown());
const fixtureLineSchema = z.discriminatedUnion("input", [
  z.object({ at: z.number(), input: z.literal("bind"), session: z.enum(["known", "unknown"]) }),
  z.object({ at: z.number(), input: z.literal("handover"), request: z.enum(["A", "B"]) }),
  z.object({
    at: z.number(),
    input: z.literal("hook"),
    hook: z.enum(HOOK_NAMES),
    body: jsonObject,
  }),
  z.object({
    at: z.number(),
    input: z.literal("plugin"),
    call: z.enum(["claim", "delivered", "dropped"]),
    body: jsonObject,
  }),
  z.object({ at: z.number(), input: z.literal("say"), body: jsonObject }),
  z.object({ at: z.number(), input: z.literal("voice"), trigger: z.enum(["approve", "stop"]) }),
  z.object({ at: z.number(), input: z.literal("note"), note: z.string() }),
]);
type FixtureLine = z.infer<typeof fixtureLineSchema>;

const claimAnswerSchema = z.object({ request: z.object({ id: z.string(), text: z.string() }).nullable() });
const permissionAnswerSchema = z.object({
  hookSpecificOutput: z
    .object({ decision: z.object({ behavior: z.enum(["allow", "deny"]) }) })
    .optional(),
});

/** Reads a recording, replacing the `{A}` / `{B}` placeholders with the router's request ids. */
function readFixture(file: string): FixtureLine[] {
  const text = readFileSync(`${FIXTURE_DIR}${file}`, "utf8")
    .replaceAll("{A}", REQUEST_IDS.A)
    .replaceAll("{B}", REQUEST_IDS.B);
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => fixtureLineSchema.parse(JSON.parse(line)));
}

function delegation(id: string, offset: number): DelegationCreatedEvent {
  return {
    type: "session.delegation.created",
    event_id: `ev_${id}`,
    offset_ms: offset,
    delegation: { id, target: "client", type: "delegation" },
  };
}

/** One bridge composition, created when a recording binds its session. */
interface Composition {
  readonly adapter: ClaudeCodeAdapter;
  readonly router: DelegationRouter;
  readonly server: RunningServer;
  readonly socket: RunningSocket;
  /** How many `permission.requested` events the adapter has published. */
  permissionsAnnounced: number;
}

class ClaudeCodeHarness implements AgentHarness {
  readonly #clock = new FakeClock(T0);
  readonly #log: LoggedEvent[] = [];
  readonly #voice: VoiceCommand[] = [];
  readonly #verdicts: (PermissionDecision["behavior"] | null)[] = [];
  readonly #handedOut: string[] = [];
  readonly #prompts: string[] = [];
  readonly #pickups: { at: number; got: string | null }[] = [];
  readonly #handovers: Promise<void>[] = [];
  readonly #heldHooks: Promise<void>[] = [];
  #interrupts = 0;
  #composition: Composition | null = null;

  replay(scenario: AgentScenario): Promise<AgentRun> {
    return this.replayFixture(SCENARIO_FIXTURES[scenario]);
  }

  /** Replays one recording by file name; also used for the Claude-only cases. */
  async replayFixture(file: string): Promise<AgentRun> {
    const lines = readFixture(file);
    for (const line of lines) {
      await this.#clock.advanceTo(T0 + line.at);
      await this.#apply(line);
    }
    await this.#clock.advanceTo(T0 + (lines.at(-1)?.at ?? 0) + TAIL_MS);
    await Promise.all(this.#handovers);
    // A held permission answered during the replay has its HTTP answer in flight; let it land.
    await Promise.race([
      Promise.all(this.#heldHooks),
      new Promise((resolve) => setTimeout(resolve, 100)),
    ]);
    const router = this.#bound().router;
    return {
      ids: REQUEST_IDS,
      log: this.#log,
      voice: this.#voice,
      verdicts: this.#verdicts,
      interrupts: this.#interrupts,
      handedOut: this.#handedOut,
      pickups: this.#pickups,
      requestsInFlight: router.requestsInFlight(),
      lastEnded: router.lastEndedRequest(),
      pendingPermission: router.pendingPermission(),
    };
  }

  /**
   * The text of every spoken request that reached the session, claimed by the plugin or posted to
   * the inbox, in order: what Claude reads. Claude Code's own wording, so not part of
   * {@link AgentRun}.
   */
  get prompts(): readonly string[] {
    return this.#prompts;
  }

  async close(): Promise<void> {
    const composition = this.#composition;
    if (composition === null) return;
    composition.adapter.close();
    await composition.socket.close();
    await composition.server.close();
  }

  #bound(): Composition {
    if (this.#composition === null) throw new Error("the recording has not bound a session yet");
    return this.#composition;
  }

  async #apply(line: FixtureLine): Promise<void> {
    switch (line.input) {
      case "bind":
        await this.#bind(line.session === "known" ? FIXTURE_SESSION_ID : null);
        return;
      case "handover":
        this.#handover(REQUEST_IDS[line.request]);
        await settle();
        return;
      case "hook":
        if (line.hook === "permission-request") await this.#holdPermission(line.body);
        else await postJson(`${this.#bound().server.baseUrl}/hooks/${line.hook}`, line.body);
        return;
      case "plugin": {
        const answer = await postSocketJson(
          this.#bound().socket.path, `/api/requests/${line.call}`,
          line.body,
        );
        if (line.call === "claim") {
          const claimed = claimAnswerSchema.parse(answer.body).request;
          const got = claimed?.id ?? null;
          this.#pickups.push({ at: this.#clock.now() - T0, got });
          if (claimed != null) {
            this.#handedOut.push(claimed.id);
            this.#prompts.push(claimed.text);
          }
        }
        return;
      }
      case "say":
        await postJson(`${this.#bound().server.baseUrl}/api/tools/say`, line.body);
        return;
      case "voice": {
        const phrase = line.trigger === "approve" ? approvalPhrase(FIXTURE_CODEWORD) : STOP_PHRASE;
        const offset = this.#clock.now() - T0;
        if (line.trigger === "approve") {
          this.#bound().router.onOutputTranscript({
            type: "session.output_transcript.delta",
            event_id: "out_permission_question",
            delta: "May I run command 1? ",
            start_ms: offset - 2000,
            end_ms: offset - 1600,
          });
        }
        // The voice model speaks a trigger phrase only in answer to the user, and the bridge acts
        // on it only once the user's speech since the question (or the call's start) is transcribed.
        this.#bound().router.onInputTranscript({
          type: "session.input_transcript.delta",
          event_id: `in_answer_${String(offset)}`,
          delta: "<the user's answer>",
          start_ms: offset - 1500,
          end_ms: offset - 700,
        });
        this.#bound().router.onOutputTranscript({
          type: "session.output_transcript.delta",
          event_id: `out_${String(offset)}`,
          delta: `${phrase}. `,
          start_ms: offset - 600,
          end_ms: offset,
        });
        await settle();
        return;
      }
      case "note":
        return;
    }
  }

  /** Binds the bridge to the recorded session, as `AgentVoxServer.bindSession` does. */
  async #bind(sessionId: string | null): Promise<void> {
    const clock = this.#clock;
    const record = (event: LoggedEvent["event"]): void => {
      this.#log.push({ at: clock.now() - T0, event });
    };
    const session: BoundSession = {
      sessionId,
      socketPath: "/fixture/inbox.sock",
      token: null,
      label: "fixture",
      cwd: FIXTURE_CWD,
      interrupt: { kind: "tmux", paneId: "%0" },
    };
    let adapterRef: ClaudeCodeAdapter | null = null;
    const router = new DelegationRouter({ ...unboundAgent,
      agent: () => adapterRef,
      sendVoice: (command) => {
        this.#voice.push(command);
        return true;
      },
      hangUp: () => Promise.resolve(),
      ui: () => undefined,
      emit: record,
      now: clock.now,
      setTimer: clock.setTimer,
      // Requests are handed over at once: waiting for the user's turn to end is the router's own
      // concern (test/core/request-cut.test.ts), not the adapter's.
      speechSettle: { quietMs: 0, capMs: 0 },
      pickCodeword: () => FIXTURE_CODEWORD,
    });
    const adapter = new ClaudeCodeAdapter({
      session,
      postToInbox: async (_session, text) => {
        const id = delegationIdOfPrompt(text);
        if (id !== null) this.#handedOut.push(id);
        this.#prompts.push(text);
        await clock.sleep(DEFAULT_REPLY_WINDOW_MS);
        return { reply: "", replyBytes: 0, connectMs: 1, totalMs: DEFAULT_REPLY_WINDOW_MS };
      },
      sendInterrupt: () => {
        this.#interrupts += 1;
        return Promise.resolve(true);
      },
      watchPresence: () => () => undefined,
      now: clock.now,
      emit: record,
      userName: () => router.callUserName(),
      requestInScope: () => router.requestInScope(),
    });
    adapterRef = adapter;
    const http = new Router();
    registerHookRoutes(http, {
      isBoundSession: (id, cwd) => adapter.isBoundSession(id, cwd),
      onEvent: (event) => {
        adapter.acceptHookEvent(event);
      },
      emit: record,
    });
    registerRequestRoutes(http, {
      claim: ({ sessionId: claimer }) => adapter.claim(claimer),
      delivered: (report) => adapter.delivered(report),
      dropped: (report) => adapter.dropped(report),
    });
    registerApiRoutes(http, { ready: () => Promise.resolve({ outcome: "unknown-session" as const, message: "not under test" }), replyToken: () => ({ token: null, handoff: null }), say: (call) => adapter.acceptSay(call, () => router.acceptSay(call.text)), run: "r_test01" });
    const server = await listen(http);
    const composition: Composition = {
      adapter,
      router,
      server,
      socket: await listenPrivately(http, privateHome(), Number(new URL(server.baseUrl).port)),
      permissionsAnnounced: 0,
    };
    adapter.events.subscribe((event) => {
      if (event.kind === "permission.requested") composition.permissionsAnnounced += 1;
      router.onAgentEvent(event);
    });
    router.onSessionBound({ sameSession: false, previous: null });
    router.onVoiceStarted(T0, null);
    this.#composition = composition;
  }

  /** Hands a spoken request over the way GPT-Live delegates one: its words, then the delegation. */
  #handover(id: string): void {
    const router = this.#bound().router;
    const offset = this.#clock.now() - T0;
    router.onInputTranscript({
      type: "session.input_transcript.delta",
      event_id: `in_${id}`,
      delta: `<spoken request ${id}>`,
      start_ms: offset - 900,
      end_ms: offset - 100,
    });
    this.#handovers.push(router.onDelegation(delegation(id, offset)));
  }

  /**
   * Posts a PermissionRequest hook, whose answer is held for a verdict, without waiting for that
   * answer: waits only until the adapter has announced the hold. The verdict the hook eventually
   * receives is recorded in the order the permissions were asked.
   */
  async #holdPermission(body: Record<string, unknown>): Promise<void> {
    const composition = this.#bound();
    const announcedBefore = composition.permissionsAnnounced;
    const slot = this.#verdicts.push(null) - 1;
    this.#heldHooks.push(
      fetch(`${composition.server.baseUrl}/hooks/permission-request`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })
        .then((res) => res.json())
        .then((answer: unknown) => {
          this.#verdicts[slot] =
            permissionAnswerSchema.parse(answer).hookSpecificOutput?.decision.behavior ??
            "passthrough";
        })
        .catch(() => undefined),
    );
    while (composition.permissionsAnnounced === announcedBefore) await settle();
  }
}

describeAgentAdapter("Claude Code", () => Promise.resolve(new ClaudeCodeHarness()));

describe("Claude Code agent adapter: cases only Claude Code has", () => {
  let harness: ClaudeCodeHarness;

  beforeEach(() => {
    harness = new ClaudeCodeHarness();
  });

  afterEach(async () => {
    await harness.close();
  });

  it("a request with no voice lines reaches the session in the envelope it has always had", async () => {
    await harness.replayFixture("two-requests-inbox-folded.jsonl");
    // The envelope's wording is the plugin's contract (claude/envelope.ts); the call carries no
    // user name, and the voice said nothing between the requests, so each is one quoted line.
    // (This recording hands B over 1.3 s after A, so B's words fall after A's delegation.)
    const reply =
      "Reply for voice with the `say` tool, or the `vox say` shell command, alone in its Bash call (fetch any value in an earlier call and write it into the text), if the tool is missing: as short as you can while giving the user what they need to understand and decide, at most six sentences. If you put a choice or question to the user, explain it aloud with the options. Several questions or decisions: say how many and name them in one sentence, then put the first one in that same reply, then one per reply, waiting for each answer; if the user asks for them all at once, give them all. Code, paths, lists and long output stay in the terminal. Act on the request as transcribed; ask one short question first only if the words look garbled or cut off, or make no sense for this project.";
    expect(harness.prompts).toEqual([
      ["[agentvox · request del_fixture_a] Spoken request from the user:", '"<spoken request del_fixture_a>"', reply].join("\n"),
      ["[agentvox · request del_fixture_b] Spoken request from the user:", '"<spoken request del_fixture_b>"', reply].join("\n"),
    ]);
  });

  it("a request posted to the inbox before the session's id is known is taken up during the post", async () => {
    const run = await harness.replayFixture("request-taken-up-inbox.jsonl");
    const { A } = run.ids;
    // No plugin can claim for a session whose id the bridge does not know, so it went to the inbox.
    expect(indexOf(run, "request.posted", A)).toBeGreaterThanOrEqual(0);
    expect(indexOf(run, "request.offered", A)).toBe(-1);
    expect(run.handedOut).toEqual([A]);
    // The prompt's hook arrived while the post still waited out its reply window: it adopts the
    // session's id and confirms the request before the hand-over itself has finished.
    expect(indexOf(run, "session.adopted")).toBeLessThan(indexOf(run, "request.taken-up", A));
    expect(indexOf(run, "request.taken-up", A)).toBeLessThan(
      indexOf(run, "request.handed-over", A),
    );
    expect(transitions(run, A).slice(-2)).toEqual(["taken-up", "answered"]);
    expect(run.lastEnded).toEqual({ id: A, delivery: "answered" });
  });

  it("a second request folded into the running turn on the inbox path is answered with the first at one Stop", async () => {
    const run = await harness.replayFixture("two-requests-inbox-folded.jsonl");
    const { A, B } = run.ids;
    expect(run.handedOut).toEqual([A, B]);
    // B's prompt entered at A's tool boundary, with no Stop in between: one turn took up both.
    expect(turnOf(run, "request.taken-up", B)).toBe(turnOf(run, "request.taken-up", A));
    expect(turnOf(run, "request.answered", A)).toBe(turnOf(run, "request.taken-up", A));
    expect(turnOf(run, "request.answered", B)).toBe(turnOf(run, "request.taken-up", A));
    expect(transitions(run, A).slice(-2)).toEqual(["taken-up", "answered"]);
    expect(transitions(run, B).slice(-2)).toEqual(["taken-up", "answered"]);
    // Both are answered by the one Stop, after Claude spoke; the words belong to B, the turn's most
    // recently taken-up request.
    const said = eventsOf(run, "request.said");
    expect(said.map((e) => e.ids?.request)).toEqual([B]);
    expect(indexOf(run, "request.said")).toBeLessThan(indexOf(run, "request.answered", A));
    expect(eventsOf(run, "request.undelivered")).toEqual([]);
    expect(run.requestsInFlight).toEqual([]);
  });

  it("a request the plugin refuses after the session was stopped ends undelivered, with the plugin's reason spoken", async () => {
    const run = await harness.replayFixture("refused-after-stop.jsonl");
    const { A } = run.ids;
    expect(eventsOf(run, "request.undelivered").map((e) => e.data.reason)).toEqual(["refused"]);
    expect(transitions(run, A)).not.toContain("taken-up");
    const notices = voiceAbout(run, A, "commentary");
    expect(notices).toHaveLength(1);
    expect(notices[0]?.content).toContain(
      "the session was stopped and nobody has sent input since",
    );
    expect(run.lastEnded).toEqual({ id: A, delivery: "undelivered" });
  });
});
