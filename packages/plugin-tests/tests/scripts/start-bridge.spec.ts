/**
 * Contract tests for `start-bridge.sh`, the script that starts the bridge when Call is pressed
 * with none running: which port it health-checks and starts the bridge on, which log paths it
 * accepts, which directories it trusts a health answer from, and who can read the log it writes.
 *
 * The script runs for real against a throwaway HOME. A stand-in `curl` records the health-check
 * URL and reports no bridge, and a stand-in server command (`VOX_BIN`) records its arguments and
 * exits, so no bridge starts and nothing reaches port 7331, where a live call may be running.
 *
 * @see https://curl.se/docs/manpage.html
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = join(import.meta.dirname, "start-bridge.sh");

let work: string;
let home: string;

function fakeExecutable(name: string, body: string): string {
  const path = join(work, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

/** What `start-bridge.sh` did, as the stand-ins saw it. */
interface Outcome {
  readonly status: number | null;
  readonly stderr: string;
  /** The URL of the last health check, or null if none ran. */
  readonly healthUrl: string | null;
  /** The health probe's arguments, including its transport. */
  readonly healthArgs: string[] | null;
  /** The arguments the server command was started with, or null if it never started. */
  readonly serverArgs: string[] | null;
}

function startBridge(voxPort: string | undefined): Outcome {
  const healthFile = join(work, "health-url");
  const healthArgsFile = join(work, "health-args");
  const argsFile = join(work, "server-args");
  fakeExecutable("curl", `printf '%s\\n' "$@" > "${healthArgsFile}"\nfor a; do last=$a; done\nprintf '%s' "$last" > "${healthFile}"\nexit 22`);
  const voxBin = fakeExecutable("fake-vox", `printf '%s\\n' "$@" > "${argsFile}"`);
  const env: Record<string, string> = {
    PATH: `${work}:/usr/bin:/bin`,
    HOME: home,
    VOX_BIN: voxBin,
    // These tests assert the health-check URL, including the default port's, which a recording
    // stub receives and never connects to; the bridge guard otherwise refuses a guarded URL.
    VOX_TEST_STUB_SEES_GUARDED_URL: "1",
  };
  if (voxPort !== undefined) env["VOX_PORT"] = voxPort;
  const res = spawnSync("bash", [SCRIPT, "session-1", "/work/dir"], { env, encoding: "utf8" });
  return {
    status: res.status,
    stderr: res.stderr,
    healthUrl: existsSync(healthFile) ? readFileSync(healthFile, "utf8") : null,
    healthArgs: existsSync(healthArgsFile) ? readFileSync(healthArgsFile, "utf8").trimEnd().split("\n") : null,
    serverArgs: existsSync(argsFile) ? readFileSync(argsFile, "utf8").trimEnd().split("\n") : null,
  };
}

/** The port the server command was told to bind. */
function portArg(out: Outcome): string | undefined {
  const args = out.serverArgs;
  return args?.[(args.indexOf("--port") + 1) || args.length];
}

function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "start-bridge-"));
  home = join(work, "home");
  mkdirSync(home);
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

