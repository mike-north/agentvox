/**
 * Tests for the bridge's command runner: it runs commands as `execRunCommand` does, and when it is
 * closed no child or stdout reader it owns is left running. Shell children record their pid when
 * ready for signals, and the inherited-stdout fixture records reader closure, so tests can inspect
 * those resources directly.
 *
 * Expected behavior comes from the runner's contract in `src/claude/run-command.ts`: close sends
 * `SIGTERM`, then `SIGKILL` after the grace period, and resolves once every child and stdout reader
 * has settled; a run after close starts nothing.
 *
 * @see https://nodejs.org/api/child_process.html#child_processexecfilefile-args-options-callback
 * @see ../../../../docs/superpowers/specs/2026-12-09-ready-call.md (tab search deadline)
 */
import { ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  COMMAND_STOP_GRACE_MS,
  COMMAND_TIMEOUT_MS,
  createCommandRunner,
  type CommandRunner,
} from "../../src/claude/run-command.js";

const runners: CommandRunner[] = [];
const descendants = new Set<number>();
afterEach(async () => {
  vi.useRealTimers();
  for (const runner of runners.splice(0)) {
    await runner.close();
  }
  for (const pid of descendants) {
    if (alive(pid)) {
      process.kill(pid, "SIGKILL");
    }
  }
  descendants.clear();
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

/** Starts a shell command and returns its pid once any signal setup is in effect. */
async function startShell(
  commands: CommandRunner,
  script: string,
  beforeReady = "",
  signal?: AbortSignal,
): Promise<{ pid: number; result: Promise<string> }> {
  const pidFile = join(mkdtempSync(join(tmpdir(), "vox-cmd-")), "ready-pid");
  const result = commands.run("/bin/sh", ["-c", `${beforeReady}\necho $$ > '${pidFile}'\n${script}`], signal);
  result.catch(() => undefined);
  await vi.waitFor(() => {
    expect(readFileSync(pidFile, "utf8").trim()).toMatch(/^\d+$/);
  });
  return { pid: Number(readFileSync(pidFile, "utf8").trim()), result };
}

/** Process identities written by the inherited-stdout fixture before its direct process exits. */
interface HeldStdoutProcesses {
  readonly direct: number;
  readonly descendant: number;
}

/** Reads the two decimal process ids emitted by the controlled stdout-holder fixture. */
function readHeldStdoutProcesses(path: string): HeldStdoutProcesses {
  const match = /^(\d+):(\d+)$/.exec(readFileSync(path, "utf8"));
  const direct = match?.[1];
  const descendant = match?.[2];
  if (direct === undefined || descendant === undefined) {
    throw new Error("stdout-holder fixture wrote invalid process identities");
  }
  return { direct: Number(direct), descendant: Number(descendant) };
}

/** The resources used to prove that a command run releases an inherited stdout reader. */
interface HeldStdoutCommand {
  readonly readerClosedFile: string;
  readonly result: Promise<string>;
}

/** Yields without using the command deadline timer controlled by the timeout regression test. */
async function yieldToProcessEvents(): Promise<void> {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

/** Waits for an external process condition while Vitest controls only timeout timers. */
async function waitForProcessCondition(condition: () => boolean): Promise<void> {
  while (!condition()) {
    await yieldToProcessEvents();
  }
}

/** Starts a successful direct process whose bounded descendant keeps the command's stdout open. */
async function startHeldStdout(commands: CommandRunner): Promise<HeldStdoutCommand> {
  const fixtureRoot = mkdtempSync(join(tmpdir(), "vox-held-stdout-"));
  const processesFile = join(fixtureRoot, "processes.json");
  const readerClosedFile = join(fixtureRoot, "reader-closed");
  const fixture = fileURLToPath(new URL("fixtures/inherited-stdout-holder.ts", import.meta.url));
  const result = commands.run(process.execPath, ["--import", "tsx", fixture, processesFile, readerClosedFile]);
  result.catch(() => undefined);

  await waitForProcessCondition(() => existsSync(processesFile));
  const processes = readHeldStdoutProcesses(processesFile);
  descendants.add(processes.descendant);
  await waitForProcessCondition(() => !alive(processes.direct));
  await yieldToProcessEvents();
  return { readerClosedFile, result };
}

/** Maximum wait for local process and stream events after the runner has acted. */
const SETTLEMENT_PROOF_MS = 1_000;

/** Observable promise outcome used to prove a run does not remain pending. */
type Settlement =
  | { readonly status: "fulfilled" }
  | { readonly status: "rejected"; readonly message: string }
  | { readonly status: "pending" };

/** Reports whether `promise` settles within the local event-delivery allowance. */
async function settlementWithin(promise: Promise<unknown>): Promise<Settlement> {
  return Promise.race([
    promise.then<Settlement, Settlement>(
      () => ({ status: "fulfilled" }),
      (error: unknown) => ({
        status: "rejected",
        message: error instanceof Error ? error.message : String(error),
      }),
    ),
    new Promise<Settlement>((resolve) => {
      setTimeout(() => {
        resolve({ status: "pending" });
      }, SETTLEMENT_PROOF_MS);
    }),
  ]);
}

describe("createCommandRunner", () => {
  it("resolves with a command's stdout", async () => {
    await expect(runner().run("/bin/sh", ["-c", "echo hello"])).resolves.toBe("hello\n");
  });

  it("rejects by the deadline when an exited command leaves stdout open", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const command = await startHeldStdout(runner());

    await vi.advanceTimersByTimeAsync(COMMAND_TIMEOUT_MS);
    vi.useRealTimers();

    await expect(settlementWithin(command.result)).resolves.toEqual({
      status: "rejected",
      message: `${process.execPath} failed: timed out after ${String(COMMAND_TIMEOUT_MS)} ms`,
    });
    await vi.waitFor(() => {
      expect(readFileSync(command.readerClosedFile, "utf8")).toBe("closed");
    });
  });

  it("closes the reader and rejects a run whose exited command left stdout open", async () => {
    const commands = runner();
    const command = await startHeldStdout(commands);

    await expect(settlementWithin(commands.close())).resolves.toEqual({ status: "fulfilled" });

    await expect(settlementWithin(command.result)).resolves.toMatchObject({ status: "rejected" });
    await vi.waitFor(() => {
      expect(readFileSync(command.readerClosedFile, "utf8")).toBe("closed");
    });
  });

  it("rejects a command that exits non-zero", async () => {
    await expect(runner().run("/bin/sh", ["-c", "exit 3"])).rejects.toThrow("/bin/sh failed");
  });

  it("kills the blocked browser command on cancellation without closing the runner", async () => {
    const commands = runner();
    const deadline = new AbortController();
    const { pid, result } = await startShell(commands, "exec /bin/sleep 30", "trap '' TERM", deadline.signal);
    const kill = vi.spyOn(ChildProcess.prototype, "kill");
    try {
      deadline.abort();
      expect(kill).toHaveBeenCalledWith("SIGKILL");
      await expect(result).rejects.toThrow("the command was cancelled");
      expect(alive(pid)).toBe(false);
      await expect(commands.run("/bin/sh", ["-c", "echo still open"])).resolves.toBe("still open\n");
    } finally {
      kill.mockRestore();
    }
  });

  it("on close, stops a running command and resolves only once it has exited", async () => {
    const commands = runner();
    const { pid, result } = await startShell(commands, "sleep 30");
    expect(alive(pid)).toBe(true);

    await commands.close();

    expect(alive(pid)).toBe(false);
    await expect(result).rejects.toThrow();
  });

  it("sends SIGTERM immediately and SIGKILL at the grace boundary, then waits for exit", async () => {
    const commands = runner();
    const { pid, result } = await startShell(commands, "exec /bin/sleep 30", "trap '' TERM");

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const kill = vi.spyOn(ChildProcess.prototype, "kill");
    const onClosed = vi.fn<() => void>();
    const closing = commands.close().then(onClosed);
    try {
      expect(kill.mock.calls).toEqual([["SIGTERM"]]);
      // Hold escalation delivery so sending SIGKILL and observing child exit are distinct events.
      kill.mockReturnValue(true);
      await vi.advanceTimersByTimeAsync(COMMAND_STOP_GRACE_MS - 1);
      expect(kill.mock.calls).toEqual([["SIGTERM"]]);
      await vi.advanceTimersByTimeAsync(1);
      expect(kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
      expect(alive(pid)).toBe(true);
      expect(onClosed).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
      vi.useRealTimers();
      if (alive(pid)) {
        process.kill(pid, "SIGKILL");
      }
    }

    await closing;
    expect(alive(pid)).toBe(false);
    await expect(result).rejects.toThrow("the command runner closed");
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

  // Regression: stopping a child by aborting its signal sends SIGTERM to pid 0, the caller's own
  // process group, when the child has not spawned yet (a missing binary closed in the same tick).
  it("never signals its own process group when a missing binary is closed in the same tick", async () => {
    const script = `
      import { createCommandRunner } from ${JSON.stringify(fileURLToPath(new URL("../../src/claude/run-command.ts", import.meta.url)))};
      const commands = createCommandRunner();
      commands.run("/nonexistent/vox-no-such-binary", []).catch(() => undefined);
      await commands.close();
      console.log("survived");
    `;
    // Its own session and process group, so a stray group signal can reach nothing but the probe.
    const probe = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      detached: true,
      stdio: ["ignore", "pipe", "inherit"],
      cwd: fileURLToPath(new URL("../..", import.meta.url)),
    });
    let out = "";
    probe.stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
    const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
      probe.once("exit", (c, sig) => { resolve([c, sig]); });
    });
    expect({ code, signal, out: out.trim() }).toEqual({ code: 0, signal: null, out: "survived" });
  });
});
