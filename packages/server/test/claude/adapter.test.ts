/**
 * Tests for the Claude Code adapter: the one owner of Claude-specific delivery (the plugin's claim
 * leg and the inbox socket), hook-to-domain event translation, held permission callbacks and the
 * spoken-request envelope. Unit tests with injected seams for the inbox, interrupt and presence;
 * the assembled bridge is exercised in `test/server-delivery.test.ts`.
 *
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Task 25)
 * @see ../../../../docs/superpowers/specs/2026-11-02-idle-session-delivery.md (the claim leg)
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("The agent contract")
 * @see https://code.claude.com/docs/en/hooks (Notification types `idle_prompt`, `permission_prompt`)
 */
import { describe, expect, it, vi } from "vitest";
import { agentEventSchema, type AgentEvent, type DelegatedRequest, type PermissionDecision } from "@agtvox/contracts";
import { ClaudeCodeAdapter, type ClaudeCodeAdapterDeps } from "../../src/claude/adapter.js";
import type { BoundSession, InterruptCapability } from "../../src/claude/bound-session.js";
import type { ClaudeEvent } from "../../src/claude/events.js";
import type { PostResult } from "../../src/claude/inbox.js";
import type { EmitInput, EventKind } from "../../src/observability/events.js";

const T0 = 1_700_000_000_000;
const BOUND = "sess-bound";
const OTHER = "sess-other";

const SESSION: BoundSession = {
  sessionId: BOUND,
  socketPath: "/tmp/cc-socks/4242.sock",
  token: null,
  label: "agentvox",
  cwd: "/work/agentvox",
  interrupt: { kind: "tmux", paneId: "%3" },
};

interface Harness {
  readonly adapter: ClaudeCodeAdapter;
  /** Every domain event the adapter emitted, in order. */
  readonly events: AgentEvent[];
  /** Texts written to the inbox socket. */
  readonly inbox: string[];
  /** Capabilities an interrupt was sent through. */
  readonly interrupts: InterruptCapability[];
  readonly logged: EmitInput<EventKind>[];
  /** Reports a presence change, as the presence watch does. */
  presence: (reachable: boolean) => void;
  /** Whether the presence watch was stopped. */
  presenceStopped: boolean;
  clock: number;
  userName: string | null;
  activeRequest: string | null;
  inboxFails: boolean;
}

function harness(session: BoundSession = SESSION, overrides: Partial<ClaudeCodeAdapterDeps> = {}): Harness {
  const h = {
    events: [] as AgentEvent[],
    inbox: [] as string[],
    interrupts: [] as InterruptCapability[],
    logged: [] as EmitInput<EventKind>[],
    presence: (_reachable: boolean): void => undefined,
    presenceStopped: false,
    clock: T0,
    userName: null as string | null,
    activeRequest: null as string | null,
    inboxFails: false,
  };
  const result: PostResult = { reply: "", replyBytes: 0, connectMs: 1, totalMs: 2 };
  const adapter = new ClaudeCodeAdapter({
    session,
    postToInbox: (_session, text) => {
      if (h.inboxFails) return Promise.reject(new Error("connect ENOENT /tmp/cc-socks/4242.sock"));
      h.inbox.push(text);
      return Promise.resolve(result);
    },
    sendInterrupt: (capability) => {
      h.interrupts.push(capability);
      return Promise.resolve(capability.kind !== "none");
    },
    watchPresence: (_socketPath, onChange) => {
      h.presence = onChange;
      return () => {
        h.presenceStopped = true;
      };
    },
    now: () => h.clock,
    emit: (event) => {
      h.logged.push(event);
    },
    userName: () => h.userName,
    requestInScope: () => h.activeRequest,
    ...overrides,
  });
  adapter.events.subscribe((event) => {
    // Every event is pure data: it passes the strict contract schema (no callback, no session id).
    expect(agentEventSchema.safeParse(event).success).toBe(true);
    h.events.push(event);
  });
  return Object.assign(h, { adapter });
}

/** The plugin's first poll, which attaches it. */
function attach(h: Harness): void {
  expect(h.adapter.claim(BOUND)).toBeNull();
}

/** The call key a permission request for `pnpm test` (and the PostToolUse of that call) carries. */
const PNPM_TEST_CALL = '["Bash",{"command":"pnpm test"}]';

function permissionRequest(
  requestId: string,
  decisions: PermissionDecision[],
  sessionId = BOUND,
  callKey = PNPM_TEST_CALL,
): ClaudeEvent {
  return {
    kind: "permission_request",
    sessionId,
    requestId,
    toolName: "Bash",
    description: "run `pnpm test`",
    callKey,
    resolve: (decision) => {
      decisions.push(decision);
    },
  };
}

/** A spoken request of the user's words alone, as the router hands it over. */
function spoken(id: string, words: string): DelegatedRequest {
  return { id, exchange: [{ speaker: "user", text: words }] };
}

describe("conversation context", () => {
  it("does not reuse context receipts from a cleared conversation", async () => {
    const h = harness(SESSION, { moduleReported: true });
    attach(h);
    h.adapter.claimContext(BOUND, true);
    const stored = h.adapter.postContext(2, [{ speaker: "user", text: "old conversation" }]);
    const row = h.adapter.claimContext(BOUND, true);
    if (row === null) throw new Error("context was not claimed");
    h.adapter.contextReceipt(BOUND, row.id, true);
    expect(await stored).toBe(true);
    h.adapter.followClearedSession({ ...SESSION, sessionId: OTHER });
    h.adapter.claim(OTHER);
    h.adapter.claimContext(OTHER, true);
    await h.adapter.post({ ...spoken("d_new", "new request"), context: { first: 2, last: 2, required: [2] } });
    const request = h.adapter.claim(OTHER);
    expect(request?.context).toBeUndefined();
    expect(request?.text).toContain('"new request"');
    h.adapter.close();
  });

  it("routes context only to the bound session and confirms the stored row", async () => {
    const h = harness();
    expect(h.adapter.claimContext(OTHER, true)).toBeNull();
    expect(h.adapter.claimContext(BOUND, true)).toBeNull();
    const result = h.adapter.postContext(2, [{ speaker: "user", text: "synthetic words" }]);
    expect(h.adapter.claimContext(OTHER, true)).toBeNull();
    const row = h.adapter.claimContext(BOUND, true);
    expect(row?.text).toContain("[agentvox · context 2]");
    expect(row?.text).toContain('"synthetic words"');
    expect(row).not.toBeNull();
    if (row === null) throw new Error("expected context row");
    expect(h.adapter.contextReceipt(OTHER, row.id, true)).toBe(false);
    expect(h.adapter.contextReceipt(BOUND, row.id, true)).toBe(true);
    expect(await result).toBe(true);
    h.adapter.close();
  });

  it("uses an act signal only when the router supplies acknowledged sequences", async () => {
    const h = harness();
    attach(h);
    h.adapter.claimContext(BOUND, true);
    const stored = h.adapter.postContext(2, [{ speaker: "user", text: "synthetic words" }]);
    const row = h.adapter.claimContext(BOUND, true);
    if (row === null) throw new Error("context was not claimed");
    h.adapter.contextReceipt(BOUND, row.id, true);
    expect(await stored).toBe(true);
    await h.adapter.post({ ...spoken("d-1", "synthetic words"), context: { first: 2, last: 2, required: [2] } });
    const request = h.adapter.claim(BOUND);
    expect(request?.text).toContain("[agentvox · request d-1]");
    expect(request?.text).toMatch(/context 2 through 2/);
    expect(request?.text).not.toContain("synthetic words");
    expect(request?.context?.rows).toEqual([row]);
    expect(request?.context?.fallback).toContain('"synthetic words"');
    h.adapter.close();
  });

  it("keeps the full request after a receipt deadline even if the claimed row later arrives", async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      attach(h);
      h.adapter.claimContext(BOUND, true);
      const pending = h.adapter.postContext(1, [{ speaker: "user", text: "synthetic words" }]);
      const row = h.adapter.claimContext(BOUND, true);
      if (row === null) throw new Error("context was not claimed");
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await pending).toBe(false);
      await h.adapter.post({ ...spoken("d_late", "synthetic words"), context: { first: 1, last: 1, required: [1] } });
      const request = h.adapter.claim(BOUND);
      expect(request?.text).toContain('"synthetic words"');
      expect(request?.context).toBeUndefined();
      expect(h.adapter.contextReceipt(BOUND, row.id, true)).toBe(false);
      h.adapter.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the full request if the compatible plugin has stopped polling", async () => {
    const h = harness();
    await h.adapter.post({ ...spoken("d-1", "synthetic words"), context: { first: 2, last: 3, required: [2, 3] } });
    expect(h.inbox).toHaveLength(1);
    expect(h.inbox[0]).toContain('"synthetic words"');
    expect(h.inbox[0]).not.toContain("Act on the user's request in context 2 through 3.");
    expect(h.logged.some((event) => event.kind === "request.context-fallback" && event.ids?.request === "d-1")).toBe(true);
    h.adapter.close();
  });

  it("uses the full request when the attached plugin reports an unsupported surface", async () => {
    const h = harness();
    attach(h);
    h.adapter.claimContext(BOUND, false);
    await h.adapter.post({ ...spoken("d-1", "synthetic words"), context: { first: 2, last: 3, required: [2, 3] } });
    expect(h.adapter.claim(BOUND)?.text).toContain('"synthetic words"');
    h.adapter.close();
  });

  it("records why the session used the full request without logging its words", () => {
    const h = harness();
    expect(h.adapter.contextFallback(BOUND, "d-1", "receipt")).toBe(true);
    const event = h.logged.find((entry) => entry.kind === "request.context-fallback");
    expect(event?.data).toEqual({ reason: "receipt" });
    expect(event?.msg).toContain("receipt");
    h.adapter.close();
  });
});

