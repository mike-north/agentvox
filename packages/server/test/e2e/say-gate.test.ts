/**
 * The say gate records a tool reaching it and holds it until release.
 *
 * @see https://code.claude.com/docs/en/hooks (a PreToolUse command hook that exits 0 allows the call)
 */
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { removeScratchDirs, scratchDir } from "./scratch-dirs.js";

afterAll(removeScratchDirs);

const GATE = join(import.meta.dirname, "../../e2e/harness/say-gate.ts");

/** Runs the gate; resolves with its exit code and how long it ran. */
function runGate(release: string, giveUpMs: number | string, onStarted?: () => void): Promise<{ code: number | null; ms: number }> {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [GATE, release, String(giveUpMs)], { stdio: "ignore" });
    child.on("exit", (code) => { resolve({ code, ms: Date.now() - started }); });
    onStarted?.();
  });
}

describe("the say gate", () => {
  it("returns once the release file appears, not before", async () => {
    const release = join(scratchDir("say-gate"), "release");
    const result = await runGate(release, 20_000, () => setTimeout(() => { writeFileSync(release, "x"); }, 1_000));
    expect(result.code).toBe(0);
    expect(result.ms).toBeGreaterThanOrEqual(900);
    expect(existsSync(`${release}.waiting`)).toBe(true);
  });

  it("gives up and allows the call when nothing releases it", async () => {
    const result = await runGate(join(scratchDir("say-gate"), "never"), 500);
    expect(result.code).toBe(0);
    expect(result.ms).toBeGreaterThanOrEqual(450);
  });

  // Bug: a missing or non-numeric give-up value became NaN, so the gate released at once.
  it.each(["soon", ""])("keeps holding when the give-up value is %j, until released", async (value) => {
    const release = join(scratchDir("say-gate"), "release");
    const result = await runGate(release, value, () => setTimeout(() => { writeFileSync(release, "x"); }, 1_000));
    expect(result.ms).toBeGreaterThanOrEqual(900);
  });
});
