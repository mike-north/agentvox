/**
 * A scripted shell agent for the call loop: the scenario plays the agent that a shell session
 * serves, through the checkout's own `vox` (`session start`, `listen`, `say`, `session end` and
 * `stop`), exactly as an agent with Bash would run them.
 *
 * It is not responsible for starting or reaching the bridge: every command goes through the
 * runner's `vox` ({@link ScenarioContext.vox}), which aims it at the run's bridge, port and home
 * with no Claude Code markers in its environment. It decides nothing an agent would decide: what
 * to reply and when is the scenario's script. It reads each command's printed result back into
 * the outcome the bridge gave, so a scenario asserts on outcomes rather than on wording.
 *
 * @see ../../../../docs/superpowers/specs/2026-12-02-shell-agent-sessions.md
 * @see ../../../../agent-plugins/agentvox/skills/voice-shell-session/SKILL.md
 */
import { listenResultSchema, SAY_RESULT_TEXT, type SayOutcome } from "@agtvox/contracts";
import { join } from "node:path";
import { execOutcome, type CommandOutcome } from "./system.js";

/** Runs the checkout's `vox` against the run's bridge (the runner's {@link ScenarioContext.vox}). */
export type RunVox = (args: readonly string[], timeoutMs?: number) => Promise<CommandOutcome>;

/**
 * The run's `vox`: the checkout's own `bin/vox`, with the run's bridge home and port, and no
 * Claude Code markers (`CLAUDE*`) in its environment, since the scripted agent is not a Claude
 * Code tool call and `vox session start` refuses to reuse a bridge from one.
 */
export function runVoxFor(checkout: string, bridgeHome: string, port: number, env: NodeJS.ProcessEnv = process.env): RunVox {
  const base = Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith("CLAUDE")));
  return (args, timeoutMs) =>
    execOutcome(join(checkout, "packages/server/bin/vox"), args, {
      env: { ...base, HOME: bridgeHome, VOX_PORT: String(port) },
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
}

/** What `vox say` printed, read back into the bridge's outcome; null when it printed none of them. */
export interface SayResult extends CommandOutcome {
  readonly outcome: SayOutcome | null;
}

/** A request `vox listen` handed the agent: its id and the conversation lines it carried. */
export interface ShellRequest {
  readonly id: string;
  readonly exchange: readonly { readonly speaker: "user" | "voice"; readonly text: string }[];
}

/** How soon the agent listens again after `already-listening` (what `vox listen --follow` waits). */
const ALREADY_LISTENING_RETRY_MS = 250;

/** Text `vox session end` prints when the call could not take the session-end notice yet. */
export const SESSION_END_HELD_PREFIX = "Shell session ended, but the caller has not been told yet";

/** Reads `vox say`'s printed line back into the outcome it reports. */
export function sayOutcomeOf(stdout: string): SayOutcome | null {
  const line = stdout.trim();
  const found = (Object.entries(SAY_RESULT_TEXT) as [SayOutcome, string][]).find(([, text]) => text === line);
  return found === undefined ? null : found[0];
}

/** One shell session, played by the scenario, on the run's bridge. */
export class ShellAgent {
  readonly #vox: RunVox;
  readonly sessionId: string;

  private constructor(vox: RunVox, sessionId: string) {
    this.#vox = vox;
    this.sessionId = sessionId;
  }

  /**
   * Binds a fresh shell session on the run's bridge (`vox session start --json`), which the bridge
   * allows only while no call is starting or up, so a scenario starts one before it places the call.
   */
  static async start(vox: RunVox): Promise<ShellAgent> {
    const started = await vox(["session", "start", "--json"], 30_000);
    if (started.code !== 0) throw new Error(`vox session start exited ${String(started.code)}: ${started.stderr.trim()}`);
    const parsed = JSON.parse(started.stdout.trim().split("\n").at(-1) ?? "") as { sessionId?: unknown };
    if (typeof parsed.sessionId !== "string") throw new Error(`vox session start printed no session id: ${started.stdout.trim()}`);
    return new ShellAgent(vox, parsed.sessionId);
  }

  /**
   * Waits up to `timeoutS` for the oldest request (`vox listen --json`); null when none came. A
   * request already handed out keeps its delivery lease until it completes or the lease expires,
   * and a listen meanwhile is told `already-listening`; like `vox listen --follow`, the agent then
   * listens again shortly, within the same overall wait.
   */
  async listen(timeoutS: number): Promise<ShellRequest | null> {
    const deadline = Date.now() + timeoutS * 1000;
    let out: CommandOutcome;
    for (;;) {
      const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      out = await this.#vox(["listen", "--session", this.sessionId, "--timeout", String(left), "--json"], (left + 15) * 1000);
      if (!(out.code === 6 && out.stderr.includes("already-listening")) || Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, ALREADY_LISTENING_RETRY_MS));
    }
    if (out.code === 3) return null;
    if (out.code !== 0) throw new Error(`vox listen exited ${String(out.code)}: ${out.stderr.trim()}`);
    const parsed = listenResultSchema.parse(JSON.parse(out.stdout.trim()));
    if (parsed.outcome !== "request") throw new Error(`vox listen answered ${parsed.outcome}`);
    return parsed.request;
  }

  /** Replies to request `requestId` (`vox say --session --request`), as the agent's saved reply. */
  async say(requestId: string, text: string): Promise<SayResult> {
    const out = await this.#vox(["say", "--session", this.sessionId, "--request", requestId, "--", text]);
    return { ...out, outcome: sayOutcomeOf(out.stdout) };
  }

  /** Ends the session (`vox session end`); the call stays up. */
  end(): Promise<CommandOutcome> {
    return this.#vox(["session", "end", "--session", this.sessionId]);
  }
}