describe("ClaudeCodeAdapter", () => {
  describe("reported-session plain messages", () => {
    it("confirms a queued stop only after the plugin submits it", async () => {
      const h = harness(SESSION, { moduleReported: true });
      let settled = false;
      const posting = h.adapter.postMessage("Stop and wait").then(() => { settled = true; });
      await Promise.resolve();
      expect(settled).toBe(false);
      const message = h.adapter.claim(BOUND);
      expect(message?.text).toBe("Stop and wait");
      if (message === null) throw new Error("message not offered");
      expect(h.adapter.delivered({ sessionId: BOUND, requestId: message.id })).toBe(true);
      await posting;
      expect(settled).toBe(true);
      expect(h.inbox).toEqual([]);
    });

    it("fails a stop that was never claimed instead of reporting it queued", async () => {
      vi.useFakeTimers();
      try {
        const h = harness(SESSION, { moduleReported: true });
        const posting = h.adapter.postMessage("Stop and wait");
        const failure = expect(posting).rejects.toThrow(/not confirmed/i);
        await vi.advanceTimersByTimeAsync(10_000);
        await failure;
        expect(h.adapter.claim(BOUND)).toBeNull();
      } finally { vi.useRealTimers(); }
    });

    it("refuses a pending stop when the conversation clears", async () => {
      const h = harness(SESSION, { moduleReported: true });
      const posting = h.adapter.postMessage("Stop and wait");
      const failure = expect(posting).rejects.toThrow(/session changed/i);
      h.adapter.retireSession();
      await failure;
      h.adapter.followClearedSession({ ...SESSION, sessionId: OTHER });
      expect(h.adapter.claim(OTHER)).toBeNull();
    });
  });

  describe("reported-session claim outcomes", () => {
    it("ignores old conversation hooks while awaiting its replacement", () => {
      const h = harness(SESSION, { moduleReported: true });
      h.adapter.retireSession();
      expect(h.adapter.isBoundSession(BOUND, SESSION.cwd)).toBe(false);
      h.adapter.acceptHookEvent({ kind: "prompt_submitted", sessionId: BOUND, requestId: null });
      expect(h.events).toEqual([]);
    });

    it("announces a proven-safe reoffer as a fresh delivery attempt", async () => {
      const h = harness(SESSION, { moduleReported: true });
      await h.adapter.post(spoken("d_reoffer", "fixture request"));
      h.adapter.claim(BOUND);
      h.adapter.followClearedSession({ ...SESSION, sessionId: OTHER });
      expect(h.adapter.sessionChanged({ sessionId: BOUND, requestId: "d_reoffer", reason: "session-changed" })).toBe(true);
      expect(h.events).toContainEqual({ kind: "request.reoffered", requestId: "d_reoffer" });
      expect(h.adapter.claim(OTHER)?.id).toBe("d_reoffer");
      expect(h.adapter.withdraw("d_reoffer")).toBe(false);
    });

    it("cannot reoffer a claim after the router has told its terminal outcome", async () => {
      const h = harness(SESSION, { moduleReported: true });
      await h.adapter.post(spoken("d_ended", "fixture request"));
      h.adapter.claim(BOUND);
      h.adapter.stopFollowing("d_ended");
      h.adapter.followClearedSession({ ...SESSION, sessionId: OTHER });
      expect(h.adapter.sessionChanged({ sessionId: BOUND, requestId: "d_ended", reason: "session-changed" })).toBe(false);
      expect(h.adapter.claim(OTHER)).toBeNull();
      expect(h.adapter.withdraw("d_ended")).toBe(false);
      expect(h.adapter.delivered({ sessionId: OTHER, requestId: "d_ended" })).toBe(true);
      expect(h.events).toContainEqual({ kind: "request.taken-up", requestId: "d_ended" });
    });

    it("does not mistake failed successor discovery during retirement for a proven end", async () => {
      let lookups = 0;
      const h = harness(SESSION, { moduleReported: true, relocate: () => { lookups += 1; return Promise.reject(new Error("discovery unavailable")); } });
      await h.adapter.post(spoken("d_uncertain", "fixture request"));
      h.adapter.claim(BOUND);
      h.adapter.retireSession();
      h.presence(false);
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      expect(lookups).toBe(1);
      expect(h.adapter.describe().session.reachable).toBe(true);
      h.adapter.followClearedSession({ ...SESSION, sessionId: OTHER });
      expect(h.adapter.sessionChanged({ sessionId: BOUND, requestId: "d_uncertain", reason: "session-changed" })).toBe(true);
      expect(h.adapter.claim(OTHER)?.id).toBe("d_uncertain");
    });

    it("ends claimed tracking after settled presence loss, including during retirement", async () => {
      const h = harness(SESSION, { moduleReported: true, relocate: () => Promise.resolve(null) });
      await h.adapter.post(spoken("d_gone", "fixture request"));
      h.adapter.claim(BOUND);
      h.adapter.retireSession();
      h.presence(false);
      await vi.waitFor(() => { expect(h.adapter.describe().session.reachable).toBe(false); });
      h.adapter.followClearedSession({ ...SESSION, sessionId: OTHER });
      expect(h.adapter.sessionChanged({ sessionId: BOUND, requestId: "d_gone", reason: "session-changed" })).toBe(false);
      expect(h.adapter.claim(OTHER)).toBeNull();
    });

    it("never reoffers a request already entered or refused when a stale mismatch arrives", async () => {
      for (const outcome of ["entered", "refused"] as const) {
        const h = harness(SESSION, { moduleReported: true });
        await h.adapter.post(spoken("d_done", "Run the tests"));
        expect(h.adapter.claim(BOUND)?.id).toBe("d_done");
        if (outcome === "entered") h.adapter.acceptHookEvent({ kind: "prompt_submitted", sessionId: BOUND, requestId: "d_done" });
        else h.adapter.dropped({ sessionId: BOUND, requestId: "d_done", reason: "refused" });
        h.adapter.followClearedSession({ ...SESSION, sessionId: OTHER });
        expect(h.adapter.sessionChanged({ sessionId: BOUND, requestId: "d_done", reason: "session-changed" })).toBe(false);
        expect(h.adapter.claim(OTHER)).toBeNull();
      }
    });
  });

  describe("delivery: plugin offer or inbox, never both", () => {
    it("offers a request to an attached plugin and posts nothing to the inbox", async () => {
      const h = harness();
      h.userName = "Ada";
      attach(h);
      await h.adapter.post(spoken("d_1", "Run the tests"));
      expect(h.inbox).toEqual([]);
      // The envelope's wording is the plugin's contract (claude/envelope.ts).
      expect(h.adapter.claim(BOUND)).toEqual({
        id: "d_1",
        text: [
          "[agentvox · request d_1] Spoken request from Ada:",
          '"Run the tests"',
          "Reply for voice with the `say` tool, or the `vox say` shell command, alone in its Bash call (fetch any value in an earlier call and write it into the text), if the tool is missing: as short as you can while giving the user what they need to understand and decide, at most six sentences. If you put a choice or question to the user, explain it aloud with the options. Several questions or decisions: say how many and name them in one sentence, then put the first one in that same reply, then one per reply, waiting for each answer; if the user asks for them all at once, give them all. Code, paths, lists and long output stay in the terminal. Act on the request as transcribed; ask one short question first only if the words look garbled or cut off, or make no sense for this project.",
        ].join("\n"),
      });
      expect(h.adapter.claim(BOUND)).toBeNull();
      expect(h.logged.map((e) => e.kind)).toContain("request.offered");
    });

    it("words the voice model's lines apart from the user's in the envelope it offers", async () => {
      const h = harness();
      h.userName = "Ada";
      attach(h);
      await h.adapter.post({
        id: "d_1",
        exchange: [
          { speaker: "voice", text: "Which suite?" },
          { speaker: "user", text: "The integration one." },
        ],
      });
      expect(h.adapter.claim(BOUND)).toEqual({
        id: "d_1",
        text: [
          "[agentvox · request d_1] Spoken request from Ada:",
          'Voice agent: "Which suite?"',
          'Ada: "The integration one."',
          "Reply for voice with the `say` tool, or the `vox say` shell command, alone in its Bash call (fetch any value in an earlier call and write it into the text), if the tool is missing: as short as you can while giving the user what they need to understand and decide, at most six sentences. If you put a choice or question to the user, explain it aloud with the options. Several questions or decisions: say how many and name them in one sentence, then put the first one in that same reply, then one per reply, waiting for each answer; if the user asks for them all at once, give them all. Code, paths, lists and long output stay in the terminal. Act on the request as transcribed; ask one short question first only if the words look garbled or cut off, or make no sense for this project.",
        ].join("\n"),
      });
    });

    it("posts a request to the inbox when no plugin is polling, leaving nothing to claim", async () => {
      const h = harness();
      await h.adapter.post(spoken("d_1", "check the build"));
      expect(h.inbox).toEqual([
        '[agentvox · request d_1] Spoken request from the user:\n"check the build"\nReply for voice with the `say` tool, or the `vox say` shell command, alone in its Bash call (fetch any value in an earlier call and write it into the text), if the tool is missing: as short as you can while giving the user what they need to understand and decide, at most six sentences. If you put a choice or question to the user, explain it aloud with the options. Several questions or decisions: say how many and name them in one sentence, then put the first one in that same reply, then one per reply, waiting for each answer; if the user asks for them all at once, give them all. Code, paths, lists and long output stay in the terminal. Act on the request as transcribed; ask one short question first only if the words look garbled or cut off, or make no sense for this project.',
      ]);
      expect(h.adapter.claim(BOUND)).toBeNull();
      expect(h.logged.map((e) => e.kind)).toEqual(["inbox.post.done", "request.posted", "request.plugin-attached"]);
    });

    it("posts to the inbox once the plugin has stopped polling", async () => {
      const h = harness();
      attach(h);
      h.clock += 4_001; // past the attach window (claude/request-handoff.DEFAULT_ATTACH_WINDOW_MS)
      await h.adapter.post(spoken("d_1", "check the build"));
      expect(h.inbox).toHaveLength(1);
    });

    it("rejects a request when the inbox refuses it", async () => {
      const h = harness();
      h.inboxFails = true;
      await expect(h.adapter.post(spoken("d_1", "x"))).rejects.toThrow(/ENOENT/);
    });

    it("hands out claims oldest first", async () => {
      const h = harness();
      attach(h);
      await h.adapter.post(spoken("d_1", "first"));
      await h.adapter.post(spoken("d_2", "second"));
      expect(h.adapter.claim(BOUND)?.id).toBe("d_1");
      expect(h.adapter.claim(BOUND)?.id).toBe("d_2");
      expect(h.adapter.claim(BOUND)).toBeNull();
    });

    it("hands a claim from another session nothing, and keeps the request for the bound one", async () => {
      const h = harness();
      attach(h);
      await h.adapter.post(spoken("d_1", "first"));
      expect(h.adapter.claim(OTHER)).toBeNull();
      expect(h.adapter.claim(BOUND)?.id).toBe("d_1");
    });

    it("hands nothing to any claim while the bound session's id is unknown", () => {
      const h = harness({ ...SESSION, sessionId: null });
      expect(h.adapter.claim(BOUND)).toBeNull();
      expect(h.adapter.describe().session.id).toBeNull();
    });
  });

  describe("withdraw", () => {
    it("takes back an unclaimed offer so a late claim cannot run it", async () => {
      const h = harness();
      attach(h);
      await h.adapter.post(spoken("d_1", "run the tests"));
      h.clock += 10_000;
      expect(h.adapter.withdraw("d_1")).toBe(true);
      expect(h.adapter.claim(BOUND)).toBeNull();
      expect(h.logged.find((e) => e.kind === "request.withdrawn")).toMatchObject({
        ids: { request: "d_1" },
        data: { unclaimedMs: 10_000 },
      });
    });

    it("reports false for a request already claimed, never held, or posted to the inbox", async () => {
      const h = harness();
      attach(h);
      await h.adapter.post(spoken("d_1", "run the tests"));
      h.adapter.claim(BOUND);
      expect(h.adapter.withdraw("d_1")).toBe(false);
      expect(h.adapter.withdraw("d_unknown")).toBe(false);
      h.clock += 10_000;
      await h.adapter.post(spoken("d_2", "inbox"));
      expect(h.adapter.withdraw("d_2")).toBe(false);
      expect(h.logged.filter((e) => e.kind === "request.withdrawn")).toEqual([]);
    });
  });

  describe("postMessage", () => {
    it("posts the text as a plain inbox message, with no request envelope", async () => {
      const h = harness();
      attach(h); // even with the plugin attached, a plain message is not a spoken request
      await h.adapter.postMessage("[agentvox] Ada asked you to stop.");
      expect(h.inbox).toEqual(["[agentvox] Ada asked you to stop."]);
      expect(h.adapter.claim(BOUND)).toBeNull();
      expect(h.logged.find((e) => e.kind === "inbox.post.done")?.data).toMatchObject({ what: "message" });
    });
  });

  describe("hook events become domain events", () => {
    it("ignores events from a session other than the bound one", () => {
      const h = harness();
      const decisions: PermissionDecision[] = [];
      h.adapter.acceptHookEvent({ kind: "stop", sessionId: OTHER, lastAssistantMessage: "x", stopHookActive: false });
      h.adapter.acceptHookEvent({ kind: "prompt_submitted", sessionId: OTHER, requestId: "d_1" });
      h.adapter.acceptHookEvent(permissionRequest("abcde", decisions, OTHER));
      expect(h.events).toEqual([]);
      expect(h.adapter.answerPermission("abcde", { behavior: "allow" })).toBe(false);
    });

    it("translates turns, tools and prompts", () => {
      const h = harness();
      h.adapter.acceptHookEvent({ kind: "prompt_submitted", sessionId: BOUND, requestId: "d_1" });
      h.adapter.acceptHookEvent({ kind: "prompt_submitted", sessionId: BOUND, requestId: null });
      h.adapter.acceptHookEvent({ kind: "tool_used", sessionId: BOUND, toolName: "Edit", summary: "edited src/a.ts", callKey: '["Edit",{}]', bySubagent: false });
      h.adapter.acceptHookEvent({ kind: "tool_used", sessionId: BOUND, toolName: "Read", summary: "read src/b.ts", callKey: '["Read",{}]', bySubagent: true });
      h.adapter.acceptHookEvent({ kind: "stop", sessionId: BOUND, lastAssistantMessage: "All green.", stopHookActive: true });
      expect(h.events).toEqual([
        { kind: "turn.started", requestId: "d_1" },
        { kind: "turn.started", requestId: null },
        { kind: "tool.used", toolName: "Edit", summary: "edited src/a.ts", bySubagent: false },
        { kind: "tool.used", toolName: "Read", summary: "read src/b.ts", bySubagent: true },
        { kind: "turn.finished", finalText: "All green." },
      ]);
    });

    it("translates notifications into semantic events, keeping the type only in the log", () => {
      const h = harness();
      h.activeRequest = "d_1";
      h.adapter.acceptHookEvent({ kind: "notification", sessionId: BOUND, notificationType: "idle_prompt", message: "Claude is waiting for your input" });
      h.adapter.acceptHookEvent({ kind: "notification", sessionId: BOUND, notificationType: "permission_prompt", message: "Claude needs your permission" });
      h.adapter.acceptHookEvent({ kind: "notification", sessionId: BOUND, notificationType: "auth_success", message: "Signed in" });
      expect(h.events).toEqual([
        { kind: "agent.idle", reason: "Claude is waiting for your input" },
        { kind: "agent.notice", category: "permission", message: "Claude needs your permission" },
        { kind: "agent.notice", category: "other", message: "Signed in" },
      ]);
      expect(h.logged.filter((e) => e.kind === "agent.notification").map((e) => [e.data, e.ids])).toEqual([
        [{ type: "idle_prompt" }, { request: "d_1" }],
        [{ type: "permission_prompt" }, { request: "d_1" }],
        [{ type: "auth_success" }, { request: "d_1" }],
      ]);
    });

    it("reports the plugin's delivered and dropped requests for the bound session only", () => {
      const h = harness();
      expect(h.adapter.delivered({ sessionId: BOUND, requestId: "d_1" })).toBe(true);
      expect(h.adapter.dropped({ sessionId: BOUND, requestId: "d_2", reason: "a Stop stands" })).toBe(true);
      expect(h.adapter.delivered({ sessionId: OTHER, requestId: "d_3" })).toBe(false);
      expect(h.adapter.dropped({ sessionId: OTHER, requestId: "d_4", reason: "x" })).toBe(false);
      expect(h.events).toEqual([
        { kind: "request.taken-up", requestId: "d_1" },
        { kind: "request.dropped", requestId: "d_2", reason: "a Stop stands" },
      ]);
    });

    it("keeps calling later listeners when one throws", () => {
      const h = harness();
      h.adapter.events.subscribe(() => {
        throw new Error("listener bug");
      });
      const late: AgentEvent[] = [];
      h.adapter.events.subscribe((event) => late.push(event));
      h.adapter.acceptHookEvent({ kind: "prompt_submitted", sessionId: BOUND, requestId: null });
      expect(late).toEqual([{ kind: "turn.started", requestId: null }]);
    });

    it("stops calling a listener once it unsubscribes", () => {
      const h = harness();
      const seen: AgentEvent[] = [];
      const stop = h.adapter.events.subscribe((event) => seen.push(event));
      stop();
      h.adapter.acceptHookEvent({ kind: "prompt_submitted", sessionId: BOUND, requestId: null });
      expect(seen).toEqual([]);
    });
  });

  describe("permissions", () => {
    it.each([false, true])("keeps permission evidence in its session across a clear (already released: %s)", (released) => {
      const h = harness();
      const previous: PermissionDecision[] = [];
      const current: PermissionDecision[] = [];
      h.adapter.acceptHookEvent(permissionRequest("previous", previous));
      if (released) h.adapter.answerPermission("previous", { behavior: "passthrough" });
      h.adapter.retireSession();
      h.adapter.followClearedSession({ ...SESSION, sessionId: OTHER });
      h.adapter.acceptHookEvent(permissionRequest("current", current, OTHER));

      h.adapter.acceptHookEvent({
        kind: "tool_used", sessionId: OTHER, toolName: "Bash", summary: "ran a command",
        callKey: PNPM_TEST_CALL, bySubagent: false,
      });

      expect(current).toEqual([{ behavior: "passthrough" }]);
      expect(previous).toEqual([{ behavior: "passthrough" }]);
      expect(h.logged.filter((e) => e.kind === "permission.terminal-outcome")).toMatchObject([
        { ids: { permission: "current" }, data: { outcome: "approved" } },
      ]);
    });

    it("records a terminal tool completion after withdrawal without its input", () => {
      const h = harness();
      h.adapter.acceptHookEvent(permissionRequest("abcde", []));
      h.adapter.acceptHookEvent({ kind: "permission_withdrawn", sessionId: BOUND, requestId: "abcde" });
      h.adapter.acceptHookEvent({ kind: "tool_used", sessionId: BOUND, toolName: "Bash", summary: "private input", callKey: PNPM_TEST_CALL, bySubagent: false });
      expect(h.logged.filter((e) => e.kind === "permission.terminal-outcome")).toMatchObject([{ ids: { permission: "abcde" }, data: { outcome: "approved" } }]);
      expect(JSON.stringify(h.logged.filter((e) => e.kind === "permission.terminal-outcome"))).not.toContain("private input");
    });
    it("records an unmatched terminal outcome at stop without calling it a denial", () => {
      const h = harness();
      h.adapter.acceptHookEvent(permissionRequest("abcde", []));
      h.adapter.acceptHookEvent({ kind: "permission_withdrawn", sessionId: BOUND, requestId: "abcde" });
      h.adapter.acceptHookEvent({ kind: "stop", sessionId: BOUND, lastAssistantMessage: "private words", stopHookActive: false });
      expect(h.logged.filter((e) => e.kind === "permission.terminal-outcome")).toMatchObject([{ ids: { permission: "abcde" }, data: { outcome: "not-run" } }]);
    });
    it("does not match a subagent tool completion to the session permission", () => {
      const h = harness();
      h.adapter.acceptHookEvent(permissionRequest("abcde", []));
      h.adapter.acceptHookEvent({ kind: "permission_withdrawn", sessionId: BOUND, requestId: "abcde" });
      h.adapter.acceptHookEvent({ kind: "tool_used", sessionId: BOUND, toolName: "Bash", summary: "done", callKey: PNPM_TEST_CALL, bySubagent: true });
      expect(h.logged.filter((e) => e.kind === "permission.terminal-outcome")).toEqual([]);
      h.adapter.acceptHookEvent(permissionRequest("other", [], BOUND, "other-key"));
      h.adapter.acceptHookEvent({ kind: "tool_used", sessionId: BOUND, toolName: "Bash", summary: "done", callKey: "other-key", bySubagent: false });
      expect(h.logged.filter((e) => e.kind === "permission.terminal-outcome")).toMatchObject([{ ids: { permission: "other" }, data: { outcome: "approved" } }]);
    });
    it("does not count a voice verdict as a terminal approval", () => {
      const h = harness();
      h.adapter.acceptHookEvent(permissionRequest("abcde", []));
      h.adapter.answerPermission("abcde", { behavior: "allow" });
      h.adapter.acceptHookEvent({ kind: "tool_used", sessionId: BOUND, toolName: "Bash", summary: "done", callKey: PNPM_TEST_CALL, bySubagent: false });
      expect(h.logged.filter((e) => e.kind === "permission.terminal-outcome")).toEqual([]);
      h.adapter.acceptHookEvent(permissionRequest("other", [], BOUND, "other-key"));
      h.adapter.acceptHookEvent({ kind: "tool_used", sessionId: BOUND, toolName: "Bash", summary: "done", callKey: "other-key", bySubagent: false });
      expect(h.logged.filter((e) => e.kind === "permission.terminal-outcome")).toMatchObject([{ ids: { permission: "other" }, data: { outcome: "approved" } }]);
    });
    it("emits a data-only request and resolves the held hook exactly once", () => {
      const h = harness();
      const decisions: PermissionDecision[] = [];
      h.adapter.acceptHookEvent(permissionRequest("abcde", decisions));
      expect(h.events).toEqual([{ kind: "permission.requested", id: "abcde", toolName: "Bash", description: "run `pnpm test`" }]);
      expect(h.adapter.answerPermission("abcde", { behavior: "allow" })).toBe(true);
      expect(h.adapter.answerPermission("abcde", { behavior: "deny", message: "no" })).toBe(false);
      expect(decisions).toEqual([{ behavior: "allow" }]);
    });

    it("answers false for a permission it never held", () => {
      const h = harness();
      expect(h.adapter.answerPermission("zzzzz", { behavior: "allow" })).toBe(false);
    });

    it("lets a listener answer the hold while the request is being emitted", () => {
      const h = harness();
      const decisions: PermissionDecision[] = [];
      h.adapter.events.subscribe((event) => {
        if (event.kind === "permission.requested") h.adapter.answerPermission(event.id, { behavior: "passthrough" });
      });
      h.adapter.acceptHookEvent(permissionRequest("abcde", decisions));
      expect(decisions).toEqual([{ behavior: "passthrough" }]);
    });

    it("forgets a withdrawn hold and reports it", () => {
      const h = harness();
      const decisions: PermissionDecision[] = [];
      h.adapter.acceptHookEvent(permissionRequest("abcde", decisions));
      h.adapter.acceptHookEvent({ kind: "permission_withdrawn", sessionId: BOUND, requestId: "abcde" });
      expect(h.events.at(-1)).toEqual({ kind: "permission.withdrawn", id: "abcde" });
      expect(h.adapter.answerPermission("abcde", { behavior: "allow" })).toBe(false);
      expect(decisions).toEqual([]);
    });

    it("says nothing about the withdrawal of a hold it no longer holds", () => {
      const h = harness();
      const decisions: PermissionDecision[] = [];
      h.adapter.acceptHookEvent(permissionRequest("abcde", decisions));
      h.adapter.answerPermission("abcde", { behavior: "allow" });
      h.adapter.acceptHookEvent({ kind: "permission_withdrawn", sessionId: BOUND, requestId: "abcde" });
      h.adapter.acceptHookEvent({ kind: "permission_withdrawn", sessionId: BOUND, requestId: "never" });
      expect(h.events.filter((e) => e.kind === "permission.withdrawn")).toEqual([]);
    });

    // Regression: Claude Code keeps the held hook open when the user answers its terminal dialog
    // first (recorded with 2.1.317, test/fixtures/agent/README.md), so no permission_withdrawn
    // came and the voice kept offering the approval phrase until the hold expired.
    it("lets go of a hold answered in the terminal, once the call it was for has run", () => {
      const h = harness();
      const decisions: PermissionDecision[] = [];
      h.adapter.acceptHookEvent(permissionRequest("abcde", decisions));
      h.adapter.acceptHookEvent({ kind: "tool_used", sessionId: BOUND, toolName: "Bash", summary: "ran `pnpm test`", callKey: PNPM_TEST_CALL, bySubagent: false });
      // Withdrawn before the tool use is reported, so the router stops offering the phrase first.
      expect(h.events.slice(1)).toEqual([
        { kind: "permission.withdrawn", id: "abcde" },
        { kind: "tool.used", toolName: "Bash", summary: "ran `pnpm test`", bySubagent: false },
      ]);
      // The still-open hook is answered with no decision; Claude Code has already moved on.
      expect(decisions).toEqual([{ behavior: "passthrough" }]);
      expect(h.adapter.answerPermission("abcde", { behavior: "allow" })).toBe(false);
    });

    // The client may close the held request when the terminal dialog is answered (a command hook's
    // process can be ended) or leave it open (an http hook was recorded doing so). Either order of
    // that close and the call's PostToolUse must leave one withdrawal and one passthrough answer.
    it("withdraws a terminal-answered hold once whichever of the close and the tool use comes first", () => {
      const closeFirst = harness();
      const closeFirstDecisions: PermissionDecision[] = [];
      closeFirst.adapter.acceptHookEvent(permissionRequest("abcde", closeFirstDecisions));
      closeFirst.adapter.acceptHookEvent({ kind: "permission_withdrawn", sessionId: BOUND, requestId: "abcde" });
      closeFirst.adapter.acceptHookEvent({ kind: "tool_used", sessionId: BOUND, toolName: "Bash", summary: "ran `pnpm test`", callKey: PNPM_TEST_CALL, bySubagent: false });

      const toolUseFirst = harness();
      const toolUseFirstDecisions: PermissionDecision[] = [];
      toolUseFirst.adapter.acceptHookEvent(permissionRequest("abcde", toolUseFirstDecisions));
      toolUseFirst.adapter.acceptHookEvent({ kind: "tool_used", sessionId: BOUND, toolName: "Bash", summary: "ran `pnpm test`", callKey: PNPM_TEST_CALL, bySubagent: false });
      toolUseFirst.adapter.acceptHookEvent({ kind: "permission_withdrawn", sessionId: BOUND, requestId: "abcde" });

      for (const h of [closeFirst, toolUseFirst]) {
        expect(h.events.filter((e) => e.kind === "permission.withdrawn")).toEqual([{ kind: "permission.withdrawn", id: "abcde" }]);
        expect(h.adapter.answerPermission("abcde", { behavior: "allow" })).toBe(false);
      }
      expect(closeFirstDecisions).toEqual([]);
      expect(toolUseFirstDecisions).toEqual([{ behavior: "passthrough" }]);
    });

    it("keeps a hold while other calls run", () => {
      const h = harness();
      const decisions: PermissionDecision[] = [];
      h.adapter.acceptHookEvent(permissionRequest("abcde", decisions));
      h.adapter.acceptHookEvent({ kind: "tool_used", sessionId: BOUND, toolName: "Bash", summary: "ran `ls`", callKey: '["Bash",{"command":"ls"}]', bySubagent: false });
      expect(h.events.filter((e) => e.kind === "permission.withdrawn")).toEqual([]);
      expect(decisions).toEqual([]);
      expect(h.adapter.answerPermission("abcde", { behavior: "allow" })).toBe(true);
    });

    it("lets go of every hold still open when the turn ends", () => {
      const h = harness();
      const first: PermissionDecision[] = [];
      const second: PermissionDecision[] = [];
      h.adapter.acceptHookEvent(permissionRequest("abcde", first));
      h.adapter.acceptHookEvent(permissionRequest("fghij", second, BOUND, '["Bash",{"command":"ls"}]'));
      h.adapter.acceptHookEvent({ kind: "stop", sessionId: BOUND, lastAssistantMessage: "Done.", stopHookActive: false });
      expect(h.events.slice(2)).toEqual([
        { kind: "permission.withdrawn", id: "abcde" },
        { kind: "permission.withdrawn", id: "fghij" },
        { kind: "turn.finished", finalText: "Done." },
      ]);
      expect([...first, ...second]).toEqual([{ behavior: "passthrough" }, { behavior: "passthrough" }]);
    });

    it("reports nothing withdrawn at a turn's end when no hold is open", () => {
      const h = harness();
      const decisions: PermissionDecision[] = [];
      h.adapter.acceptHookEvent(permissionRequest("abcde", decisions));
      h.adapter.answerPermission("abcde", { behavior: "allow" });
      h.adapter.acceptHookEvent({ kind: "tool_used", sessionId: BOUND, toolName: "Bash", summary: "ran `pnpm test`", callKey: PNPM_TEST_CALL, bySubagent: false });
      h.adapter.acceptHookEvent({ kind: "stop", sessionId: BOUND, lastAssistantMessage: "Done.", stopHookActive: false });
      expect(h.events.filter((e) => e.kind === "permission.withdrawn")).toEqual([]);
      expect(decisions).toEqual([{ behavior: "allow" }]);
    });
  });

  describe("say", () => {
    it("records the actual refused voice handoff as no-live-call", () => {
      const h = harness();
      expect(h.adapter.acceptSay({ sessionId: BOUND, text: "Test reply." }, () => "no-live-call")).toBe("no-live-call");
      expect(h.logged.find((e) => e.kind === "tool.say.received")).toMatchObject({ data: { outcome: "no-live-call" } });
      expect(h.events).toEqual([]);
    });
    it("speaks a say from the bound session, or one naming no session", () => {
      const h = harness();
      h.activeRequest = "d_1";
      expect(h.adapter.acceptSay({ sessionId: BOUND, text: "Found three files." }, () => "sent")).toBe("sent");
      expect(h.adapter.acceptSay({ sessionId: null, text: "Done." }, () => "sent")).toBe("sent");
      expect(h.events).toEqual([]);
      expect(h.logged.filter((e) => e.kind === "tool.say.received").map((e) => [e.ids, e.data])).toEqual([
        [{ request: "d_1", session: BOUND }, { chars: 18, outcome: "sent" }],
        [{ request: "d_1" }, { chars: 5, outcome: "sent" }],
      ]);
    });

    it("does not speak a say from another session", () => {
      const h = harness();
      expect(h.adapter.acceptSay({ sessionId: OTHER, text: "not mine" }, () => { throw new Error("must not send"); })).toBe("not-bound-session");
      expect(h.events).toEqual([]);
      expect(h.logged.find((e) => e.kind === "tool.say.received")).toMatchObject({
        ids: { session: OTHER },
        data: { chars: 8, outcome: "not-bound-session" },
      });
    });

    it("speaks any say while the bound session's id is unknown, without adopting an id", () => {
      const h = harness({ ...SESSION, sessionId: null });
      expect(h.adapter.acceptSay({ sessionId: OTHER, text: "hello" }, () => "sent")).toBe("sent");
      expect(h.adapter.describe().session.id).toBeNull();
    });
  });

  describe("interrupt", () => {
    it("sends the interrupt through the session's capability", async () => {
      const h = harness();
      expect(await h.adapter.interrupt()).toBe(true);
      expect(h.interrupts).toEqual([{ kind: "tmux", paneId: "%3" }]);
    });

    it("reports false when the session cannot be interrupted", async () => {
      const h = harness({ ...SESSION, interrupt: { kind: "none" } });
      expect(await h.adapter.interrupt()).toBe(false);
    });
  });

  describe("description", () => {
    it("starts reachable, with no activity, and says what the agent can do", () => {
      const h = harness();
      expect(h.adapter.describe()).toEqual({
        platform: "claude-code",
        session: { id: BOUND, label: "agentvox", cwd: "/work/agentvox", reachable: true, activitySeen: false },
        capabilities: { interrupt: true, permissionsByVoice: true },
      });
      expect(harness({ ...SESSION, interrupt: { kind: "none" } }).adapter.describe().capabilities.interrupt).toBe(false);
    });

    it("announces reachability changes", () => {
      const h = harness();
      h.presence(false);
      expect(h.adapter.describe().session.reachable).toBe(false);
      expect(h.events).toEqual([{ kind: "agent.changed", description: h.adapter.describe() }]);
      h.presence(true);
      expect(h.events.at(-1)).toMatchObject({ kind: "agent.changed", description: { session: { reachable: true } } });
      expect(h.logged.filter((e) => e.kind === "session.reachability").map((e) => e.data)).toEqual([
        { label: "agentvox", reachable: false },
        { label: "agentvox", reachable: true },
      ]);
    });

    it.each([null, BOUND])("reports a retired socket lost without a follow path (session id: %s)", (sessionId) => {
      const h = harness({ ...SESSION, sessionId }, { moduleReported: true });
      h.adapter.retireSession();
      h.presence(false);
      expect(h.adapter.describe().session.reachable).toBe(false);
      expect(h.events).toEqual([{ kind: "agent.changed", description: h.adapter.describe() }]);
      expect(h.logged.filter((e) => e.kind === "session.reachability").map((e) => e.data)).toEqual([
        { label: "agentvox", reachable: false },
      ]);
    });

    describe("following a session that moved to a new process", () => {
      /** The same session, resumed in a new Claude Code process with its own inbox socket. */
      const RESUMED: BoundSession = { ...SESSION, socketPath: "/tmp/cc-socks/5151.sock", interrupt: { kind: "none" } };

      /** A harness whose presence watch is recorded per socket, with `lookUp` as the relocation. */
      function following(lookUp: (sessionId: string) => Promise<BoundSession | null>, session: BoundSession = SESSION) {
        const watched: { path: string; onChange: (reachable: boolean) => void; stopped: boolean }[] = [];
        const posted: string[] = [];
        const lookups: string[] = [];
        const h = harness(session, {
          watchPresence: (path, onChange) => {
            const watch = { path, onChange, stopped: false };
            watched.push(watch);
            return () => {
              watch.stopped = true;
            };
          },
          relocate: (sessionId) => {
            lookups.push(sessionId);
            return lookUp(sessionId);
          },
          postToInbox: (session) => {
            posted.push(session.socketPath);
            return Promise.resolve({ reply: "", replyBytes: 0, connectMs: 1, totalMs: 2 });
          },
        });
        /** Lets a lookup and what follows it settle. */
        const settle = async (): Promise<void> => {
          for (let i = 0; i < 5; i += 1) await Promise.resolve();
        };
        return { h, watched, posted, lookups, settle };
      }

      it("follows a resumed session to its new socket and stays reachable", async () => {
        const { h, watched, posted, lookups, settle } = following(() => Promise.resolve(RESUMED));
        watched[0]?.onChange(false);
        await settle();

        expect(lookups).toEqual([BOUND]);
        expect(h.adapter.describe().session.reachable).toBe(true);
        expect(h.adapter.session.socketPath).toBe("/tmp/cc-socks/5151.sock");
        // The new process's own interrupt path replaces the old one.
        expect(h.adapter.describe().capabilities.interrupt).toBe(false);
        // The old socket is no longer watched; the new one is.
        expect(watched.map((w) => [w.path, w.stopped])).toEqual([
          ["/tmp/cc-socks/4242.sock", true],
          ["/tmp/cc-socks/5151.sock", false],
        ]);
        expect(h.logged.filter((e) => e.kind === "session.relocated").map((e) => e.data)).toEqual([{ label: "agentvox" }]);
        expect(h.logged.filter((e) => e.kind === "session.reachability")).toEqual([]);
        // What goes to the inbox now goes to the new socket.
        await h.adapter.postMessage("hello");
        expect(posted).toEqual(["/tmp/cc-socks/5151.sock"]);
      });

      it("reads unreachable when the session runs nowhere", async () => {
        const { h, watched, settle } = following(() => Promise.resolve(null));
        watched[0]?.onChange(false);
        await settle();
        expect(h.adapter.describe().session.reachable).toBe(false);
        expect(h.adapter.session.socketPath).toBe("/tmp/cc-socks/4242.sock");
        expect(h.logged.filter((e) => e.kind === "session.relocated")).toEqual([]);
        expect(h.logged.filter((e) => e.kind === "session.reachability").map((e) => e.data)).toEqual([
          { label: "agentvox", reachable: false },
        ]);
      });

      it("preserves a replacement socket's presence failure during relocation", async () => {
        const { h, watched, lookups, settle } = following(() => Promise.resolve(RESUMED));
        watched[0]?.onChange(false);
        // Adoption has installed the replacement watch, but the lookup is still settling.
        await Promise.resolve();
        expect(watched).toHaveLength(2);
        watched[1]?.onChange(false);
        await settle();
        await settle();

        expect(h.adapter.describe().session.reachable).toBe(false);
        expect(lookups).toEqual([BOUND, BOUND]);
        expect(watched).toHaveLength(2);
      });

      it.each([false, true])("preserves matching hooks during a stale lookup (already unreachable: %s)", async (alreadyUnreachable) => {
        let finish: (found: BoundSession | null) => void = () => undefined;
        let pending = false;
        let resumed = false;
        const { h, watched, lookups, settle } = following(() => {
          if (resumed) return Promise.resolve(RESUMED);
          if (!pending) return Promise.resolve(null);
          return new Promise((resolve) => {
            finish = resolve;
          });
        });
        pending = !alreadyUnreachable;
        watched[0]?.onChange(false);
        if (alreadyUnreachable) {
          await settle();
          expect(h.adapter.describe().session.reachable).toBe(false);
          pending = true;
          h.adapter.isBoundSession(BOUND, null);
        }
        const beforeHook = lookups.length;
        resumed = true;
        expect(h.adapter.isBoundSession(BOUND, null)).toBe(true);
        expect(h.adapter.isBoundSession(BOUND, null)).toBe(true);
        expect(h.adapter.isBoundSession(OTHER, null)).toBe(false);
        expect(lookups).toHaveLength(beforeHook);
        finish(null);
        await settle();
        await settle();

        expect(lookups).toHaveLength(beforeHook + 1);
        expect(lookups.every((id) => id === BOUND)).toBe(true);
        expect(h.adapter.session.socketPath).toBe(RESUMED.socketPath);
        expect(h.adapter.describe().session.reachable).toBe(true);
      });

      it("relocates on the first valid hook that supplies the missing bound session ID", async () => {
        const { h, watched, lookups, settle } = following(() => Promise.resolve(RESUMED), { ...SESSION, sessionId: null });
        watched[0]?.onChange(false);
        expect(h.adapter.describe().session.reachable).toBe(false);
        expect(h.adapter.isBoundSession(OTHER, "/work/agentvox/nested")).toBe(false);
        expect(lookups).toEqual([]);
        expect(h.adapter.isBoundSession(BOUND, SESSION.cwd)).toBe(true);
        await settle();

        expect(lookups).toEqual([BOUND]);
        expect(h.adapter.session.socketPath).toBe(RESUMED.socketPath);
        expect(h.adapter.describe().session.reachable).toBe(true);
      });

      it.each(["null", "error", "unchanged", "other-session"])("preserves newer positive presence when a stale lookup returns %s", async (result) => {
        let finish: (found: BoundSession | null) => void = () => undefined;
        let fail: (error: Error) => void = () => undefined;
        const { h, watched, lookups, settle } = following(() => new Promise((resolve, reject) => {
          finish = resolve;
          fail = reject;
        }));
        watched[0]?.onChange(false);
        watched[0]?.onChange(true);
        if (result === "error") fail(new Error("discovery failed"));
        else finish(result === "null" ? null : result === "unchanged" ? SESSION : { ...RESUMED, sessionId: OTHER });
        await settle();

        expect(h.adapter.describe().session.reachable).toBe(true);
        expect(h.adapter.session.socketPath).toBe(SESSION.socketPath);
        expect(lookups).toEqual([BOUND]);
        expect(h.logged.filter((e) => e.kind === "session.reachability")).toEqual([]);
      });

      it.each(["other-session", "closed"])("does not replay recovery for %s", async (reason) => {
        let finish: (found: BoundSession | null) => void = () => undefined;
        const { h, watched, lookups, settle } = following(() => new Promise((resolve) => {
          finish = resolve;
        }));
        watched[0]?.onChange(false);
        if (reason === "closed") {
          h.adapter.isBoundSession(BOUND, null);
          h.adapter.close();
        } else expect(h.adapter.isBoundSession(OTHER, null)).toBe(false);
        finish(null);
        await settle();
        await settle();

        expect(lookups).toEqual([BOUND]);
        expect(h.adapter.session.socketPath).toBe(SESSION.socketPath);
        expect(watched).toHaveLength(1);
      });

      it("reads unreachable when the lookup fails", async () => {
        const { h, watched, settle } = following(() => Promise.reject(new Error("claude agents --json failed")));
        watched[0]?.onChange(false);
        await settle();
        expect(h.adapter.describe().session.reachable).toBe(false);
      });

      it("does not apply an old lookup after a clear has replaced the session", async () => {
        let finish: (value: BoundSession | null) => void = () => { throw new Error("lookup did not start"); };
        const lookup = new Promise<BoundSession | null>((resolve) => { finish = resolve; });
        const { h, settle } = following(() => lookup);
        h.adapter.sessionReported();
        const replacement = { ...SESSION, sessionId: OTHER, token: "new-token" };
        h.adapter.followClearedSession(replacement);
        finish({ ...RESUMED, token: "old-token" });
        await settle();
        expect(h.adapter.session).toEqual(replacement);
      });

      it("refreshes the inbox token when the same process reports new credentials", async () => {
        const { h, settle } = following(() => Promise.resolve({ ...SESSION, token: "replacement-token" }));
        h.adapter.sessionReported();
        await settle();
        expect(h.adapter.session.socketPath).toBe(SESSION.socketPath);
        expect(h.adapter.session.token).toBe("replacement-token");
      });

      it("does not adopt the same socket again, or a different session", async () => {
        for (const found of [SESSION, { ...RESUMED, sessionId: OTHER }]) {
          const { h, watched, settle } = following(() => Promise.resolve(found));
          watched[0]?.onChange(false);
          await settle();
          expect(h.adapter.describe().session.reachable).toBe(false);
          expect(h.adapter.session.socketPath).toBe("/tmp/cc-socks/4242.sock");
        }
      });

      it("follows the session when it reports in after reading unreachable", async () => {
        // Gone when its socket vanished; resumed later, its next hook brings it back.
        let resumed = false;
        const { h, watched, settle } = following(() => Promise.resolve(resumed ? RESUMED : null));
        watched[0]?.onChange(false);
        await settle();
        expect(h.adapter.describe().session.reachable).toBe(false);

        resumed = true;
        expect(h.adapter.isBoundSession(BOUND, null)).toBe(true);
        await settle();
        expect(h.adapter.describe().session.reachable).toBe(true);
        expect(h.adapter.session.socketPath).toBe("/tmp/cc-socks/5151.sock");
        expect(h.logged.filter((e) => e.kind === "session.reachability").map((e) => e.data)).toEqual([
          { label: "agentvox", reachable: false },
          { label: "agentvox", reachable: true },
        ]);
      });

      it("looks the session up once at a time, and not for another session's hook", async () => {
        let finish: (found: BoundSession | null) => void = () => undefined;
        const { h, watched, lookups, settle } = following(
          () =>
            new Promise((resolve) => {
              finish = resolve;
            }),
        );
        watched[0]?.onChange(false);
        expect(h.adapter.isBoundSession(BOUND, null)).toBe(true);
        expect(h.adapter.isBoundSession(OTHER, null)).toBe(false);
        expect(lookups).toEqual([BOUND]);
        finish(RESUMED);
        await settle();
        expect(h.adapter.describe().session.reachable).toBe(true);
      });

      it("changes nothing once closed", async () => {
        let finish: (found: BoundSession | null) => void = () => undefined;
        const { h, watched, settle } = following(
          () =>
            new Promise((resolve) => {
              finish = resolve;
            }),
        );
        watched[0]?.onChange(false);
        h.adapter.close();
        finish(RESUMED);
        await settle();
        expect(h.adapter.session.socketPath).toBe("/tmp/cc-socks/4242.sock");
        expect(watched).toHaveLength(1);
        expect(h.logged.filter((e) => e.kind === "session.relocated")).toEqual([]);
      });
    });

    it("announces the bound session's first hook once", () => {
      const h = harness();
      expect(h.adapter.isBoundSession(OTHER, null)).toBe(false);
      expect(h.events).toEqual([]);
      expect(h.adapter.isBoundSession(BOUND, null)).toBe(true);
      expect(h.adapter.isBoundSession(BOUND, null)).toBe(true);
      expect(h.events).toEqual([{ kind: "agent.changed", description: expect.objectContaining({ session: expect.objectContaining({ activitySeen: true }) as unknown }) as unknown }]);
      expect(h.logged.filter((e) => e.kind === "session.first-hook")).toHaveLength(1);
    });

    it("adopts the first session reporting from exactly the bound directory", () => {
      const h = harness({ ...SESSION, sessionId: null });
      expect(h.adapter.isBoundSession("sess-nested", "/work/agentvox/.claude/worktrees/x")).toBe(false);
      expect(h.adapter.isBoundSession("sess-nocwd", null)).toBe(false);
      expect(h.adapter.isBoundSession("sess-new", "/work/agentvox/")).toBe(true);
      expect(h.adapter.session.sessionId).toBe("sess-new");
      expect(h.adapter.describe().session).toMatchObject({ id: "sess-new", activitySeen: true });
      expect(h.events).toEqual([{ kind: "agent.changed", description: h.adapter.describe() }]);
      // Once adopted, only that session is the bound one.
      expect(h.adapter.isBoundSession("sess-other", "/work/agentvox")).toBe(false);
      expect(h.logged.filter((e) => e.kind === "session.adopted")).toHaveLength(1);
    });

    it("adopts the first session to report in when the bound directory is unknown too", () => {
      const h = harness({ ...SESSION, sessionId: null, cwd: null });
      expect(h.adapter.isBoundSession("sess-any", "/anywhere")).toBe(true);
      expect(h.adapter.describe().session.id).toBe("sess-any");
    });
  });

  describe("close", () => {
    it("releases a held permission to the terminal, stops presence and emits nothing more", async () => {
      const h = harness();
      const decisions: PermissionDecision[] = [];
      h.adapter.acceptHookEvent(permissionRequest("abcde", decisions));
      const before = h.events.length;
      h.adapter.close();
      expect(decisions).toEqual([{ behavior: "passthrough" }]);
      expect(h.presenceStopped).toBe(true);
      h.adapter.acceptHookEvent({ kind: "stop", sessionId: BOUND, lastAssistantMessage: "x", stopHookActive: false });
      h.presence(false);
      expect(h.events).toHaveLength(before);
      expect(h.adapter.answerPermission("abcde", { behavior: "allow" })).toBe(false);
      expect(h.adapter.claim(BOUND)).toBeNull();
      await expect(h.adapter.post(spoken("d_1", "x"))).rejects.toThrow(/closed/);
      await expect(h.adapter.postMessage("x")).rejects.toThrow(/closed/);
      expect(await h.adapter.interrupt()).toBe(false);
      expect(h.inbox).toEqual([]);
    });

    it("drops requests still waiting to be claimed", async () => {
      const h = harness();
      attach(h);
      await h.adapter.post(spoken("d_1", "x"));
      h.adapter.close();
      expect(h.adapter.claim(BOUND)).toBeNull();
      expect(h.adapter.withdraw("d_1")).toBe(false);
    });
  });
});