describe("start-bridge.sh, reading VOX_PORT", () => {
  // Health is only probed through a run directory that exists, as an earlier bridge leaves it.
  beforeEach(() => {
    mkdirSync(join(home, ".agentvox", "run"), { recursive: true, mode: 0o700 });
  });

  it("does not treat a TCP-only listener as the bridge", async () => {
    let hits = 0;
    const tcp = createServer((_req, res) => { hits += 1; res.end('{"ok":true}'); });
    await new Promise<void>((resolve) => { tcp.listen(0, "127.0.0.1", resolve); });
    const port = (tcp.address() as AddressInfo).port;
    const marker = join(work, "started");
    const voxBin = fakeExecutable("fake-vox", `touch '${marker}'`);
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        const child = spawn("bash", [SCRIPT, "session-1", work], {
          env: { ...process.env, HOME: home, VOX_PORT: String(port), VOX_BIN: voxBin }, stdio: "ignore",
        });
        child.on("error", reject);
        child.on("close", resolve);
      });
      expect(code).toBe(1);
      expect(existsSync(marker)).toBe(true);
      expect(hits).toBe(0);
    } finally {
      await new Promise<void>((resolve) => { tcp.close(() => { resolve(); }); });
    }
  });
  it("checks health only through the selected private socket", () => {
    const out = startBridge("8080");
    const index = out.healthArgs?.indexOf("--unix-socket") ?? -1;
    expect(index).toBeGreaterThanOrEqual(0);
    expect(out.healthArgs?.[index + 1]).toBe(join(home, ".agentvox", "run", "8080.sock"));
  });
  // Bug: VOX_PORT='7331@localhost:<n>/collect?' made the health-check URL point at another host.
  // It is refused now, so no health check or start happens at all.
  it("refuses a VOX_PORT that names another host or path, so it can never redirect the health check", () => {
    const out = startBridge("7331@localhost:9/collect?");

    expect(out.status).toBe(2);
    expect(out.healthUrl).toBeNull();
    expect(out.serverArgs).toBeNull();
  });

  it.each([
    ["1", "1"],
    ["65535", "65535"],
    ["8080", "8080"],
    ["000008080", "8080"],
  ])("uses VOX_PORT=%s for the health check and the bridge's port", (value, port) => {
    const out = startBridge(value);

    expect(out.healthUrl).toBe(`http://127.0.0.1:${port}/api/health`);
    expect(portArg(out)).toBe(port);
  });

  // A set but invalid value must not fall back to 7331, which may be a live call's bridge. The full
  // table of values and messages is tested in packages/server/test/cli/vox-port.test.ts.
  it.each([["0"], ["65536"], ["18446744073709559696"], ["+8080"], [" 8080"], ["8080 "], ["-1"], ["80.5"], ["8080/x"]])(
    "refuses VOX_PORT=%j and starts nothing",
    (value) => {
      const out = startBridge(value);

      expect(out.status).toBe(2);
      expect(out.healthUrl).toBeNull();
      expect(out.serverArgs).toBeNull();
    },
  );

  it("refuses an empty VOX_PORT: set, but naming no port", () => {
    const out = startBridge("");
    expect(out.status).toBe(2);
    expect(out.healthUrl).toBeNull();
    expect(out.serverArgs).toBeNull();
  });

  it("uses the default port when VOX_PORT is unset", () => {
    expect(startBridge(undefined).healthUrl).toBe("http://127.0.0.1:7331/api/health");
  });
});

describe("start-bridge.sh, the log's permissions", () => {
  it("refuses an existing writable state directory without changing it or starting a bridge", () => {
    const dir = join(home, ".agentvox");
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o777);
    const result = startBridge("8080");
    expect(result.status).toBe(1);
    expect(result.serverArgs).toBeNull();
    expect(result.stderr).toContain("Agent Vox won't start: ~/.agentvox must belong to you and be private (chmod 700 ~/.agentvox).");
    expect(modeOf(dir)).toBe(0o777);
    expect(existsSync(join(dir, "server.log"))).toBe(false);
  });

  it("refuses a writable state directory even if its socket reports healthy", () => {
    const dir = join(home, ".agentvox");
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o777);
    fakeExecutable("curl", "exit 0");
    const voxBin = fakeExecutable("fake-vox", "exit 0");
    const result = spawnSync("bash", [SCRIPT, "session-1", work], {
      env: { PATH: `${work}:/usr/bin:/bin`, HOME: home, VOX_PORT: "8080", VOX_BIN: voxBin }, encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("~/.agentvox must belong to you and be private (chmod 700 ~/.agentvox)");
    expect(modeOf(dir)).toBe(0o777);
  });
  // Bug: the log directory and file were created under the default umask (typically 0755 and
  // 0644), so other local users could read session ids and working directories from them.
  it("creates ~/.agentvox as 0700 and server.log as 0600", () => {
    startBridge("8080");

    expect(modeOf(join(home, ".agentvox"))).toBe(0o700);
    expect(modeOf(join(home, ".agentvox", "server.log"))).toBe(0o600);
  });

  it("creates them private even under a permissive umask", () => {
    const voxBin = fakeExecutable("fake-vox", "exit 0");
    fakeExecutable("curl", "exit 22");
    spawnSync("sh", ["-c", `umask 000 && exec bash "${SCRIPT}" s /w`], {
      env: { PATH: `${work}:/usr/bin:/bin`, HOME: home, VOX_BIN: voxBin, VOX_PORT: "8080" },
    });

    expect(modeOf(join(home, ".agentvox"))).toBe(0o700);
    expect(modeOf(join(home, ".agentvox", "server.log"))).toBe(0o600);
  });

  it("preserves a non-writable state directory and tightens the log", () => {
    const dir = join(home, ".agentvox");
    mkdirSync(dir, { mode: 0o755 });
    chmodSync(dir, 0o755);
    writeFileSync(join(dir, "server.log"), "earlier output\n", { mode: 0o644 });
    chmodSync(join(dir, "server.log"), 0o644);

    startBridge("8080");

    expect(modeOf(dir)).toBe(0o755);
    expect(modeOf(join(dir, "server.log"))).toBe(0o600);
    expect(readFileSync(join(dir, "server.log"), "utf8")).toContain("earlier output");
  });
});

