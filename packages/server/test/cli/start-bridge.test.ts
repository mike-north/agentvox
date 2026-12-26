/**
 * UAT for the plugin's `start-bridge.sh`, which the band's Call (and `/agentvox:vox`) runs when no
 * bridge answers: the real script runs as a subprocess, as the hooks module's `$.process.run`
 * runs it, with fake `curl` and `vox` first on `PATH`. No real bridge is contacted (the fake
 * `curl` answers, on a port that is not the live bridge's 7331), so no test touches a call.
 *
 * Expected behavior, from the one-call-action brief: the script only starts a bridge. It binds
 * the bridge to the session that pressed Call using its session id and inherited inbox
 * environment, starts nothing when a bridge already answers, sends
 * no command and opens no page (the band places the call and raises the page itself), and when
 * the bridge does not come up it fails with a reason a person can act on.
 *
 * @see https://curl.se/docs/manpage.html#-f
 */
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { guardedPath } from "../support/no-real-claude.js";

const SCRIPTS = fileURLToPath(new URL("../../../../agent-plugins/agentvox/scripts/", import.meta.url));

/** Not the live bridge's 7331. */
const PORT = "47332";
const SESSION_ID = "sess-test-1";

/** Answers health checks as a bridge that is up (already, or once the fake vox ran) or down. */
const FAKE_CURL = `#!/usr/bin/env bash
url="\${@: -1}"
printf '%s\\n' "$url" >> "$FAKE_LOG"
case "$url" in
  */api/health)
    if [ "\${FAKE_HEALTHY:-0}" = 1 ] || [ -f "$FAKE_STARTED" ]; then exit 0; fi
    exit 7 ;;
esac
exit 22
`;

/** Records its arguments, one per line; makes the socket directory as the bridge does and marks it started unless told to fail. */
const FAKE_VOX = `#!/usr/bin/env bash
printf '%s\\n' "$@" > "$FAKE_VOX_LOG"
if [ "\${FAKE_VOX_FAILS:-0}" = 1 ]; then
  echo "vox: \${FAKE_CAUSE:-OPENAI_API_KEY is not set; add it to .env}\${FAKE_FINAL_PERIOD:-}" >&2
  exit 1
fi
mkdir -p -m 700 "$HOME/.agentvox/run"
touch "$FAKE_STARTED"
exit 0
`;

interface Scenario {
  readonly healthy?: boolean;
  readonly voxFails?: boolean;
  readonly noVox?: boolean;
  readonly finalPeriod?: boolean;
  readonly cause?: string;
  readonly args?: readonly string[];
}

let dir: string;
/**
 * The script as installed: a copy in a plugin folder of its own, so its fallback to this
 * checkout's build output (a sibling `packages/server`) finds nothing.
 */
let script: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "start-bridge-")));
  mkdirSync(join(dir, "bin"));
  mkdirSync(join(dir, "home"));
  mkdirSync(join(dir, "project"));
  mkdirSync(join(dir, "plugin", "scripts"), { recursive: true });
  script = join(dir, "plugin", "scripts", "start-bridge.sh");
  copyFileSync(join(SCRIPTS, "start-bridge.sh"), script);
  copyFileSync(join(SCRIPTS, "private-socket.sh"), join(dir, "plugin", "scripts", "private-socket.sh"));
  writeFileSync(join(dir, "bin", "curl"), FAKE_CURL);
  chmodSync(join(dir, "bin", "curl"), 0o755);
});