describe("Claude Code delivery policy", () => {
  const request = { id: "d_policy", exchange: [{ speaker: "user" as const, text: "run the tests" }] };
  const window = { id: request.id, windowMs: 10_000 };
  const facts = {
    attemptElapsedMs: 10_000, windowMs: 10_000, sinceHandover: "10000 ms after handover",
    busySilenceMs: null, busyLimitMs: 600_000,
  };

  it("withdraws an offer the reported session never claimed, even when busy", async () => {
    const { adapter } = harness(SESSION, { moduleReported: true });
    await adapter.post(request);
    expect(adapter.deliveryPolicy.onConfirmLapsed(request.id, { ...facts, busySilenceMs: 5 })).toEqual({
      kind: "undelivered", reason: "idle", withdraw: false,
      why: "not confirmed 10000 ms after handover; withdrawn before submission",
    });
    expect(adapter.withdraw(request.id)).toBe(false);
  });

  it("bounds a claimed prompt independently of busy activity and leaves it owned by the host", async () => {
    const { adapter } = harness(SESSION, { moduleReported: true });
    await adapter.post(request);
    // Model host ownership by claiming through the same path as the plugin.
    expect(adapter.claim(BOUND)).toMatchObject({ id: request.id });
    expect(adapter.deliveryPolicy.onInterrupted(request.id)).toBeNull();
    expect(adapter.deliveryPolicy.confirmWindowMs(window, 598_000)).toBe(2_000);
    expect(adapter.deliveryPolicy.onConfirmLapsed(request.id, { ...facts, attemptElapsedMs: 598_000 })).toMatchObject({
      kind: "extend", windowMs: 2_000, refreshWindow: true,
    });
    expect(adapter.deliveryPolicy.confirmWindowMs(window, 600_000)).toBe(0);
    expect(adapter.deliveryPolicy.onConfirmLapsed(request.id, { ...facts, attemptElapsedMs: 600_000, busySilenceMs: 0 })).toMatchObject({
      kind: "stopped-following", reason: "start-timeout",
    });
  });

  it("extends an active listing-bound turn and presumes idle at the silence boundary", () => {
    const { adapter } = harness();
    expect(adapter.deliveryPolicy.confirmWindowMs(window, 900_000)).toBe(10_000);
    expect(adapter.deliveryPolicy.onConfirmLapsed(request.id, { ...facts, busySilenceMs: 599_999 })).toMatchObject({
      kind: "extend", windowMs: 10_000,
    });
    expect(adapter.deliveryPolicy.onConfirmLapsed(request.id, { ...facts, busySilenceMs: 600_000 })).toMatchObject({
      kind: "undelivered", reason: "idle", withdraw: true, presumedIdleMs: 600_000,
    });
  });

  it("settles both withdrawn and host-owned offers without conflating receipt", async () => {
    const { adapter } = harness(SESSION, { moduleReported: true });
    await adapter.post(request);
    expect(adapter.claim(BOUND)).toMatchObject({ id: request.id });
    await adapter.post({ ...request, id: "d_pending" });
    const settlement = adapter.deliveryPolicy.settle("bridge-stopping");
    expect(settlement.reason).toBe("bridge-stopping");
    expect(settlement.delivery("d_pending", "")?.receipt).toBe("none");
    expect(settlement.delivery(request.id, "")?.receipt).toBe("confirmed");
    expect(adapter.claim(BOUND)).toBeNull();
  });
});

