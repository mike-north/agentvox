/**
 * Tests for the delegation router: the state machine between GPT-Live, Claude Code and the
 * browser. Expected append payloads follow the GPT-Live delegation guide (client mode: results
 * flow back via thinking/commentary appends keyed by delegation id) and the design document's
 * voice-intent rules (verdicts only from the voice model's trigger phrases).
 *
 * @see https://developers.openai.com/api/docs/guides/live-delegation
 * @see https://developers.openai.com/api/docs/guides/live-prompting
 * @see ../../../../docs/superpowers/specs/2026-10-30-voice-claude-design.md
 */
import type {
  DelegationCreatedEvent,
  InputTranscriptDeltaEvent,
  OutputTranscriptDeltaEvent,
} from "openai/resources/live/live";
import { describe, expect, it } from "vitest";
import type { ClaudeEvent, PermissionDecision, UiEvent, VoiceCommand } from "../../src/core/contracts.js";
import { renderDelegationEnvelope } from "../../src/core/contracts.js";
import { DelegationRouter, QUEUED_STOP_MESSAGE } from "../../src/core/delegation-router.js";
import { approvalPhrase, STOP_PHRASE } from "../../src/openai/prompt.js";

interface Harness {
  router: DelegationRouter;
  readonly posted: string[];
  readonly voice: VoiceCommand[];
  readonly ui: UiEvent[];
  readonly timers: { fn: () => void; ms: number; cancelled: boolean }[];
  interruptResult: boolean;
  postShouldFail: boolean;
  nowMs: number;
}

function harness(): Harness {
  const h: Harness = {
    posted: [],
    voice: [],
    ui: [],
    timers: [],
    interruptResult: false,
    postShouldFail: false,
    nowMs: 1_000_000,
    router: undefined as unknown as DelegationRouter,
  };
  h.router = new DelegationRouter({
    postToClaude: (text) => {
      if (h.postShouldFail) return Promise.reject(new Error("socket refused"));
      h.posted.push(text);
      return Promise.resolve();
    },
    sendVoice: (command) => {
      h.voice.push(command);
      return true;
    },
    interruptClaude: () => Promise.resolve(h.interruptResult),
    ui: (event) => {
      h.ui.push(event);
    },
    now: () => h.nowMs,
    setTimer: (fn, ms) => {
      const entry = { fn, ms, cancelled: false };
      h.timers.push(entry);
      return () => {
        entry.cancelled = true;
      };
    },
    pickCodeword: () => "maple",
    toolProgressThrottleMs: 5_000,
    permissionHoldMs: 20_000,
  });
  return h;
}

function inputDelta(delta: string, start: number, end: number): InputTranscriptDeltaEvent {
  return { type: "session.input_transcript.delta", event_id: `in_${String(start)}`, delta, start_ms: start, end_ms: end };
}

function outputDelta(delta: string, start: number, end: number): OutputTranscriptDeltaEvent {
  return { type: "session.output_transcript.delta", event_id: `out_${String(start)}`, delta, start_ms: start, end_ms: end };
}

function delegation(id: string, offset: number): DelegationCreatedEvent {
  return {
    type: "session.delegation.created",
    event_id: `ev_${id}`,
    offset_ms: offset,
    delegation: { id, target: "client", type: "delegation" },
  };
}

function permissionEvent(requestId: string, decisions: PermissionDecision[]): ClaudeEvent {
  return {
    kind: "permission_request",
    sessionId: "s1",
    requestId,
    toolName: "Bash",
    description: "run `pnpm test`",
    resolve: (decision) => {
      decisions.push(decision);
    },
  };
}

function toolUsed(summary: string): ClaudeEvent {
  return { kind: "tool_used", sessionId: "s1", toolName: "Edit", summary };
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0));
}