function run(scenario: Scenario = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  if (scenario.noVox !== true) {
    writeFileSync(join(dir, "bin", "vox"), FAKE_VOX);
    chmodSync(join(dir, "bin", "vox"), 0o755);
  }
  if (scenario.healthy === true) mkdirSync(join(dir, "home", ".agentvox", "run"), { recursive: true, mode: 0o700 });
  const env: Record<string, string> = {
    PATH: `${join(dir, "bin")}:${guardedPath(`${dirname(process.execPath)}:/usr/bin:/bin`)}`,
    HOME: join(dir, "home"),
    VOX_PORT: PORT,
    FAKE_LOG: join(dir, "curl.log"),
    FAKE_VOX_LOG: join(dir, "vox.log"),
    FAKE_STARTED: join(dir, "started"),
    FAKE_HEALTHY: scenario.healthy === true ? "1" : "0",
    FAKE_VOX_FAILS: scenario.voxFails === true ? "1" : "0",
    FAKE_FINAL_PERIOD: scenario.finalPeriod === true ? "." : "",
    FAKE_CAUSE: scenario.cause ?? "",
  };
  const args = scenario.args ?? [SESSION_ID, join(dir, "project")];
  return new Promise((resolve, reject) => {
    const child = spawn("bash", [script, ...args], { cwd: dir, env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

/** The arguments the fake vox was started with, or null if it never ran. */
async function voxArgs(): Promise<string[] | null> {
  const file = join(dir, "vox.log");
  // The bridge is started in the background; give it a moment to write its arguments.
  for (let i = 0; i < 50 && !existsSync(file); i += 1) await new Promise((r) => setTimeout(r, 20));
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((l) => l !== "") : null;
}

function curled(): string[] {
  const file = join(dir, "curl.log");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((l) => l !== "") : [];
}

describe("start-bridge.sh", () => {
  it("starts a bridge for the session on the port without opening a browser", async () => {
    const res = await run();
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("started");
    expect(await voxArgs()).toEqual([
      "start",
      "--port",
      PORT,
      "--no-open",
      "--session-id",
      SESSION_ID,
      "--cwd",
      join(dir, "project"),
    ]);
  });

  it("starts nothing when a bridge already answers", async () => {
    const res = await run({ healthy: true });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("running");
    expect(await voxArgs()).toBeNull();
  });

  it("bug: a listener in a socket directory others can enter passes for a running bridge", async () => {
    const socketDir = join(dir, "home", ".agentvox", "run");
    mkdirSync(socketDir, { recursive: true });
    chmodSync(socketDir, 0o777);
    const res = await run({ healthy: true });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("~/.agentvox/run must belong to you and be private");
    expect(curled()).toEqual([]);
    expect(await voxArgs()).toBeNull();
  });

  it("sends no command and asks for nothing but health", async () => {
    await run();
    await voxArgs();
    for (const url of curled()) expect(url).toBe(`http://127.0.0.1:${PORT}/api/health`);
  });

  it("passes no messaging socket or token to the bridge", async () => {
    await run();
    const args = (await voxArgs()) ?? [];
    expect(args).not.toContain("--socket");
    expect(args).not.toContain("--token");
  });

  it("fails with the bridge's own last log lines when it does not come up", async () => {
    const res = await run({ voxFails: true });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("OPENAI_API_KEY is not set");
  });

  it("puts this start's failure before the log tail, ignoring an older failure", async () => {
    const logDir = join(dir, "home", ".agentvox");
    mkdirSync(logDir);
    writeFileSync(join(logDir, "server.log"), "vox: old failure\n");
    const res = await run({ voxFails: true });
    expect(res.code).toBe(1);
    expect(res.stderr.split("\n")[0]).toBe(
      `vox: Agent Vox did not start. OPENAI_API_KEY is not set; add it to .env. See ${join(logDir, "server.log")}.`,
    );
    expect(res.stderr).toContain("Last log lines:");
  });

  it("reports the older bridge diagnosis as the start failure cause", async () => {
    const cause = "Port 47332 is held by what appears to be an older Agent Vox; stop it with that version's vox stop";
    const res = await run({ voxFails: true, cause });
    expect(res.code).toBe(1);
    expect(res.stderr.split("\n")[0]).toBe(`vox: Agent Vox did not start. ${cause}. See ${join(dir, "home", ".agentvox", "server.log")}.`);
  });

  it("reports an unsafe state directory before launching the bridge", async () => {
    const state = join(dir, "home", ".agentvox");
    mkdirSync(state);
    chmodSync(state, 0o777);
    const res = await run();
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("~/.agentvox must belong to you and be private");
    expect(res.stderr).not.toContain("Agent Vox did not start");
    expect(await voxArgs()).toBeNull();
  });

  it("keeps a cause's final period without adding a second one", async () => {
    const res = await run({ voxFails: true, finalPeriod: true });
    expect(res.stderr.split("\n")[0]).toBe(
      `vox: Agent Vox did not start. OPENAI_API_KEY is not set; add it to .env. See ${join(dir, "home", ".agentvox", "server.log")}.`,
    );
  });

  it("says how to put vox on PATH when it cannot find the server", async () => {
    const res = await run({ noVox: true });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("cannot find");
    expect(res.stderr).toContain("vox");
  });

  it("refuses to run without a session id, starting nothing", async () => {
    const res = await run({ args: [] });
    expect(res.code).toBe(2);
    expect(await voxArgs()).toBeNull();
  });
});
