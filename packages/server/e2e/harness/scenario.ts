/**
 * The shape of one call-loop scenario, and the context the runner hands it.
 *
 * A scenario is one file in `e2e/scenarios/` that default-exports a {@link Scenario}: what the user
 * says, which tiers it runs in, what the scratch session may do without a prompt, and a `run`
 * function that drives the call and records assertions through {@link ScenarioContext.check}. The
 * runner owns everything else: the port, the bridge, the browser, the scratch session, the
 * isolation proof, teardown and the report. A scenario never starts or stops a process itself.
 */
import type { LoggedEvent } from "../../src/observability/events.js";
import type { RunningBridge } from "./bridge.js";
import type { HeadlessChrome } from "./chrome.js";
import type { ScratchSession } from "./scratch-session.js";
import type { VoiceStandIn } from "./voice-stand-in.js";

/** Tier A simulates the voice model; Tier B uses the real GPT-Live (local only, costs money). */
export type Tier = "A" | "B";

/** One recorded assertion: what was checked, whether it held, and the evidence either way. */
export interface Check {
  readonly name: string;
  readonly ok: boolean;
  readonly evidence: string;
}

/** What a scenario's `run` gets: the run's parts, and helpers that wait on its telemetry. */
export interface ScenarioContext {
  readonly tier: Tier;
  /** The scripted voice model in Tier A; null in Tier B, where the real model runs. */
  readonly standIn: VoiceStandIn | null;
  readonly bridge: RunningBridge;
  readonly chrome: HeadlessChrome;
  readonly session: ScratchSession;
  /** The checkout whose bridge, page, plugin and `vox mcp` run. */
  readonly checkout: string;
  /** The scratch session's working directory (its branch is what `what-branch` asks about). */
  readonly sessionCwd: string;
  /** Presses Start call on the page and waits until the bridge reports the voice session ready. */
  startCall(): Promise<void>;
  /** Presses End on the page and waits until the bridge reports the call over. */
  hangUp(): Promise<void>;
  /** Waits for the first bridge event (from this run) matching `match`. */
  waitForEvent(what: string, match: (event: LoggedEvent) => boolean, timeoutMs?: number): Promise<LoggedEvent>;
  /** The bridge's surface snapshot, as a diagnostic surface reads it. */
  snapshot(): Promise<unknown>;
  /** Records an assertion. A failed check fails the scenario but lets it carry on collecting evidence. */
  check(name: string, ok: boolean, evidence: string): void;
  /** Adds a line to the report's log excerpts. */
  note(line: string): void;
}

/** One scenario: a file in `e2e/scenarios/` default-exports one of these. */
export interface Scenario {
  /** Kebab-case name, also the file name; selects the scenario on the command line. */
  readonly name: string;
  /** One sentence for the report. */
  readonly summary: string;
  readonly tiers: readonly Tier[];
  /** The user's spoken request: synthesized to the fake microphone, and in Tier A transcribed by the stand-in. */
  readonly utterance: string;
  /** Tools the scratch session may use without a prompt. */
  readonly allowedTools: readonly string[];
  /** Longest the scenario may run, call set-up included. Tier B also caps call time at 90 s. */
  readonly timeoutMs: number;
  run(ctx: ScenarioContext): Promise<void>;
}