describe("Claude Code phrasebook", () => {
  it("keeps queued, started and immediate handover wording distinct", () => {
    const { phrases } = harness().adapter;
    const facts = { id: "d_policy", first: true, received: false, behind: true, readyAtPost: true };
    expect(phrases.name).toBe("Claude");
    expect(phrases.answerLocation).toBe("the terminal");
    expect(phrases.handover(facts)).toEqual({
      queued: true,
      text: 'The request was handed to Claude Code and is queued behind work already in progress; it starts when that finishes. It has not started. If you have not acknowledged it yet, acknowledge it with one short line that says so in the first person, such as "I\'ll get to that once I\'ve finished what I\'m on.", in place of your usual acknowledgement; if you already acknowledged it, say nothing more now. Do not say it is done, noted or added. Claude\'s result will arrive as commentary.',
    });
    expect(phrases.handover({ ...facts, received: true })).toEqual({
      queued: false,
      text: "The request was handed to Claude Code, which is now working on it in the terminal. It is not finished. If you have not acknowledged it yet, say briefly that you are on it; do not say it is done, noted or added. Claude's result will arrive as commentary.",
    });
    expect(phrases.started).toBe("Background only, nothing to say now. The request that was queued is no longer waiting: Claude Code has started on it. It is not finished. Mention this only if asked whether it went through or how it is going.");
  });

  it("distinguishes a spoken result from a silent result with or without an eligible excerpt", () => {
    const { phrases } = harness().adapter;
    expect(phrases.finished(true, "Sam", null)).toBe("Claude finished its turn on this request. What it said is its result; if it asked a question or reported a problem, that is still open.");
    expect(phrases.finished(false, "Sam", null)).toBe("Claude finished its turn on this request without a spoken summary. The full answer is in the terminal. Tell Sam Claude has finished and the answer is in the terminal; do not describe its outcome.");
    expect(phrases.finished(false, "Sam", "All tests passed.")).toBe('Claude finished its turn on this request without a spoken summary. The full answer is in the terminal. It begins: "All tests passed.". Tell Sam Claude has finished and the answer is in the terminal; describe the outcome only as far as that excerpt shows it, and offer to summarize if asked.');
  });
});
