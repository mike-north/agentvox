/**
 * Runs the CLI dispatcher as a subprocess with each suite's scratch environment. The install
 * fixture uses the run's current bundle and exercises lookup through a relative PATH symlink.
 */
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { CLI_BUNDLE, MCP_BUNDLE } from "../support/server-build.js";

/** The checkout dispatcher also copied into the install fixture. */
export const SCRIPT = fileURLToPath(new URL("../../bin/vox", import.meta.url));

/**
 * Output as observed by a caller of the dispatcher. A null code means it exited by signal.
 * @internal
 */
export interface IVoxRunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Overrides for cases that need a specific dispatcher, stdin, or process deadline.
 * @internal
 */
export interface IVoxRunOptions {
  readonly input?: string | Buffer;
  /** The dispatcher to run when the case supplies its own installation. */
  readonly command?: string;
  /** Bounds startup-only probes and reaps their whole process group if shell redirection stalls. */
  readonly timeoutMs?: number;
}

/**
 * Runs the script asynchronously so the test can serve the bridge while its caller is running.
 * Each suite supplies the complete child environment, including a scratch home and test port.
 * @internal
 */
export function runVox(
  args: readonly string[],
  cwd: string,
  env: Record<string, string>,
  opts: IVoxRunOptions = {},
): Promise<IVoxRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(opts.command ?? SCRIPT, args, { cwd, detached: opts.timeoutMs !== undefined, env });
    let timedOut = false;
    const deadline = opts.timeoutMs === undefined ? undefined : setTimeout(() => {
      timedOut = true;
      // A heredoc can block in a fork before exec, so the deadline covers the process group.
      if (child.pid !== undefined) {
        process.kill(-child.pid, "SIGKILL");
      }
    }, opts.timeoutMs);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
    child.on("error", (error) => {
      clearTimeout(deadline);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(deadline);
      if (timedOut) {
        reject(new Error("vox help/usage stalled before exit"));
      } else {
        resolve({ code, stdout, stderr });
      }
    });
    // Commands such as help can exit before reading their input. A closed pipe in that case is
    // part of the caller's normal lifecycle.
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") {
        reject(error);
      }
    });
    child.stdin.end(opts.input ?? "");
  });
}

/**
 * A port the OS reports free right now, before the child binds it.
 * @internal
 */
export async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  await new Promise<void>((resolve) =>
    probe.close(() => {
      resolve();
    }),
  );
  if (address === null || typeof address === "string") {
    throw new Error("no port");
  }
  return address.port;
}

/**
 * Lays out an installed-looking package in a temp directory: a copy of `bin/vox`, and (when
 * `built`) `dist/cli.js` and `dist/mcp/voice-tools.js` as symlinks to the run's bundle of them.
 * Returns the `vox` on a separate PATH directory: a relative symlink to the copy, as
 * `ln -s` onto PATH or a package manager's bin shim would leave it.
 * @internal
 */
export function installFixture({ built }: { built: boolean }): string {
  const root = mkdtempSync(join(tmpdir(), "agentvox-bin-"));
  const pkg = join(root, "lib", "agentvox");
  mkdirSync(join(pkg, "bin"), { recursive: true });
  copyFileSync(SCRIPT, join(pkg, "bin", "vox"));
  chmodSync(join(pkg, "bin", "vox"), 0o755);
  if (built) {
    mkdirSync(join(pkg, "dist", "mcp"), { recursive: true });
    symlinkSync(CLI_BUNDLE, join(pkg, "dist", "cli.js"));
    symlinkSync(MCP_BUNDLE, join(pkg, "dist", "mcp", "voice-tools.js"));
  }
  mkdirSync(join(root, "bin"));
  const onPath = join(root, "bin", "vox");
  symlinkSync(join("..", "lib", "agentvox", "bin", "vox"), onPath);
  return onPath;
}
