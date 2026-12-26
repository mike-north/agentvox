/**
 * Pins the call fixture's idle clock to transcript activity, including while work is pending.
 * @see https://developers.openai.com/api/docs/guides/live-conversations#managing-idle-sessions
 */
import { expect, it, vi } from "vitest";
import { VoiceStandIn } from "../../e2e/harness/voice-stand-in.js";
import { buildSessionConfig } from "../../src/openai/live-session.js";

vi.mock("../../e2e/harness/werift.js", () => ({
  createPeer: () => Promise.resolve({
    onTrack: { subscribe: () => undefined },
    onDataChannel: { subscribe: () => undefined },
    setRemoteDescription: () => Promise.resolve(),
    setLocalDescription: () => Promise.resolve(),
    createAnswer: () => Promise.resolve({}),
    localDescription: { sdp: "v=0 answer" },
    close: () => Promise.resolve(),
  }),
}));

it("pauses after transcript silence during a pending delegation, and wakes only on input", async () => {
  vi.useFakeTimers();
  const voice = new VoiceStandIn();
  try {
    const { session } = await voice.deps.createSession({
      session: buildSessionConfig({ model: "gpt-live-1.1", voice: "marin", instructions: "", standby: { idleTimeoutS: 60 } }),
      transport: { type: "webrtc", sdp: "v=0 offer" },
    }, { apiKey: "test-key", projectId: "test-project" });
    voice.userSays("Run the build.");
    vi.advanceTimersByTime(15_000);
    const delegation = voice.delegate();
    vi.advanceTimersByTime(45_000);
    expect(voice.record.sent).toContain("session.paused");
    voice.deps.connect(session.id).send({ type: "session.commentary.append", delegation_id: delegation, content: "The build finished." });
    expect(voice.record.sent).not.toContain("session.resumed");
    voice.userSays("Go ahead.");
    expect(voice.record.sent).toContain("session.resumed");
  } finally {
    await voice.close();
    vi.useRealTimers();
  }
});
