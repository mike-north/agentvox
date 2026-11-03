/**
 * UAT for the plugin's `/vox:voice` launcher, `voice-start.sh`: the real script runs as a
 * subprocess, as Claude Code's Bash tool runs it, with fake `curl`, `vox` and `open` first on
 * `PATH` and a fake environment. No real bridge is ever contacted (the fake `curl` answers every
 * request, on a port that is not the live bridge's 7331), so no test touches a running call.
 *
 * Expected behavior follows the plan's Task 22: against a healthy bridge the script is a
 * `launcher` surface that sends `session.bind` and then `page.focus` through
 * `/api/surface/commands`, and a bridge it starts itself still gets only `page.focus`; neither the
 * messaging socket nor the token ever appears in a command, the output or the log.
 *
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Task 22)
 * @see https://curl.se/docs/manpage.html#--data
 * @see https://code.claude.com/docs/en/env-vars (CLAUDE_CODE_SESSION_ID)
 */
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("../../../../agent-plugins/vox/scripts/voice-start.sh", import.meta.url));

/** Not the live bridge's 7331: the fake `curl` answers, but the port must never be the real one. */
const PORT = "47331";
const BASE = `http://127.0.0.1:${PORT}`;

const FAKE_SOCKET = "/tmp/cc-socks/4242-not-real.sock";
const FAKE_TOKEN = "tok-test-not-real";
const SESSION_ID = "sess-test-1";

const BIND_ACK = '{"type":"ack","commandId":"bind","rev":3}';
const BIND_REJECTED = '{"type":"rejected","commandId":"bind","reason":"not-allowed-now","message":"No session sess-test-1."}';
const FOCUS_TRUE = '{"type":"ack","commandId":"focus","rev":3,"result":{"focused":true}}';
const FOCUS_FALSE = '{"type":"ack","commandId":"focus","rev":3,"result":{"focused":false}}';

/** Records each request as `url<TAB>--data` and answers by command name, as the bridge would. */
const FAKE_CURL = `#!/usr/bin/env bash
url="\${@: -1}"
data=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "--data" ]; then data="$arg"; fi
  prev="$arg"
done
printf '%s\\t%s\\n' "$url" "$data" >> "$FAKE_LOG"
case "$url" in
  */api/health)
    if [ "\${FAKE_HEALTHY:-0}" = 1 ] || [ -f "$FAKE_STARTED" ]; then exit 0; fi
    exit 7 ;;
  */api/surface/commands)
    case "$data" in
      *'"session.bind"'*) printf '%s' "$FAKE_BIND_ANSWER" ;;
      *'"page.focus"'*) printf '%s' "$FAKE_FOCUS_ANSWER" ;;
    esac ;;
  *) printf '{}' ;;
esac
exit 0
`;

/** Records its arguments, one per line, and marks the bridge as started. */
const FAKE_VOX = `#!/usr/bin/env bash
printf '%s\\n' "$@" > "$FAKE_VOX_LOG"
touch "$FAKE_STARTED"
exit 0
`;

/** Records the page it was asked to open. */
const FAKE_OPEN = `#!/usr/bin/env bash
printf '%s\\n' "$1" >> "$FAKE_OPEN_LOG"
`;

interface Recorded {
  readonly url: string;
  readonly body: unknown;
  readonly raw: string;
}

interface Scenario {
  readonly healthy?: boolean;
  readonly bindAnswer?: string;
  readonly focusAnswer?: string;
  readonly env?: Record<string, string | undefined>;
}

let dir: string;

beforeEach(() => {
  // Resolved, since the script reports its cwd as the shell sees it (macOS temp dirs are symlinks).
  dir = realpathSync(mkdtempSync(join(tmpdir(), "voice-start-")));
  mkdirSync(join(dir, "bin"));
  mkdirSync(join(dir, "home"));
  for (const [name, text] of [["curl", FAKE_CURL], ["vox", FAKE_VOX], ["open", FAKE_OPEN]] as const) {
    writeFileSync(join(dir, "bin", name), text);
    chmodSync(join(dir, "bin", name), 0o755);
  }
});

