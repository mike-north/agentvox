/**
 * Contract tests for `start-bridge.sh`, the script that starts the bridge when Call is pressed
 * with none running: which port it health-checks and starts the bridge on, and who can read the
 * log it writes.
 *
 * The script runs for real against a throwaway HOME. A stand-in `curl` records the health-check
 * URL and reports no bridge, and a stand-in server command (`VOX_BIN`) records its arguments and
 * exits, so no bridge starts and nothing reaches port 7331, where a live call may be running.
 *
 * @see https://curl.se/docs/manpage.html
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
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
  /** The URL of the last health check, or null if none ran. */
  readonly healthUrl: string | null;
  /** The arguments the server command was started with, or null if it never started. */
  readonly serverArgs: string[] | null;
}

function startBridge(voxPort: string | undefined): Outcome {
  const healthFile = join(work, "health-url");
  const argsFile = join(work, "server-args");
  fakeExecutable("curl", `for a; do last=$a; done\nprintf '%s' "$last" > "${healthFile}"\nexit 22`);
  const voxBin = fakeExecutable("fake-vox", `printf '%s\\n' "$@" > "${argsFile}"`);
  const env: Record<string, string> = {
    PATH: `${work}:/usr/bin:/bin`,
    HOME: home,
    VOX_BIN: voxBin,
  };
  if (voxPort !== undefined) env["VOX_PORT"] = voxPort;
  const res = spawnSync("bash", [SCRIPT, "session-1", "/work/dir"], { env, encoding: "utf8" });
  return {
    status: res.status,
    healthUrl: existsSync(healthFile) ? readFileSync(healthFile, "utf8") : null,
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
  // Bug: VOX_PORT='7331@localhost:<n>/collect?' made the health-check URL point at another host.
  it("never lets a VOX_PORT that names another host or path redirect the health check", () => {
    const out = startBridge("7331@localhost:9/collect?");

    expect(out.healthUrl).toBe("http://127.0.0.1:7331/api/health");
    expect(portArg(out)).toBe("7331");
  });

  it.each([
    ["1", "1"],
    ["65535", "65535"],
    ["8080", "8080"],
  ])("uses VOX_PORT=%s for the health check and the bridge's port", (value, port) => {
    const out = startBridge(value);

    expect(out.healthUrl).toBe(`http://127.0.0.1:${port}/api/health`);
    expect(portArg(out)).toBe(port);
  });

  it.each([["0"], ["65536"], ["+8080"], [" 8080"], ["8080 "], ["-1"], ["80.5"], ["8080/x"], [""]])(
    "falls back to the default port for VOX_PORT=%j",
    (value) => {
      const out = startBridge(value);

      expect(out.healthUrl).toBe("http://127.0.0.1:7331/api/health");
      expect(portArg(out)).toBe("7331");
    },
  );

  it("uses the default port when VOX_PORT is unset", () => {
    expect(startBridge(undefined).healthUrl).toBe("http://127.0.0.1:7331/api/health");
  });
});

describe("start-bridge.sh, the log's permissions", () => {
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
      env: { PATH: `${work}:/usr/bin:/bin`, HOME: home, VOX_BIN: voxBin },
    });

    expect(modeOf(join(home, ".agentvox"))).toBe(0o700);
    expect(modeOf(join(home, ".agentvox", "server.log"))).toBe(0o600);
  });

  it("tightens a directory and log that an earlier run left readable by others", () => {
    const dir = join(home, ".agentvox");
    mkdirSync(dir, { mode: 0o755 });
    chmodSync(dir, 0o755);
    writeFileSync(join(dir, "server.log"), "earlier output\n", { mode: 0o644 });
    chmodSync(join(dir, "server.log"), 0o644);

    startBridge("8080");

    expect(modeOf(dir)).toBe(0o700);
    expect(modeOf(join(dir, "server.log"))).toBe(0o600);
    expect(readFileSync(join(dir, "server.log"), "utf8")).toContain("earlier output");
  });
});
