/**
 * Synthetic band renders isolate presentation from polling. State writes are retained so clock
 * frames and pending cues behave as they do in the engine; a new test owns a fresh state store
 * and deterministic clock. These fixtures never start a session or contact the bridge.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-08-voice-band-states.md
 */
import type { Hook, On } from "claude-code";
import { mock } from "claude-code/testing";

import type { VoiceStatus } from "../../types";

/** A confirmed live call, without attention marks or local presses. */
export const LIVE: VoiceStatus = {
  reachable: true,
  voiceMissing: [],
  boundLabel: "agentvox",
  boundHere: true,
  call: "live",
  muted: false,
  mutePending: false,
  hangUpPending: false,
  pendingTool: null,
  remoteLink: "none",
  health: null,
  requestElsewhere: null,
  calling: null,
  question: null,
  callError: null,
  helpOpen: false,
};

/** Ample rows keep individual help/error rows inspectable; narrow-row tests override geometry. */
export const BAND = {
  plugin: "agentvox",
  component: "AbovePrompt",
  props: {
    hasSurvey: false,
    isWorking: false,
    maxRows: 12,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 12 },
    view: {},
  },
} as const;

/**
 * The engine requests one period at a time. Answer it only after the deterministic wait, and
 * propagate cancellation through the dispatch signal so stopped spinners leave no pending wait.
 * @see Claude Code 2.1.319 SDK ClockWait/TimerCall and shipped testing/mock/mock-clock/hold-of
 */
export function bandClock(on: On) {
  // Reuse the shipped wait responder (including abort disposal) and register it explicitly.
  // All other clock events and all advancement/settling remain owned by mock.clock.
  let every: Hook<"clock.every"> | undefined;
  const clock = mock.clock(
    new Proxy(on, {
      apply(target, receiver, args: unknown[]) {
        if (args[0] === "clock.every") {
          // mock.clock's published registrar passes Hook<"clock.every"> in this slot.
          every = args[1] as Hook<"clock.every">;
          return undefined;
        }
        return Reflect.apply(target, receiver, args);
      },
    }),
    { now: 1_700_000_000_000 },
  );
  on("clock.every", ($, e, next) => {
    if (every === undefined)
      throw new Error("The installed mock clock must supply an interval responder");
    return every($, e, next);
  });
  return clock;
}

/** The stored status may be malformed to exercise the plugin's persisted-state boundary. */
export function seedBand(on: On, initial: unknown) {
  const clock = bandClock(on);
  let status = initial;
  const kept = new Map<string, { value: unknown; version: number }>();
  on("state.get", (_, e) => ({
    value:
      e.key === "status"
        ? { value: status, version: 1 }
        : (kept.get(e.key) ?? { value: null, version: 0 }),
  }));
  on("state.set", (_, e) => {
    const version = (kept.get(e.key)?.version ?? 0) + 1;
    kept.set(e.key, { value: e.value, version });
    if (e.key === "status") status = e.value;
    return { value: { isSet: true as const, version } };
  });
  return {
    clock,
    set: (next: unknown) => {
      status = next;
    },
    stored: (key: string) => kept.get(key)?.value,
  };
}
