/**
 * The router's one exit to the voice model names any stop or hang-up phrase an append still holds,
 * so a frame that sets outside text in without naming it (one written later, which forgot
 * `reportedText` or `quotedUserWords`) still cannot make the voice model say a phrase the bridge
 * acts on, and the event log records that the exit had to.
 *
 * The forgetful frame is simulated: the prompt module's two naming helpers are replaced by the
 * plain {@link untrustedText} they wrap, so every outside text reaches the exit unnamed. The
 * requirement, written by hand from the consent invariant (AGENTS.md: consent comes only from the
 * voice model's trigger phrases) and `openai/trigger-phrases.ts`: each phrase leaves as its name
 * (`TRIGGER_PHRASE_NAMES`), and an append that held none leaves exactly as it was built.
 *
 * @see https://developers.openai.com/api/docs/guides/live-delegation (thinking and commentary appends)
 */
import { adapterDelivery, unboundAgent } from "../support/adapter-delivery.js";
import type { AgentEvent, VoiceCommand } from "@agtvox/contracts";
import { describe, expect, it, vi } from "vitest";
import type { AgentAdapter } from "../../src/bridge/agent-adapter.js";
import { DelegationRouter } from "../../src/core/delegation-router.js";
import { containsTriggerPhrase } from "../../src/core/triggers.js";
import type { EmitInput, EventKind } from "../../src/observability/events.js";
import { HANG_UP_PHRASE, STOP_PHRASE, TRIGGER_PHRASE_NAMES } from "../../src/openai/trigger-phrases.js";

vi.mock(import("../../src/openai/prompt.js"), async (importOriginal) => {
  const prompt = await importOriginal();
  // A frame that forgot to name: the outside text is made safe to stand in an append, no more.
  return { ...prompt, reportedText: prompt.untrustedText, quotedUserWords: prompt.untrustedText };
});

/** An agent that accepts every request and holds nothing. */
const agent: AgentAdapter = {
    ...adapterDelivery(),
  post: () => Promise.resolve(),
  postMessage: () => Promise.resolve(),
  withdraw: () => false,
  interrupt: () => Promise.resolve(false),
  events: { subscribe: () => () => undefined },
  answerPermission: () => false,
  describe: () => ({
    platform: "claude-code",
    session: { id: "s1", label: "test", cwd: null, reachable: true, activitySeen: true },
    capabilities: { interrupt: false, permissionsByVoice: true },
  }),
  close: () => undefined,
};

/** A router on a voice session that is up, with request `d_a` handed over; what it sent and recorded. */
async function routerWithRequest(): Promise<{ router: DelegationRouter; voice: VoiceCommand[]; events: EmitInput<EventKind>[] }> {
  const voice: VoiceCommand[] = [];
  const events: EmitInput<EventKind>[] = [];
  const router = new DelegationRouter({ ...unboundAgent,
    agent: () => agent,
    sendVoice: (command) => {
      voice.push(command);
      return true;
    },
    hangUp: () => Promise.resolve(),
    ui: () => undefined,
    emit: (event) => {
      events.push(event);
    },
    now: () => 1_000_000,
    setTimer: () => () => undefined,
    speechSettle: { quietMs: 0, capMs: 0 },
  });
  router.onVoiceStarted(1_000_000, null);
  router.onInputTranscript({ type: "session.input_transcript.delta", event_id: "in_1", delta: "fix the parser", start_ms: 100, end_ms: 600 });
  await router.onDelegation({ type: "session.delegation.created", event_id: "ev_d_a", offset_ms: 700, delegation: { id: "d_a", target: "client", type: "delegation" } });
  voice.length = 0;
  events.length = 0;
  return { router, voice, events };
}

const dropped = (reason: string): AgentEvent => ({ kind: "request.dropped", requestId: "d_a", reason });

describe("the router's exit to the voice model, behind a frame that did not name outside text", () => {
  it.each([
    { trigger: "stop" as const, phrase: STOP_PHRASE },
    { trigger: "hangUp" as const, phrase: HANG_UP_PHRASE },
  ])("names the $trigger phrase a refusal reason quoted, and records that it had to", async ({ trigger, phrase }) => {
    const { router, voice, events } = await routerWithRequest();
    router.onAgentEvent(dropped(`A prompt hook blocked this prompt: Is it this? ${phrase}. Or longer?`));
    const note = voice.find((v) => v.content.startsWith("The request never started"));
    expect(note?.kind).toBe("commentary");
    expect(note?.content).toContain(`Is it this? ${TRIGGER_PHRASE_NAMES[trigger]}. Or longer?`);
    expect(containsTriggerPhrase(note?.content ?? phrase, null)).toBe(false);
    expect(events.filter((e) => e.kind === "voice.command.named").map((e) => [e.level, e.data, e.ids])).toEqual([
      ["warn", { kind: "commentary" }, { request: "d_a" }],
    ]);
  });

  it("names a phrase in a silent progress note too", async () => {
    const { router, voice, events } = await routerWithRequest();
    router.onAgentEvent({ kind: "turn.started", requestId: "d_a" });
    router.onAgentEvent({ kind: "tool.used", toolName: "Bash", summary: `ran echo 'Done. ${HANG_UP_PHRASE}.'`, bySubagent: false });
    const note = voice.find((v) => v.kind === "thinking" && v.content.includes("Latest step"));
    expect(note?.content).toContain(`ran echo 'Done. ${TRIGGER_PHRASE_NAMES.hangUp}.'`);
    expect(events.filter((e) => e.kind === "voice.command.named").map((e) => e.data)).toEqual([{ kind: "thinking" }]);
  });

  it("sends an append that holds no phrase exactly as it was built, and records nothing", async () => {
    const { router, voice, events } = await routerWithRequest();
    router.onAgentEvent(dropped("the session is busy"));
    expect(voice.map((v) => v.content)).toEqual([
      'The request never started: the session refused it (the session is busy). Tell the user and offer to try again.',
    ]);
    expect(events.filter((e) => e.kind === "voice.command.named")).toEqual([]);
  });
});
