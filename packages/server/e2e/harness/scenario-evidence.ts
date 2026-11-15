/**
 * Owns scenario files after the runner has classified the checks. Non-passing evidence belongs
 * to the local report, outside the temporary root that teardown removes. It is never rendered
 * or printed: only its directory is returned for the report to name.
 */
import { chmodSync, cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { ScenarioOutcome } from "./report.js";

/** Files and judged events from one completed scenario; the outcome must include teardown checks. */
interface ScenarioFiles {
  readonly runDir: string;
  readonly reportDir: string;
  readonly outcome: ScenarioOutcome;
  readonly keep: boolean;
  readonly events: readonly unknown[];
  readonly transcript: string;
  readonly screen: string;
}

/** @internal Removes passing files unless explicitly kept; names the directory retained otherwise. */
export function settleScenarioFiles(files: ScenarioFiles): string | null {
  let retained: string | null = files.keep ? files.runDir : null;
  if (files.outcome !== "PASS") {
    const parent = join(files.reportDir, "evidence");
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    chmodSync(parent, 0o700);
    retained = join(parent, basename(files.runDir));
    cpSync(files.runDir, retained, { recursive: true, dereference: false });
    chmodSync(retained, 0o700);
    writeFileSync(join(retained, "judged-events.json"), JSON.stringify(files.events, null, 2), { mode: 0o600 });
    writeFileSync(join(retained, "scratch-transcript.jsonl"), files.transcript, { mode: 0o600 });
    writeFileSync(join(retained, "screen.txt"), files.screen, { mode: 0o600 });
  }
  if (!files.keep) rmSync(files.runDir, { recursive: true, force: true });
  return retained;
}
