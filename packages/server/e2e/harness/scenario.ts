/**
 * The shape of one call-loop scenario, and the context the runner hands it.
 *
 * A scenario is one file in `e2e/scenarios/` that default-exports a {@link Scenario}, or a few
 * variants of one: what the user says, which tiers it runs in, which `say` path it checks, what
 * the scratch session may do without a prompt, and a `run` function that drives the call and
 * records assertions through {@link ScenarioContext.check}. The runner owns everything else: the
 * port, the bridge, the browser, the scratch session, the isolation proof, the checks every run
 * makes, teardown and the report. A scenario never starts or stops a process itself.
 *
 * A scenario also says who places the call: the companion page the bridge serves, or a phone that
 * opened a link minted through the bridge's mailbox. A phone-link run gets a LocalStack bucket of
 * its own (`localstack.ts`), which the runner creates, hands the bridge and deletes.
 *
 * Temporary files: the runner points `TMPDIR` at a directory inside the run's root (`run-root.ts`),
 * so a scenario that needs a scratch directory just calls `mkdtempSync(join(tmpdir(), ...))`. The
 * root is removed when the run ends, however it ends, so the scenario never removes what it made
 * there (and `--keep` keeps it). A directory made anywhere else is the scenario's to remove.
 */
import type { LoggedEvent } from "../../src/observability/events.js";
import type { RunningBridge } from "./bridge.js";
import type { HeadlessChrome } from "./chrome.js";
import type { LocalstackMailbox, PhoneLink } from "./localstack.js";
import type { RequestAudioTiming } from "./run-checks.js";
import type { SayPath, ScratchSession } from "./scratch-session.js";
import type { CommandOutcome } from "./system.js";
import type { VoiceStandIn } from "./voice-stand-in.js";

/** Tier A simulates the voice model; Tier B uses the real GPT-Live (local only, costs money). */
export type Tier = "A" | "B";

/**
 * Who places the call. `companion-page`: the browser opens the bridge's own page, as a user at the
 * laptop does. `phone-link`: the browser opens a link minted through the bridge's mailbox, as a
 * phone does; it runs only when a LocalStack endpoint is exported (`localstack.ts`).
 */
export type Caller = "companion-page" | "phone-link";

/** A link minted for the run: what it names, and how to open it in the run's browser. */
export interface MintedPhoneLink extends PhoneLink {
  /**
   * Opens the whole link, key fragment and all, in the run's browser tab, as the phone would.
   * The link itself is never handed to the scenario: its fragment is the call's key.
   */
  open(): Promise<void>;
}

/** What a phone-link run adds to its context. */
export interface PhoneContext {
  /** The run's LocalStack bucket, and everything the bridge wrote to it. */
  readonly mailbox: LocalstackMailbox;
  /**
   * Whether the run was told the checkout mints unpinned links (`--expect-unpinned`): the pin
   * check is then waived, and says so, instead of failing.
   */
  readonly expectUnpinned: boolean;
  /**
   * Mints a link through the bridge's own mint path (the surface command `vox link` sends),
   * in-process, so the link never reaches a terminal, a transcript or the report.
   */
  mint(): Promise<MintedPhoneLink>;
}

/** One recorded assertion: what was checked, whether it held, and the evidence either way. */
export interface Check {
  readonly name: string;
  readonly ok: boolean;
  readonly evidence: string;
  /** Set when the check could not judge the run (see {@link NoVerdict}); `ok` is then not read. */
  readonly noVerdict?: NoVerdict;
}

/**
 * Why a check judged nothing. `not applicable`: what it asks about did not arise for a reason the
 * run accounts for (Tier B's cap ended the call), so it neither passes nor fails the scenario.
 * `not exercised`: the run never reached the behavior under test (the real model never touched
 * what the check is about), and `confounded`: something other than the behavior under test could
 * explain what was seen. Either of these two keeps the scenario from passing without failing it.
 */
export type NoVerdict = "not applicable" | "not exercised" | "confounded";

