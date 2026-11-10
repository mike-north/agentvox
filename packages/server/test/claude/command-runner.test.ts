/**
 * Tests for the bridge's command runner: it runs commands as `execRunCommand` does, and when it is
 * closed no child it started is left running. Each child is a real `/bin/sh` that records its own
 * pid, so a test can check that the process is gone rather than trusting the runner's word.
 *
 * Expected behavior comes from the runner's contract in `src/claude/run-command.ts`: close sends
 * `SIGTERM`, then `SIGKILL` after the grace period, and resolves once every child has exited; a
 * run after close starts nothing.
 *
 * @see https://nodejs.org/api/child_process.html#child_processexecfilefile-args-options-callback
 */
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COMMAND_STOP_GRACE_MS, createCommandRunner, type CommandRunner } from "../../src/claude/run-command.js";

const runners: CommandRunner[] = [];
afterEach(async () => {
  for (const runner of runners.splice(0)) await runner.close();
});

function runner(): CommandRunner {
  const created = createCommandRunner();
  runners.push(created);
  return created;
}

/** Whether a process with `pid` exists. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Starts `script` under `/bin/sh` through `commands`, and resolves with its pid once it has recorded it. */
async function startShell(commands: CommandRunner, script: string): Promise<{ pid: number; result: Promise<string> }> {
  const pidFile = join(mkdtempSync(join(tmpdir(), "vox-cmd-")), "pid");
  const result = commands.run("/bin/sh", ["-c", `echo $$ > '${pidFile}'; ${script}`]);
  result.catch(() => undefined);
  await vi.waitFor(() => {
    expect(readFileSync(pidFile, "utf8").trim()).toMatch(/^\d+$/);
  });
  return { pid: Number(readFileSync(pidFile, "utf8").trim()), result };
}

describe("createCommandRunner", () => {
  it("resolves with a command's stdout", async () => {
    await expect(runner().run("/bin/sh", ["-c", "echo hello"])).resolves.toBe("hello\n");
  });

  it("rejects a command that exits non-zero", async () => {
    await expect(runner().run("/bin/sh", ["-c", "exit 3"])).rejects.toThrow("/bin/sh failed");
  });

  it("on close, stops a running command and resolves only once it has exited", async () => {
    const commands = runner();
    const { pid, result } = await startShell(commands, "sleep 30");
    expect(alive(pid)).toBe(true);

    await commands.close();

    expect(alive(pid)).toBe(false);
    await expect(result).rejects.toThrow();
  });

  it("kills a command that ignores SIGTERM once the grace period has passed", async () => {
    const commands = runner();
    const { pid } = await startShell(commands, `trap '' TERM; while :; do sleep 0.05; done`);
    const started = Date.now();

    await commands.close();

    expect(alive(pid)).toBe(false);
    expect(Date.now() - started).toBeGreaterThanOrEqual(COMMAND_STOP_GRACE_MS - 50);
  });

  it("starts nothing once closed", async () => {
    const commands = runner();
    await commands.close();
    const marker = join(mkdtempSync(join(tmpdir(), "vox-cmd-")), "ran");

    await expect(commands.run("/bin/sh", ["-c", `touch '${marker}'`])).rejects.toThrow("the command runner is closed");

    await new Promise((r) => setTimeout(r, 100));
    expect(existsSync(marker)).toBe(false);
  });

  it("closes at once when nothing is running, and a second close is harmless", async () => {
    const commands = runner();
    await commands.run("/bin/sh", ["-c", "true"]);
    await commands.close();
    await expect(commands.close()).resolves.toBeUndefined();
  });

  it("closes despite a command whose binary is missing", async () => {
    const commands = runner();
    await expect(commands.run("/nonexistent/vox-no-such-binary", [])).rejects.toThrow();
    await expect(commands.close()).resolves.toBeUndefined();
  });
});
