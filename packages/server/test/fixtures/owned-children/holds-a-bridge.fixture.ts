/**
 * A test that starts a real `vox start` bridge, as the CLI UATs do, and then never finishes on its
 * own: it waits until its timeout, or until the run around it is interrupted or killed. It stops
 * its bridge only in `finally`, which is exactly what such a test cannot count on.
 *
 * Driven by `test/support/owned-children.test.ts` through the environment:
 * `FIXTURE_BRIDGE_PORT` (a free test port), `FIXTURE_MARKER` (a directory, passed as the bridge's
 * `--cwd` so its command line is recognisable), `FIXTURE_READY` (where the bridge's and this
 * worker's pids are written once the bridge serves) and `FIXTURE_TIMEOUT_MS`.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "vitest";
import { own } from "../../support/owned-children.js";
import { privateHome } from "../../support/private-home.js";
// The driving run's bundle: this fixture's own run has no global setup, but inherits its root.
import { CLI_BUNDLE } from "../../support/server-build.js";

const SERVER_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

/** Reads a required setting from the driving test. */
function setting(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} is not set`);
  return value;
}

it("holds a bridge until the run ends", { timeout: Number(setting("FIXTURE_TIMEOUT_MS")) }, async () => {
  // The bridge looks its session up when the socket is absent; a fake `claude` answers no sessions.
  const bin = mkdtempSync(join(tmpdir(), "agentvox-no-sessions-"));
  writeFileSync(join(bin, "claude"), "#!/bin/sh\necho '[]'\n", { mode: 0o755 });
  const bridge = own(
    spawn(
      process.execPath,
      [
        CLI_BUNDLE,
        "start",
        "--port",
        setting("FIXTURE_BRIDGE_PORT"),
        "--no-open",
        "--socket",
        join(mkdtempSync(join(tmpdir(), "agentvox-sock-")), "absent.sock"),
        "--session-id",
        "uat-session",
        "--cwd",
        setting("FIXTURE_MARKER"),
      ],
      {
        cwd: SERVER_ROOT,
        env: { PATH: `${bin}:${process.env["PATH"] ?? "/usr/bin:/bin"}`, HOME: privateHome(), VOX_USER_NAME: "" },
      },
    ),
  );
  try {
    await new Promise<void>((resolve, reject) => {
      let stdout = "";
      bridge.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
        if (stdout.includes("companion page: ")) resolve();
      });
      bridge.on("close", (code) => {
        reject(new Error(`the bridge exited (${String(code)}) before serving`));
      });
    });
    writeFileSync(setting("FIXTURE_READY"), JSON.stringify({ bridge: bridge.pid, worker: process.pid }));
    // Longer than any run that drives this fixture: the run ends first, by timeout or by signal.
    await new Promise((resolve) => setTimeout(resolve, 600_000));
  } finally {
    bridge.kill("SIGTERM");
  }
});
