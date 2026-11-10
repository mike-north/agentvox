/**
 * UAT for a set-but-invalid `VOX_PORT` on every entry point that reads it: the real `bin/vox say`
 * and the plugin's `start-bridge.sh` (shell), and `vox link`, `vox doctor` and `vox stop` (Node). Each
 * refuses with the message that says what is wrong, exits non-zero, and does nothing else: no
 * request is made, nothing is spoken, no bridge is started. A valid value still works, and unset
 * still means 7331. The cases are the table shared with the Node rule's test.
 *
 * No network is touched: `curl` is a stub on PATH that records the URL it was given.
 *
 * @see ../vox-port-cases.ts
 */
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { guardedPath } from "../support/no-real-claude.js";
import { INVALID_PORT_CASES, PORT_REFUSALS, VALID_PORT_CASES } from "../vox-port-cases.js";

const VOX = fileURLToPath(new URL("../../bin/vox", import.meta.url));
const START_SCRIPT = fileURLToPath(new URL("../../../../agent-plugins/vox/scripts/start-bridge.sh", import.meta.url));
const CLI_ENTRY = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
const TSX_URL = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

/** Records the URL it is given and answers as a bridge that is not running (curl exit 7). */
const STUB_CURL = `#!/usr/bin/env bash
printf '%s\\n' "\${@: -1}" >> "$STUB_LOG"
exit 7
`;

/** Answers a health check as a bridge that is already running, so the start script ends early. */
const STUB_CURL_HEALTHY = `#!/usr/bin/env bash
printf '%s\\n' "\${@: -1}" >> "$STUB_LOG"
exit 0
`;

let dir: string;
let stubLog: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vox-port-"));
  stubLog = join(dir, "curl.log");
  mkdirSync(join(dir, "bin"));
  mkdirSync(join(dir, "home"));
});

function stub(name: string, body: string): void {
  writeFileSync(join(dir, "bin", name), body);
  chmodSync(join(dir, "bin", name), 0o755);
}

function env(value: string | undefined, locale = "en_US.UTF-8"): Record<string, string> {
  const base: Record<string, string> = {
    PATH: `${join(dir, "bin")}:${guardedPath(`${dirname(process.execPath)}:/usr/bin:/bin`)}`,
    HOME: join(dir, "home"),
    STUB_LOG: stubLog,
    LC_ALL: locale,
    // These tests assert what each value does, the default included, with only a stub `curl` or a
    // refusal in the way: the guard's backstops stay on, and the stub is handed the URL it records.
    VOX_TEST_DEFAULT_PORT_BLOCKED: "1",
    VOX_TEST_STUB_SEES_GUARDED_URL: "1",
  };
  if (value !== undefined) base["VOX_PORT"] = value;
  return base;
}

interface Outcome {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function exec(file: string, args: string[], environment: Record<string, string>): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd: dir, env: environment });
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

const requested = (): string => (existsSync(stubLog) ? readFileSync(stubLog, "utf8") : "");

describe("vox say with VOX_PORT", () => {
  it.each(VALID_PORT_CASES)("uses port $port for $value", async ({ value, port }) => {
    stub("curl", STUB_CURL);
    const out = await exec(VOX, ["say", "hello"], env(value));
    expect(out.code).toBe(0);
    expect(out.stdout).toBe(`Agent Vox is not running on port ${String(port)}; start it with /vox:voice\n`);
    expect(requested()).toBe(`http://127.0.0.1:${String(port)}/api/tools/say\n`);
  });

  it.each(INVALID_PORT_CASES)("refuses $value ($problem) and speaks nothing", async ({ value, problem }) => {
    stub("curl", STUB_CURL);
    const out = await exec(VOX, ["say", "hello"], env(value));
    expect(out.code).toBe(2);
    expect(out.stdout).toBe("");
    expect(out.stderr).toBe(`vox: ${PORT_REFUSALS[problem]}\n`);
    expect(requested()).toBe("");
  });

  // The shell's digit test must not depend on the locale: fullwidth digits and the whitespace rows
  // are refused in the C locale too.
  it.each(INVALID_PORT_CASES)("refuses $value ($problem) in the C locale as well", async ({ value, problem }) => {
    stub("curl", STUB_CURL);
    const out = await exec(VOX, ["say", "hello"], env(value, "C"));
    expect(out.code).toBe(2);
    expect(out.stderr).toBe(`vox: ${PORT_REFUSALS[problem]}\n`);
    expect(requested()).toBe("");
  });

  it("still prints help when VOX_PORT is invalid", async () => {
    stub("curl", STUB_CURL);
    const out = await exec(VOX, ["say", "--help"], env("abc"));
    expect(out.code).toBe(0);
    expect(out.stdout).toContain("Usage");
  });
});

describe("start-bridge.sh with VOX_PORT", () => {
  it.each(VALID_PORT_CASES)("checks port $port for $value", async ({ value, port }) => {
    stub("curl", STUB_CURL_HEALTHY);
    const out = await exec("bash", [START_SCRIPT, "sess-1", dir], env(value));
    expect(out.code).toBe(0);
    expect(out.stdout).toContain("already running");
    expect(requested()).toBe(`http://127.0.0.1:${String(port)}/api/health\n`);
  });

  // Regression: a malformed value used to fall back to 7331, which may be a live call's bridge.
  it.each(INVALID_PORT_CASES)("refuses $value ($problem) and starts nothing", async ({ value, problem }) => {
    stub("curl", STUB_CURL_HEALTHY);
    stub("vox", `#!/usr/bin/env bash\ntouch "${join(dir, "vox-ran")}"\n`);
    const out = await exec("bash", [START_SCRIPT, "sess-1", dir], env(value));
    expect(out.code).not.toBe(0);
    expect(out.stdout).toBe("");
    expect(out.stderr).toBe(`vox: ${PORT_REFUSALS[problem]}\n`);
    expect(requested()).toBe("");
    expect(existsSync(join(dir, "vox-ran"))).toBe(false);
  });
});

describe("vox link, vox doctor and vox stop with VOX_PORT", () => {
  const node = (command: string, value: string): Promise<Outcome> =>
    exec(process.execPath, ["--import", TSX_URL, CLI_ENTRY, command], env(value));

  it.each(["link", "doctor", "stop"])("%s refuses every invalid value, with the shared message", async (command) => {
    for (const { value, problem } of INVALID_PORT_CASES) {
      const out = await node(command, value);
      expect(out.code, `${command} ${JSON.stringify(value)}`).toBe(2);
      expect(out.stdout).toBe("");
      expect(out.stderr).toBe(`vox: ${PORT_REFUSALS[problem]}\n`);
    }
  }, 120_000);
});