describe("DelegationRouter", () => {
  it("posts the spoken request since the last delegation as an envelope and acknowledges quietly", async () => {
    const h = harness();
    h.router.onInputTranscript(inputDelta("Please refactor", 1000, 1600));
    h.router.onInputTranscript(inputDelta(" the parser module", 1650, 2400));
    await h.router.onDelegation(delegation("d_1", 2500));

    expect(h.posted).toEqual([renderDelegationEnvelope("d_1", "Please refactor the parser module")]);
    expect(h.voice).toHaveLength(1);
    expect(h.voice[0]).toMatchObject({ kind: "thinking", delegationId: "d_1" });
    expect(h.router.status().activeDelegationId).toBe("d_1");
  });

  it("scopes a second delegation to speech after the first one", async () => {
    const h = harness();
    h.router.onInputTranscript(inputDelta("first thing", 1000, 1500));
    await h.router.onDelegation(delegation("d_1", 1600));
    h.router.onInputTranscript(inputDelta("second thing", 5000, 5500));
    await h.router.onDelegation(delegation("d_2", 5600));
    expect(h.posted[1]).toBe(renderDelegationEnvelope("d_2", "second thing"));
  });

  it("keeps sessions apart by epoch and resumes an interrupted request after a hang-up", async () => {
    // Regression: timelines restart at 0 ms per session, so stale fragments interleaved.
    const h = harness();
    h.router.onVoiceStarted(1_000_000);
    h.router.onInputTranscript(inputDelta("you're sending tiny", 1000, 1500));
    h.router.onInputTranscript(inputDelta(" HTTP requests", 1600, 2400));
    await h.router.onDelegation(delegation("d_1", 2500));
    h.router.onInputTranscript(inputDelta("and also", 4000, 4500)); // call drops here
    h.router.onVoiceEnded();
    h.router.onVoiceStarted(1_030_000);
    h.router.onInputTranscript(inputDelta("I am talking", 1050, 1550));
    h.router.onInputTranscript(inputDelta(" to you normally", 1650, 2450));
    await h.router.onDelegation(delegation("d_2", 2600));
    expect(h.posted[1]).toBe(renderDelegationEnvelope("d_2", "and also I am talking to you normally"));
  });

  it("forgets everything when the conversation is ended, unlike a hang-up", async () => {
    const h = harness();
    h.router.onVoiceStarted(1_000_000);
    h.router.onInputTranscript(inputDelta("old request", 1000, 1500));
    h.router.onInputTranscript(inputDelta(" and a tail", 4000, 4500));
    h.router.endConversation();
    h.router.onVoiceEnded();
    h.router.onVoiceStarted(1_030_000);
    h.router.onInputTranscript(inputDelta("new request", 1000, 1500));
    await h.router.onDelegation(delegation("d_1", 1600));
    expect(h.posted).toEqual([renderDelegationEnvelope("d_1", "new request")]);
  });

  it("briefs a resumed session silently with the retained conversation", async () => {
    const h = harness();
    h.router.onVoiceStarted(1_000_000);
    h.router.onVoiceReady(); // first session: nothing to resume
    expect(h.voice).toHaveLength(0);
    expect(h.posted).toHaveLength(0);
    h.router.onInputTranscript(inputDelta("fix the parser", 1000, 1500));
    await h.router.onDelegation(delegation("d_1", 1600));
    h.router.onOutputTranscript(outputDelta("On it.", 2000, 2500));
    h.router.onVoiceEnded();
    h.router.onVoiceStarted(1_030_000);
    h.router.onVoiceReady();
    await flushMicrotasks();
    const recap = h.voice.at(-1);
    expect(recap).toMatchObject({ kind: "instructions" });
    expect(recap?.content).toContain('- "fix the parser"');
    expect(recap?.content).toContain('The last thing you said: "On it."');
    expect(recap?.content).toMatch(/Do not announce or summarize/);
    expect(h.posted).toHaveLength(1); // only the delegation; nothing posted to Claude on resume
  });

  it("does not brief a session after the conversation was ended", () => {
    const h = harness();
    h.router.onVoiceStarted(1_000_000);
    h.router.onInputTranscript(inputDelta("old", 1000, 1500));
    h.router.endConversation();
    h.router.onVoiceEnded();
    h.router.onVoiceStarted(1_030_000);
    h.router.onVoiceReady();
    expect(h.voice).toHaveLength(0);
    expect(h.posted).toHaveLength(0);
  });

  it("ignores non-client delegations", async () => {
    const h = harness();
    await h.router.onDelegation({ ...delegation("d_r", 100), delegation: { id: "d_r", target: "responses", type: "delegation" } });
    expect(h.posted).toEqual([]);
    expect(h.voice).toEqual([]);
  });

  it("tells the voice model when the post fails and clears the active delegation", async () => {
    const h = harness();
    h.postShouldFail = true;
    h.router.onInputTranscript(inputDelta("do a thing", 100, 600));
    await h.router.onDelegation(delegation("d_1", 700));
    expect(h.voice[0]).toMatchObject({ kind: "commentary", delegationId: "d_1" });
    expect(h.voice[0]?.content).toContain("socket refused");
    expect(h.router.status().activeDelegationId).toBeNull();
  });

  it("speaks `say` as commentary and suppresses the stop-without-summary note", async () => {
    const h = harness();
    h.router.onInputTranscript(inputDelta("list the files", 100, 600));
    await h.router.onDelegation(delegation("d_1", 700));
    h.voice.length = 0;
    h.router.onClaudeEvent({ kind: "say", sessionId: "s1", text: "Three files, all TypeScript." });
    h.router.onClaudeEvent({ kind: "stop", sessionId: "s1", lastAssistantMessage: "```json\n{...}\n```", stopHookActive: false });
    expect(h.voice).toEqual([{ kind: "commentary", delegationId: "d_1", content: "Three files, all TypeScript." }]);
    expect(h.router.status().activeDelegationId).toBeNull();
  });

  it("adds a quiet excerpt when Claude finishes without saying anything", async () => {
    const h = harness();
    h.router.onInputTranscript(inputDelta("list the files", 100, 600));
    await h.router.onDelegation(delegation("d_1", 700));
    h.voice.length = 0;
    h.router.onClaudeEvent({ kind: "stop", sessionId: "s1", lastAssistantMessage: "Here is   the list:\n- a.ts\n- b.ts", stopHookActive: false });
    expect(h.voice).toHaveLength(1);
    expect(h.voice[0]?.kind).toBe("thinking");
    expect(h.voice[0]?.content).toContain('"Here is the list: - a.ts - b.ts"');
  });

  it("ignores Claude turns that were not delegated by voice", () => {
    const h = harness();
    h.router.onClaudeEvent(toolUsed("edited a.ts"));
    h.router.onClaudeEvent({ kind: "stop", sessionId: "s1", lastAssistantMessage: "done", stopHookActive: false });
    expect(h.voice).toEqual([]);
  });

  it("throttles tool progress to one thinking append per window", async () => {
    const h = harness();
    h.router.onInputTranscript(inputDelta("fix it", 100, 600));
    await h.router.onDelegation(delegation("d_1", 700));
    h.voice.length = 0;
    h.router.onClaudeEvent(toolUsed("edited a.ts"));
    h.nowMs += 1_000;
    h.router.onClaudeEvent(toolUsed("edited b.ts"));
    h.nowMs += 5_000;
    h.router.onClaudeEvent(toolUsed("ran `pnpm test`"));
    expect(h.voice.map((v) => v.content)).toEqual(["Claude edited a.ts.", "Claude ran `pnpm test`."]);
  });

  it("publishes present to the whiteboard and briefs the voice model", () => {
    const h = harness();
    const board = { title: "Modules", summary: "Three modules, parser feeds emitter.", markdown: null, mermaid: "graph TD; A-->B", updatedAt: "2026-10-30T00:00:00.000Z" };
    h.router.onClaudeEvent({ kind: "present", sessionId: null, board });
    expect(h.ui).toContainEqual({ kind: "whiteboard", board });
    expect(h.voice[0]).toMatchObject({ kind: "thinking", delegationId: null });
    expect(h.voice[0]?.content).toContain("Modules");
    expect(h.router.whiteboard()).toEqual(board);
  });

  describe("permissions", () => {
    it("announces, instructs with the codeword, and approves on the voice model's phrase", async () => {
      const h = harness();
      const decisions: PermissionDecision[] = [];
      h.router.onClaudeEvent(permissionEvent("abcde", decisions));
      expect(h.voice[0]).toMatchObject({ kind: "commentary" });
      expect(h.voice[0]?.content).toContain("run `pnpm test`");
      expect(h.voice[1]).toMatchObject({ kind: "instructions" });
      expect(h.voice[1]?.content).toContain(approvalPhrase("maple"));
      expect(h.router.status().pendingPermission?.requestId).toBe("abcde");

      h.router.onOutputTranscript(outputDelta(`${approvalPhrase("maple")}. `, 100, 500));
      await flushMicrotasks();
      expect(decisions).toEqual([{ behavior: "allow" }]);
      expect(h.router.status().pendingPermission).toBeNull();
      expect(h.timers[0]?.cancelled).toBe(true);
    });

    it("does not approve on the user's words or a wrong codeword", () => {
      const h = harness();
      const decisions: PermissionDecision[] = [];
      h.router.onClaudeEvent(permissionEvent("abcde", decisions));
      h.router.onInputTranscript(inputDelta("yes approve it, approving maple", 100, 900));
      h.router.onOutputTranscript(outputDelta("Approving falcon. ", 1000, 1500));
      expect(decisions).toEqual([]);
    });

    it("denies on the denial phrase", () => {
      const h = harness();
      const decisions: PermissionDecision[] = [];
      h.router.onClaudeEvent(permissionEvent("abcde", decisions));
      h.router.onOutputTranscript(outputDelta("Denying maple. ", 100, 500));
      expect(decisions).toEqual([{ behavior: "deny", message: "Mike declined this action by voice." }]);
    });

    it("falls a second concurrent request through to the terminal", () => {
      const h = harness();
      const first: PermissionDecision[] = [];
      const second: PermissionDecision[] = [];
      h.router.onClaudeEvent(permissionEvent("aaaaa", first));
      h.router.onClaudeEvent(permissionEvent("bbbbb", second));
      expect(second).toEqual([{ behavior: "passthrough" }]);
      expect(first).toEqual([]);
    });

    it("hands over to the terminal when the hold expires", () => {
      const h = harness();
      const decisions: PermissionDecision[] = [];
      h.router.onClaudeEvent(permissionEvent("abcde", decisions));
      const hold = h.timers.find((t) => t.ms === 20_000);
      expect(hold).toBeDefined();
      hold?.fn();
      expect(h.router.status().pendingPermission).toBeNull();
      expect(h.voice.at(-1)).toMatchObject({ kind: "instructions" });
      // The hook receiver answers the HTTP response itself on timeout; the router must not.
      expect(decisions).toEqual([]);
    });

    it("skips the duplicate permission_prompt notification while a request is pending", () => {
      const h = harness();
      h.router.onClaudeEvent(permissionEvent("abcde", []));
      const before = h.voice.length;
      h.router.onClaudeEvent({ kind: "notification", sessionId: "s1", notificationType: "permission_prompt", message: "Claude needs your permission" });
      expect(h.voice).toHaveLength(before);
    });
  });

  describe("stop", () => {
    it("interrupts Claude when the voice model says the stop phrase and Escape works", async () => {
      const h = harness();
      h.interruptResult = true;
      h.router.onInputTranscript(inputDelta("refactor everything", 100, 900));
      await h.router.onDelegation(delegation("d_1", 1000));
      h.router.onOutputTranscript(outputDelta(`Okay, ${STOP_PHRASE}. `, 2000, 2500));
      await flushMicrotasks();
      expect(h.voice.at(-1)?.content).toContain("interrupted");
      expect(h.router.status().activeDelegationId).toBeNull();
      expect(h.posted).toHaveLength(1);
    });

    it("queues a stop message when no interrupt path exists", async () => {
      const h = harness();
      h.router.onOutputTranscript(outputDelta(STOP_PHRASE, 2000, 2500));
      // Sentence has no terminator yet: the quiet-flush timer must deliver it.
      expect(h.posted).toEqual([]);
      const quiet = h.timers.find((t) => !t.cancelled && t.ms === 700);
      expect(quiet).toBeDefined();
      quiet?.fn();
      await flushMicrotasks();
      expect(h.posted).toEqual([QUEUED_STOP_MESSAGE]);
      expect(h.voice.at(-1)?.content).toContain("queued");
    });

    it("does not stop on a sentence that merely mentions stopping", async () => {
      const h = harness();
      h.router.onOutputTranscript(outputDelta("I am not stopping Claude now, it is still working. ", 0, 900));
      await flushMicrotasks();
      expect(h.posted).toEqual([]);
    });
  });
});