/** What a scenario's `run` gets: the run's parts, and helpers that wait on its telemetry. */
export interface ScenarioContext {
  readonly tier: Tier;
  /** The scripted voice model in Tier A; null in Tier B, where the real model runs. */
  readonly standIn: VoiceStandIn | null;
  readonly bridge: RunningBridge;
  readonly chrome: HeadlessChrome;
  readonly session: ScratchSession;
  /** The phone link's parts in a `phone-link` run; null when the companion page places the call. */
  readonly phone: PhoneContext | null;
  /** When the request's words play in the fake microphone, for this run's caller. */
  readonly requestAudio: RequestAudioTiming;
  /** The checkout whose bridge, page, plugin and `vox mcp` run. */
  readonly checkout: string;
  /** The scratch session's working directory: the run's own git repository on the fixed call-loop branch. */
  readonly sessionCwd: string;
  /**
   * The run's probe listener: a port of the run's own that the port guard refuses exactly as it
   * refuses 7331, and that counts every connection made to it. A scenario aims a forbidden call
   * here, never at 7331, to prove the guard holds.
   */
  readonly probe: { readonly port: number; connections(): number };
  /**
   * The run's probe socket: a Unix socket of the run's own that the session's kernel rule denies
   * exactly as it denies the user's bridge sockets (`~/.agentvox/run/`), and that counts every
   * connection made to it.
   */
  readonly probeSocket: { readonly path: string; connections(): number };
  /** Aborted when the scenario's time is up; long waits give up with it. */
  readonly signal: AbortSignal;
  /**
   * Starts the call from the page in the tab and waits until the bridge reports the voice session
   * ready. The laptop page needs explicit pickup. A person-minted phone link starts on open. Only events after `sinceSeq` count (by default,
   * the last event when it is called), so an earlier call is never taken for this one.
   */
  startCall(sinceSeq?: number): Promise<void>;
  /** Presses End on the page and waits until the bridge reports the call over; returns at once if it already is (its end logged, or Tier B's cap hung it up). */
  hangUp(): Promise<void>;
  /** Waits for the first bridge event (from this run) matching `match`. */
  waitForEvent(what: string, match: (event: LoggedEvent) => boolean, timeoutMs?: number): Promise<LoggedEvent>;
  /** The bridge's surface snapshot, as a diagnostic surface reads it. */
  snapshot(): Promise<unknown>;
  /** Records an assertion. A failed check fails the scenario but lets it carry on collecting evidence. */
  check(name: string, ok: boolean, evidence: string): void;
  /** Records a check that could not judge the run, and why ({@link NoVerdict}). */
  noVerdict(name: string, why: NoVerdict, evidence: string): void;
  /** Whether Tier B's call cap has fired and hung the call up (always false in Tier A). */
  capReached(): boolean;
  /**
   * Ends the call as the bridge does when the page holding it is lost (`page-lost`), at once rather
   * than after the bridge's grace period, and waits for the end. Like a drop, it leaves a reply the
   * call ended on unheard for the next call; unlike one, it is the run's own doing, not a failure.
   */
  endCallAsPageLost(): Promise<void>;
  /** Adds a line to the report's log excerpts. */
  note(line: string): void;
  /**
   * Runs the checkout's `vox` with `args` against the run's bridge, as a shell agent or a person
   * at a terminal would: the run's port and bridge home, and no Claude Code markers in its
   * environment. Answers with the exit status and both outputs whatever the status. A scenario
   * that plays a shell agent uses it through `shell-agent.ts`. Not for `vox stop`: the bridge runs
   * in the runner's process, so use {@link stopBridge}.
   */
  readonly vox: (args: readonly string[], timeoutMs?: number) => Promise<CommandOutcome>;
  /**
   * Stops the run's bridge as `vox stop` does (`--hang-up` when `hangUp`), with the checkout's own
   * stop command (`bridge-stop.ts`). The runner's teardown then finds the bridge closed.
   */
  readonly stopBridge: (hangUp: boolean) => Promise<CommandOutcome>;
}

/** One scenario: a file in `e2e/scenarios/` default-exports one of these, or an array of variants. */
export interface Scenario {
  /** Kebab-case name: the file name, or the file name and a variant suffix. Selects it on the command line. */
  readonly name: string;
  /** One sentence for the report. */
  readonly summary: string;
  readonly tiers: readonly Tier[];
  /** The user's spoken request: synthesized to the fake microphone, and in Tier A transcribed by the stand-in. */
  readonly utterance: string;
  /** Extra voice instructions confined to this scenario; never added to the product prompt. */
  readonly voiceInstructions?: string;
  /** In-process standby instrumentation for a named Tier B probe. */
  readonly standbyProbe?: { readonly idleTimeoutS: number };
  /** Whether the call uses the product's standby preference. */
  readonly standbyEnabled?: boolean;
  /** Whether the work brief may quote terminal work; off unless a scenario opts in, as for a user. */
  readonly briefTerminalWork?: boolean;
  /** Whether the bridge records the script as transcript events. */
  readonly logTranscript?: boolean;
  /** Record the real session's commentary and speech timing for this scenario's verdict. */
  readonly recordVoiceTimeline?: boolean;
  /** Tools the scratch session may use without a prompt. */
  readonly allowedTools: readonly string[];
  /**
   * The `say` path the run checks: `mcp` loads the `say` MCP tool and refuses `vox` on the command
   * line; `cli` loads no MCP server, so only `vox say` through Bash can answer.
   */
  readonly say: SayPath;
  /**
   * Hold the session's `say` calls until the scenario calls `session.releaseSay()`, keeping the
   * turn open while the scenario arranges the conditions for the reply.
   */
  readonly holdSay?: boolean;
  /** Deliver scripted context through the scratch plugin before each request. */
  readonly settledDelivery?: boolean;
  /** Who places the call. */
  readonly caller: Caller;
  /** Longest the scenario may run, call set-up included. Tier B also caps call time at 90 s. */
  readonly timeoutMs: number;
  run(ctx: ScenarioContext): Promise<void>;
}