/** Runs the script under `scenario`; resolves to its status and output. */
function start(scenario: Scenario = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const env: Record<string, string> = {
    // The real node first among the system tools: the script uses it to encode the page address.
    PATH: `${join(dir, "bin")}:${dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: join(dir, "home"),
    VOX_PORT: PORT,
    CLAUDE_CODE_MESSAGING_SOCKET: FAKE_SOCKET,
    CLAUDE_CODE_MESSAGING_TOKEN: FAKE_TOKEN,
    CLAUDE_CODE_SESSION_ID: SESSION_ID,
    FAKE_LOG: join(dir, "requests.log"),
    FAKE_VOX_LOG: join(dir, "vox.log"),
    FAKE_OPEN_LOG: join(dir, "open.log"),
    FAKE_STARTED: join(dir, "started"),
    FAKE_HEALTHY: scenario.healthy === false ? "0" : "1",
    FAKE_BIND_ANSWER: scenario.bindAnswer ?? BIND_ACK,
    FAKE_FOCUS_ANSWER: scenario.focusAnswer ?? FOCUS_TRUE,
  };
  // A scenario value of undefined removes the variable, as an unset one would be absent.
  const merged: Record<string, string | undefined> = { ...env, ...scenario.env };
  const childEnv = Object.fromEntries(Object.entries(merged).filter((entry): entry is [string, string] => entry[1] !== undefined));
  return new Promise((resolve, reject) => {
    const child = spawn("bash", [SCRIPT], { cwd: dir, env: childEnv });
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

/** Every request the fake curl saw, in order, health checks left out. */
function requests(): Recorded[] {
  const file = join(dir, "requests.log");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const [url = "", ...rest] = line.split("\t");
      const raw = rest.join("\t");
      return { url, raw, body: raw === "" ? null : (JSON.parse(raw) as unknown) };
    })
    .filter((r) => !r.url.endsWith("/api/health"));
}

function opened(): string[] {
  const file = join(dir, "open.log");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((l) => l !== "") : [];
}

interface SentCommand {
  readonly surface: { host: string; role: string; id: string };
  readonly command: { type: string; id: string; name: string; args: unknown };
}

function commands(): SentCommand[] {
  return requests().map((r) => r.body as SentCommand);
}

describe("voice-start.sh against a healthy bridge", () => {
  it("binds the session, then focuses the page, as one cli launcher surface, and opens nothing", async () => {
    const res = await start();

    expect(res.code).toBe(0);
    expect(requests().map((r) => r.url)).toEqual([`${BASE}/api/surface/commands`, `${BASE}/api/surface/commands`]);
    const [bind, focus] = commands();
    expect(bind?.command).toMatchObject({ type: "command", name: "session.bind", args: { sessionId: SESSION_ID } });
    expect(focus?.command).toMatchObject({ type: "command", name: "page.focus", args: {} });
    expect(bind?.surface).toMatchObject({ host: "cli", role: "launcher" });
    expect(bind?.surface.id).toBeTruthy();
    expect(focus?.surface).toEqual(bind?.surface);
    // Within one surface a command id is the command's identity, so the two must differ.
    expect(focus?.command.id).not.toBe(bind?.command.id);
    expect(res.stdout).toContain("re-bound the running server to this session");
    expect(opened()).toEqual([]);
  });

  it("never uses the retired /api/bind or /api/page/focus routes", async () => {
    await start();

    for (const { url } of requests()) {
      expect(url).not.toContain("/api/bind");
      expect(url).not.toContain("/api/page/focus");
    }
  });

  it("uses a fresh launcher id for every invocation", async () => {
    await start();
    const first = commands()[0]?.surface.id;
    await start();
    const second = commands()[2]?.surface.id;

    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);
  });

  it("exits 1, names the refusal, sends no focus and opens nothing when the bridge refuses the bind", async () => {
    const res = await start({ bindAnswer: BIND_REJECTED });

    expect(res.code).toBe(1);
    expect(res.stderr).toContain("the running server refused to bind to this session");
    expect(res.stderr).toContain("not-allowed-now");
    expect(commands().map((c) => c.command.name)).toEqual(["session.bind"]);
    expect(opened()).toEqual([]);
  });

  it("exits 1 when the bind gets no command answer at all", async () => {
    const res = await start({ bindAnswer: "" });

    expect(res.code).toBe(1);
    expect(res.stderr).toContain("the running server refused to bind to this session");
    expect(opened()).toEqual([]);
  });

  it("opens the autostart page when no tab took focus", async () => {
    const res = await start({ focusAnswer: FOCUS_FALSE });

    expect(res.code).toBe(0);
    expect(opened()).toEqual([`${BASE}/?autostart=1`]);
  });

  it("names the user in the page it opens, URL-encoded, when VOX_USER_NAME is set", async () => {
    await start({ focusAnswer: FOCUS_FALSE, env: { VOX_USER_NAME: "Ada Lovelace" } });

    expect(opened()).toEqual([`${BASE}/?autostart=1&user=Ada%20Lovelace`]);
  });

  it("opens the page when the focus request gets no usable answer", async () => {
    await start({ focusAnswer: "" });

    expect(opened()).toEqual([`${BASE}/?autostart=1`]);
  });

  it("fails clearly, sending nothing, when Claude Code did not export the session id", async () => {
    const res = await start({ env: { CLAUDE_CODE_SESSION_ID: undefined } });

    expect(res.code).toBe(1);
    expect(res.stderr).toContain("CLAUDE_CODE_SESSION_ID is not set");
    expect(requests()).toEqual([]);
    expect(opened()).toEqual([]);
  });

  it("puts neither the messaging socket nor the token in any command, the output or the log", async () => {
    const res = await start({ focusAnswer: FOCUS_FALSE });

    const everything = [...requests().map((r) => r.raw), res.stdout, res.stderr, ...opened()].join("\n");
    expect(everything).not.toContain(FAKE_TOKEN);
    expect(everything).not.toContain(FAKE_SOCKET);
  });
});

describe("voice-start.sh when it starts the bridge itself", () => {
  it("passes the socket, token, session id and cwd to vox start, sends no bind, and still focuses the page", async () => {
    const res = await start({ healthy: false });

    expect(res.code).toBe(0);
    expect(readFileSync(join(dir, "vox.log"), "utf8").split("\n").filter((l) => l !== "")).toEqual([
      "start",
      "--port",
      PORT,
      "--no-open",
      "--socket",
      FAKE_SOCKET,
      "--cwd",
      dir,
      "--token",
      FAKE_TOKEN,
      "--session-id",
      SESSION_ID,
    ]);
    expect(commands().map((c) => c.command.name)).toEqual(["page.focus"]);
    expect(commands()[0]?.surface).toMatchObject({ host: "cli", role: "launcher" });
    expect(opened()).toEqual([]);
  });

  it("opens the autostart page when the new bridge reports no tab took focus", async () => {
    await start({ healthy: false, focusAnswer: FOCUS_FALSE });

    expect(opened()).toEqual([`${BASE}/?autostart=1`]);
  });

  it("does not need the session id exported, since there is no running bridge to re-bind", async () => {
    const res = await start({ healthy: false, env: { CLAUDE_CODE_SESSION_ID: undefined } });

    expect(res.code).toBe(0);
    expect(readFileSync(join(dir, "vox.log"), "utf8")).not.toContain("--session-id");
  });

  it("keeps the socket and token out of every command and the script's own output", async () => {
    const res = await start({ healthy: false });

    const everything = [...requests().map((r) => r.raw), res.stdout, res.stderr].join("\n");
    expect(everything).not.toContain(FAKE_TOKEN);
    expect(everything).not.toContain(FAKE_SOCKET);
  });
});

describe("voice-start.sh preconditions", () => {
  it("refuses to run without the messaging socket, before any request", async () => {
    const res = await start({ env: { CLAUDE_CODE_MESSAGING_SOCKET: undefined } });

    expect(res.code).toBe(1);
    expect(res.stderr).toContain("CLAUDE_CODE_MESSAGING_SOCKET is not set");
    expect(requests()).toEqual([]);
  });
});