describe("start-bridge.sh, a log it cannot make private", () => {
  const REFUSAL = (dir: string) =>
    `vox: cannot make ${dir} private to you; fix its owner or mode and try again`;

  /**
   * A `chmod` ahead of the real one that records the mode of each path as it is called. GNU
   * `stat -c %a` is tried first because BSD/macOS rejects `-c`, whereas GNU accepts `-f` (as
   * filesystem status) and would print the wrong thing.
   */
  function recordModesAtChmod(): string {
    const record = join(work, "modes-at-chmod");
    fakeExecutable(
      "chmod",
      `for p; do case $p in /*) printf '%s %s\\n' "$p" "$(stat -c %a "$p" 2>/dev/null || stat -f %Lp "$p")" >> "${record}";; esac; done\nexec /bin/chmod "$@"`,
    );
    return record;
  }

  function run(env: Record<string, string> = {}): { status: number | null; stderr: string } {
    fakeExecutable("curl", "exit 22");
    const voxBin = fakeExecutable("fake-vox", "exit 0");
    const res = spawnSync("sh", ["-c", `umask 000 && exec bash "${SCRIPT}" s /w`], {
      env: { PATH: `${work}:/usr/bin:/bin`, HOME: home, VOX_BIN: voxBin, VOX_PORT: "8080", ...env },
      encoding: "utf8",
    });
    return { status: res.status, stderr: res.stderr };
  }

  // Under umask 000 a create-then-chmod script would hold a world-readable directory and log
  // until chmod ran; the modes seen when chmod is called prove they were private from creation.
  it("creates the directory and log private before any chmod runs", () => {
    const record = recordModesAtChmod();

    run();

    const dir = join(home, ".agentvox");
    expect(modeOf(dir)).toBe(0o700);
    expect(readFileSync(record, "utf8").trimEnd().split("\n")).toEqual([`${join(dir, "server.log")} 600`]);
  });

  it("refuses, naming the directory, when it cannot create the log there", () => {
    const dir = join(home, ".agentvox");
    mkdirSync(dir, { mode: 0o500 });
    chmodSync(dir, 0o500);
    try {
      const res = run();

      expect(res.status).toBe(1);
      expect(res.stderr).toContain(REFUSAL(dir));
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it("refuses a symlinked ~/.agentvox and writes nothing through it", () => {
    const elsewhere = join(work, "elsewhere");
    mkdirSync(elsewhere);
    const dir = join(home, ".agentvox");
    symlinkSync(elsewhere, dir);

    const res = run();

    expect(res.status).toBe(1);
    expect(res.stderr).toContain(REFUSAL(dir));
    expect(existsSync(join(elsewhere, "server.log"))).toBe(false);
  });

  it("refuses a symlinked server.log and leaves its target untouched", () => {
    const dir = join(home, ".agentvox");
    mkdirSync(dir);
    const target = join(work, "target.log");
    writeFileSync(target, "not ours\n", { mode: 0o644 });
    chmodSync(target, 0o644);
    const log = join(dir, "server.log");
    symlinkSync(target, log);

    const res = run();

    expect(res.status).toBe(1);
    expect(res.stderr).toContain(REFUSAL(log));
    expect(modeOf(target)).toBe(0o644);
    expect(readFileSync(target, "utf8")).toBe("not ours\n");
  });

  it("refuses a FIFO at server.log without stalling or starting the bridge", async () => {
    const dir = join(home, ".agentvox");
    mkdirSync(dir, { mode: 0o700 });
    const log = join(dir, "server.log");
    execFileSync("mkfifo", [log]);
    const marker = join(work, "started");
    fakeExecutable("curl", "exit 22");
    const voxBin = fakeExecutable("fake-vox", `touch '${marker}'`);
    const child = spawn("bash", [SCRIPT, "session-1", work], {
      env: { PATH: `${work}:/usr/bin:/bin`, HOME: home, VOX_PORT: "47999", VOX_BIN: voxBin },
      detached: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    const closed = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    // An append can block in a subshell, so the deadline covers the whole process group.
    const pid = child.pid;
    const deadline = setTimeout(() => {
      if (pid !== undefined) process.kill(-pid, "SIGKILL");
    }, 2_000);

    try {
      expect(await closed, "launcher stalled with a FIFO at server.log").toBe(1);
      expect(stderr).toContain(REFUSAL(log));
      expect(existsSync(marker)).toBe(false);
    } finally {
      clearTimeout(deadline);
    }
  });
});

describe("session handoff at startup", () => {
  it("passes the inbox token through the environment rather than process arguments", () => {
    const argsFile = join(work, "handoff-args");
    const envFile = join(work, "handoff-env");
    fakeExecutable("curl", "exit 22");
    const voxBin = fakeExecutable("fake-vox", `printf '%s\\n' "$@" > '${argsFile}'\nprintf '%s\\n' "$CLAUDE_CODE_MESSAGING_TOKEN" "$CLAUDE_CODE_MESSAGING_SOCKET" "$VOX_SESSION_HANDOFF" > '${envFile}'`);
    const result = spawnSync("bash", [SCRIPT, "session-1", "/work/dir"], {
      env: { PATH: `${work}:/usr/bin:/bin`, HOME: home, VOX_PORT: "8080", VOX_BIN: voxBin, CLAUDE_CODE_MESSAGING_TOKEN: "fake-token", CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/cc-socks/123.sock" }, encoding: "utf8",
    });
    expect(result.status).toBe(1); // The stand-in exits without starting a bridge.
    expect(readFileSync(envFile, "utf8").trim().split("\n")).toEqual(["fake-token", "/tmp/cc-socks/123.sock", "1"]);
    const args = readFileSync(argsFile, "utf8").trim().split("\n");
    expect(args).toContain("--session-id");
    expect(args).not.toContain("fake-token");
    expect(args).not.toContain("--token");
  });
});

describe("start-bridge.sh, the run directory a health answer comes through", () => {
  const REFUSAL = "vox: Agent Vox won't start: ~/.agentvox/run must belong to you and be private (chmod 700 ~/.agentvox/run).\n";

  /** Runs the script where whatever answers on the socket claims to be healthy. */
  function runHealthy(): { status: number | null; stdout: string; stderr: string; probed: boolean } {
    const probed = join(work, "probed");
    fakeExecutable("curl", `touch '${probed}'`);
    const voxBin = fakeExecutable("fake-vox", "exit 0");
    const { status, stdout, stderr } = spawnSync("bash", [SCRIPT, "session-1", work], {
      env: { PATH: `${work}:/usr/bin:/bin`, HOME: home, VOX_PORT: "8080", VOX_BIN: voxBin }, encoding: "utf8",
    });
    return { status, stdout, stderr, probed: existsSync(probed) };
  }

  function makeRunDir(): string {
    const dir = join(home, ".agentvox", "run");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  it("believes a health answer from a private run directory", () => {
    makeRunDir();
    expect(runHealthy()).toEqual({ status: 0, stdout: "vox: Agent Vox is already running.\n", stderr: "", probed: true });
  });

  it.each<[string, (dir: string) => void]>([
    ["one others can enter", (dir) => { chmodSync(dir, 0o755); }],
    ["a symlink", (dir) => { renameSync(dir, `${dir}-real`); symlinkSync(`${dir}-real`, dir); }],
    ["a dangling symlink", (dir) => { rmSync(dir, { recursive: true }); symlinkSync(`${dir}-gone`, dir); }],
  ])("refuses %s before probing it, and repairs nothing", (_name, tamper) => {
    const dir = makeRunDir();
    tamper(dir);
    expect(runHealthy()).toEqual({ status: 1, stdout: "", stderr: REFUSAL, probed: false });
    expect(existsSync(join(home, ".agentvox", "server.log"))).toBe(false);
  });
});
