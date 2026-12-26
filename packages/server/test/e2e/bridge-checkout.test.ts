/**
 * What `startBridge` hands the bridge it starts: another checkout's own voice-session
 * implementation, and this checkout's command runner that never automates a browser.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import type { LiveCreateParams } from "openai/resources/live/live";
import type { LiveSessionDeps } from "../../src/openai/live-session.js";
import type { AgentVoxServerOptions } from "../../src/server.js";
import { loadLiveSessionForCheckout, startBridge } from "../../e2e/harness/bridge.js";
import { removeScratchDirs, scratchDir } from "./scratch-dirs.js";

// A wrong-checkout regression must fail locally instead of opening a network connection.
vi.mock("../../src/openai/live-session.js", () => ({
  createOpenAiClient: () => { throw new Error("wrong checkout"); },
  connectSideband: () => { throw new Error("wrong checkout"); },
}));

afterAll(removeScratchDirs);

it("loads both live-session functions from the selected checkout", async () => {
  const checkout = scratchDir("checkout-live-session-");
  const dir = join(checkout, "packages/server/src/openai");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "live-session.ts"), `
export function createOpenAiClient(key: string, project: string) { return { marker: "fixture-client", key, project }; }
export function connectSideband(client: { marker: string }, id: string) { return { marker: "fixture-sideband", client, id }; }
`);
  const live = await loadLiveSessionForCheckout(checkout);
  const client = live.createOpenAiClient("fixture-key", "fixture-project");
  expect(client).toMatchObject({ marker: "fixture-client" });
  expect(live.connectSideband(client, "fixture-session")).toMatchObject({ marker: "fixture-sideband", id: "fixture-session" });
});

/** A checkout with just enough server source for `startBridge`; its server keeps its options. */
function launchableCheckout(): string {
  const checkout = scratchDir("checkout-live-launch-");
  const src = join(checkout, "packages/server/src");
  for (const dir of ["openai", "observability", "claude"]) mkdirSync(join(src, dir), { recursive: true });
  writeFileSync(join(src, "server.ts"), `
export class AgentVoxServer {
  constructor(public options: unknown) {}
  listen() { return Promise.resolve(47996); }
  close() { return Promise.resolve(); }
}
`);
  writeFileSync(join(src, "config.ts"), "export const DEFAULT_CONFIG = {};\n");
  writeFileSync(join(src, "observability/event-log.ts"), `
export function newRunId() { return "fixture"; }
export class EventLog { emit() {} close() { return Promise.resolve(); } }
`);
  writeFileSync(join(src, "claude/sessions.ts"), "export function resolveSession() { throw new Error('unused'); }\n");
  writeFileSync(join(src, "env-file.ts"), `
export function readUserEnvFile() { return { values: {} }; }
export function resolveSettings() { return {}; }
export function voiceSettingsFrom() { return { openaiApiKey: "fixture", openaiProjectId: "fixture" }; }
export function rereadVoiceSettings() { return voiceSettingsFrom(); }
`);
  writeFileSync(join(src, "openai/live-session.ts"), `
export function createOpenAiClient() {
  return { live: { create: (params: { session: { instructions: string } }) =>
    Promise.resolve({ session: { id: params.session.instructions }, transport: { type: "webrtc", sdp: "fixture" } }) } };
}
export function connectSideband(_client: unknown, id: string) {
  const listeners: Array<(event: unknown) => void> = [];
  return {
    marker: "fixture-sideband", id, isOpen: true,
    on(name: string, listener: (event: unknown) => void) { if (name === "event") listeners.push(listener); },
    send(command: { event_id: string }) {
      for (const listener of listeners) {
        listener({ type: "session.commentary.appended", client_event_id: command.event_id, start_ms: 200, end_ms: 200 });
        listener({ type: "session.output_transcript.delta", delta: "two, three", start_ms: 180, end_ms: 240 });
      }
    },
    close() { this.isOpen = false; },
  };
}
`);
  return checkout;
}

it.each([
  { voiceInstructions: "addition", expected: "original\naddition" },
  { recordVoiceTimeline: true, expected: "original" },
])("uses the selected checkout's functions in the launcher seam with $expected instructions", async ({ expected, ...options }) => {
  const checkout = launchableCheckout();
  const bridge = await startBridge({ checkout, port: 47996, eventsDir: checkout, home: checkout, liveSessionDeps: null, ...options });
  try {
    // The synthetic server exposes its constructor input to this test only.
    const server = bridge.server as unknown as { options: { liveSessionDeps: LiveSessionDeps } };
    const deps = server.options.liveSessionDeps;
    // The fixture reads only instructions; the rest of the wire request is outside this check.
    const params = { session: { instructions: "original" } } as unknown as LiveCreateParams;
    const created = await deps.createSession(params, { apiKey: "fixture", projectId: "fixture" });
    expect(created.session.id).toBe(expected);
    const sideband = deps.connect("session");
    if (options.recordVoiceTimeline) {
      const listener = vi.fn();
      sideband.on("event", listener);
      const command = { type: "session.commentary.append", event_id: "commentary", delegation_id: null, content: "example" } as const;
      sideband.send(command);
      expect(bridge.voiceTimeline).toEqual([
        { type: "session.commentary.appended", client_event_id: "commentary", start_ms: 200, end_ms: 200 },
        { type: "session.output_transcript.delta", delta: "two, three", start_ms: 180, end_ms: 240 },
        command,
      ]);
      expect(listener).toHaveBeenCalledTimes(2);
      sideband.close();
      expect(sideband.isOpen).toBe(false);
    } else {
      expect(sideband).toMatchObject({ marker: "fixture-sideband", id: "session" });
      expect(bridge.voiceTimeline).toEqual([]);
    }
  } finally {
    await bridge.close();
  }
});

it("bug: hands the bridge a command runner that refuses to automate the developer's browsers", async () => {
  const checkout = launchableCheckout();
  const bridge = await startBridge({ checkout, port: 47996, eventsDir: checkout, home: checkout, liveSessionDeps: null });
  try {
    // The synthetic server exposes its constructor input to this test only.
    const { commands } = (bridge.server as unknown as { options: Pick<AgentVoxServerOptions, "commands"> }).options;
    expect(commands).toBeDefined();
    for (const program of ["pgrep", "osascript"]) {
      await expect(commands?.run(program, [])).rejects.toThrow(/never automates the developer's browsers/);
    }
  } finally {
    await bridge.close();
  }
});
