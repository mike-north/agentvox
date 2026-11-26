/**
 * `doctor` against a bridge newer than this `vox`: both agent surfaces (`vox doctor` and the MCP
 * tool) read the snapshot leniently, report what they know, say plainly when the bridge is newer
 * or the snapshot has fields they do not know, and never echo an unknown field's value. Both also
 * note a session `VOX_USER_NAME` the call cannot use, in the same words.
 *
 * Regression: `doctor` used to answer "not a state snapshot" for any snapshot whose state carried
 * a field this `vox` did not know, which is exactly when a newer bridge talks to an older `vox`.
 *
 * The bridge is a fake HTTP server serving `/api/health` and `/api/surface/snapshot` that each
 * case controls. Expected text is written by hand from the report's wording; versions other than
 * this package's own are literals, and this package's is read from `package.json`.
 *
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Task 22)
 * @see https://modelcontextprotocol.io/docs/concepts/tools
 */
import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chmodSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readPackageVersion } from "../../src/package-version.js";
import { CLI_BUNDLE, MCP_BUNDLE } from "../support/server-build.js";

const run = promisify(execFile);
/**
 * A scratch working directory: the processes run away from the repository, so a `.env` kept
 * somewhere above the checkout (a developer's own keys) is never picked up by the configuration
 * lines `doctor` adds.
 */
const SCRATCH_CWD = mkdtempSync(join(tmpdir(), "vox-cli-cwd-"));

/** A token that must never reach either surface's output, even inside a field `vox` does not know. */
const FAKE_TOKEN = "tok-test-not-real";

const THIS_VOX = readPackageVersion();

interface FakeAnswer {
  readonly status: number;
  readonly body: unknown;
}

const IDLE_STATE = {
  call: { phase: "idle", media: null, placement: null },
  muted: false,
  session: null,
  agent: { requests: [], lastEnded: null },
  permission: null,
  features: { remoteLinks: false, voice: { missing: [] } },
};

/** What the fake bridge answers; each case sets what it needs. */
let health: FakeAnswer;
let snapshot: FakeAnswer;
let bridge: Server;
let socket: Server | null;
let port: number;
let client: Client | null;

function snapshotWith(state: unknown, extra: Record<string, unknown> = {}): FakeAnswer {
  return { status: 200, body: { run: "run-test-1", rev: 12, state, answers: [], ...extra } };
}

beforeEach(async () => {
  client = null;
  socket = null;
  health = { status: 200, body: { ok: true, version: THIS_VOX } };
  snapshot = snapshotWith(IDLE_STATE);
  bridge = createServer((req, res) => {
    const answer = new URL(req.url ?? "/", "http://127.0.0.1").pathname === "/api/health" ? health : snapshot;
    res.writeHead(answer.status, { "content-type": "application/json" });
    res.end(JSON.stringify(answer.body));
  });
  await new Promise<void>((resolve) => bridge.listen(0, "127.0.0.1", resolve));
  port = (bridge.address() as AddressInfo).port;
});

afterEach(async () => {
  await client?.close();
  if (socket !== null) {
    socket.closeAllConnections();
    await new Promise<void>((resolve) => { socket?.close(() => { resolve(); }); });
  }
  bridge.closeAllConnections();
  await new Promise<void>((resolve) => {
    bridge.close(() => {
      resolve();
    });
  });
});

/** `vox doctor`'s stdout and exit code. */
async function cli(extraEnv: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await run(process.execPath, [CLI_BUNDLE, "doctor"], {
      cwd: SCRATCH_CWD,
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", VOX_PORT: String(port), VOX_EVENTS_DIR: mkdtempSync(join(tmpdir(), "agentvox-events-")), ...extraEnv },
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

/** The MCP tool's text and error flag. */
async function mcp(extraEnv: Record<string, string> = {}): Promise<{ isError: boolean; text: string }> {
  const host = new Client({ name: "uat-host", version: "0.0.0" }, { capabilities: {} });
  client = host;
  await host.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [MCP_BUNDLE],
      cwd: SCRATCH_CWD,
      env: { VOX_PORT: String(port), ...extraEnv },
      stderr: "pipe",
    }),
  );
  const result = await host.callTool({ name: "doctor", arguments: {} });
  const text = (result.content as { type: string; text: string }[]).map((c) => c.text).join("\n");
  return { isError: result.isError === true, text };
}

/**
 * Both surfaces' reports for the current fake bridge; the CLI's has one trailing newline. The two
 * processes are independent readers of the same bridge, so they run side by side: one case then
 * waits for the slower start-up, not the sum of both.
 */
async function both(extraEnv: Record<string, string> = {}): Promise<{ cli: Awaited<ReturnType<typeof cli>>; mcp: Awaited<ReturnType<typeof mcp>> }> {
  // An empty HOME unless the case gives one, so the developer's own settings file never reaches a report.
  const env = { HOME: mkdtempSync(join(tmpdir(), "agentvox-home-")), ...extraEnv };
  const runDir = join(env.HOME, ".agentvox", "run");
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  if (bridge.listening) {
    socket = createServer((req, res) => { bridge.emit("request", req, res); });
    await new Promise<void>((resolve) => { socket?.listen(join(runDir, `${String(port)}.sock`), resolve); });
  }
  const [c, m] = await Promise.all([cli(env), mcp(env)]);
  // This suite exercises schema and version leniency; listener wording has its own tests.
  const withoutListeners = (text: string): string => text.replace(/^Listeners:.*\n/m, "");
  return { cli: { ...c, stdout: withoutListeners(c.stdout) }, mcp: { ...m, text: withoutListeners(m.text) } };
}

const REPORT_BODY = "Call: idle\nSession: not bound\nRequests in flight: none\nPermission: none pending\nRemote links: not configured";

/**
 * The report's opening lines. The fake bridge listens on TCP only, as a bridge without a private
 * socket does, so the listeners line says there is none.
 */
function head(version: string): string {
  return (
    `Agent Vox bridge on port ${String(port)}\n` +
    `Run: run-test-1, revision 12\nVersion: ${version}\n`
  );
}

describe("doctor reading a newer bridge's snapshot", () => {
  it.each([THIS_VOX, null, 42, ""])(
    "does not fabricate a mismatch from equal or invalid source metadata (%s)",
    async (sourceVersion) => {
      health = { status: 200, body: { ok: true, version: THIS_VOX, sourceVersion } };
      const reports = await both();
      expect(reports.cli.code).toBe(0);
      expect(reports.cli.stdout).toBe(`${reports.mcp.text}\n`);
      expect(reports.mcp.text).not.toContain("source package");
      expect(reports.mcp.text).toContain(`Version: ${THIS_VOX}`);
    },
  );

  it("explains a bridge source/build mismatch identically on both agent surfaces", async () => {
    health = { status: 200, body: { ok: true, version: THIS_VOX, sourceVersion: "0.99.0" } };
    const reports = await both();
    expect(reports.cli.code).toBe(0);
    expect(reports.mcp.isError).toBe(false);
    expect(reports.cli.stdout).toBe(`${reports.mcp.text}\n`);
    expect(reports.mcp.text).toContain(
      `Note: the bridge build is ${THIS_VOX}, but its source package is 0.99.0; rebuild and restart to run the source version`,
    );
  });

  // Bug: a snapshot whose state had a field this vox did not know was reported as "not a state
  // snapshot", so doctor failed against exactly the bridges it is most needed for.
  it("reports a snapshot with an unknown state field from a newer bridge, and says the bridge is newer", async () => {
    health = { status: 200, body: { ok: true, version: "999.0.0" } };
    snapshot = snapshotWith({ ...IDLE_STATE, speaking: { who: "user" } });

    const { cli: c, mcp: m } = await both();

    const expected =
      `${head(`999.0.0 (this vox ${THIS_VOX})`)}${REPORT_BODY}\n` +
      `Note: the bridge is 999.0.0, newer than this vox (${THIS_VOX}); update vox to see everything it reports\n` +
      "Note: the snapshot has fields this vox does not know: state.speaking";
    expect(c.code).toBe(0);
    expect(c.stderr).toBe("");
    expect(c.stdout).toBe(`${expected}\n`);
    expect(m.isError).toBe(false);
    expect(m.text).toBe(expected);
  });

  it("accepts unknown fields at every level: the snapshot, the state, and nested objects", async () => {
    snapshot = snapshotWith(
      { ...IDLE_STATE, call: { phase: "idle", media: null, codec: "opus" }, agent: { requests: [], lastEnded: null, queueDepth: 0 } },
      { cursor: 9 },
    );

    const { cli: c, mcp: m } = await both();

    expect(c.code).toBe(0);
    expect(m.isError).toBe(false);
    expect(m.text).toContain(REPORT_BODY);
    expect(m.text).toContain("state.agent.queueDepth");
    expect(m.text).toContain("state.call.codec");
    expect(m.text).toContain("cursor");
  });

  it("reports unknown fields without the newer-bridge line when the bridge is the same version", async () => {
    snapshot = snapshotWith({ ...IDLE_STATE, speaking: { who: "user" } });

    const { cli: c, mcp: m } = await both();

    const expected = `${head(THIS_VOX)}${REPORT_BODY}\nNote: the snapshot has fields this vox does not know: state.speaking`;
    expect(c.stdout).toBe(`${expected}\n`);
    expect(m.text).toBe(expected);
    expect(m.text).not.toContain("newer than this vox");
  });

  it("reports an older bridge's version without any note, and still exits 0", async () => {
    health = { status: 200, body: { ok: true, version: "0.0.1" } };

    const { cli: c, mcp: m } = await both();

    const expected = `${head(`0.0.1 (this vox ${THIS_VOX})`)}${REPORT_BODY}`;
    expect(c.code).toBe(0);
    expect(c.stdout).toBe(`${expected}\n`);
    expect(m.text).toBe(expected);
  });

  it("reports a bridge of this vox's own version with no parenthetical and no note", async () => {
    const { cli: c, mcp: m } = await both();

    expect(c.stdout).toBe(`${head(THIS_VOX)}${REPORT_BODY}\n`);
    expect(m.text).toBe(`${head(THIS_VOX)}${REPORT_BODY}`);
  });
});

describe("doctor when the bridge's version is unavailable", () => {
  it.each([
    ["/api/health fails", { status: 500, body: { error: "boom" } }],
    ["/api/health is missing", { status: 404, body: { error: "not found" } }],
    ["/api/health has no version", { status: 200, body: { ok: true } }],
    ["/api/health exceeds 64 KiB", { status: 200, body: { version: THIS_VOX, padding: " ".repeat(64 * 1024) } }],
    ["/api/health's version is not a string", { status: 200, body: { ok: true, version: 9 } }],
  ])("says the version is unknown, not an error, when %s", async (_what, answer) => {
    health = answer;

    const { cli: c, mcp: m } = await both();

    const expected = `${head(`unknown (this vox ${THIS_VOX})`)}${REPORT_BODY}`;
    expect(c.code).toBe(0);
    expect(c.stderr).toBe("");
    expect(c.stdout).toBe(`${expected}\n`);
    expect(m.isError).toBe(false);
    expect(m.text).toBe(expected);
  });

  it("does not claim a newer bridge when the version string is not a version", async () => {
    health = { status: 200, body: { ok: true, version: "nightly" } };

    const { mcp: m } = await both();

    expect(m.text).toContain(`Version: nightly (this vox ${THIS_VOX})`);
    expect(m.text).not.toContain("newer than this vox");
  });
});

describe("doctor still refuses what is not a snapshot", () => {
  it.each([
    ["a body that is not JSON", { status: 200, body: "plain text" }],
    ["a snapshot with no state", { status: 200, body: { run: "r", rev: 1, answers: [] } }],
    ["a snapshot with no run", { status: 200, body: { rev: 1, state: IDLE_STATE } }],
    ["a snapshot with no rev", { status: 200, body: { run: "r", state: IDLE_STATE } }],
    ["a snapshot whose state is not an object", { status: 200, body: { run: "r", rev: 1, state: "idle" } }],
    ["a state with a call that is not an object", { status: 200, body: { run: "r", rev: 1, state: { ...IDLE_STATE, call: 3 } } }],
  ])("reports %s as not a state snapshot, exit 1", async (_what, answer) => {
    snapshot = answer;

    const { cli: c, mcp: m } = await both();

    expect(c.code).toBe(1);
    expect(c.stdout).toBe("");
    expect(c.stderr).toContain("Agent Vox's answer was not a state snapshot");
    expect(m.isError).toBe(true);
    expect(m.text).toContain("Agent Vox's answer was not a state snapshot");
  });
});

describe("doctor reports rejected requests on both surfaces", () => {
  it.each([
    [404, `Agent Vox on port PORT has no state snapshot route (HTTP 404); it is older than this vox, so restart it with this version`],
    [503, 'Agent Vox refused the request (HTTP 503): {"error":"unavailable"}'],
  ])("reports HTTP %s as an error with the same recovery advice", async (status, wording) => {
    snapshot = { status, body: { error: "unavailable" } };
    const expected = wording.replace("PORT", String(port));

    const { cli: c, mcp: m } = await both();

    expect(c).toEqual({ code: 1, stdout: "", stderr: `vox: ${expected}\n` });
    expect(m).toEqual({ isError: true, text: expected });
  });
});

describe("doctor never echoes an unknown field's value", () => {
  it("keeps a token inside unknown fields, at any depth, out of both surfaces' output", async () => {
    health = { status: 200, body: { ok: true, version: "999.0.0", messagingToken: FAKE_TOKEN } };
    snapshot = snapshotWith(
      {
        ...IDLE_STATE,
        credentials: { token: FAKE_TOKEN },
        call: { phase: "idle", media: null, secret: FAKE_TOKEN },
        session: null,
      },
      { token: FAKE_TOKEN },
    );

    const { cli: c, mcp: m } = await both();

    for (const output of [c.stdout, c.stderr, m.text]) {
      expect(output).not.toContain(FAKE_TOKEN);
    }
    // The field names are reported, the values are not.
    expect(m.text).toContain("state.credentials");
    expect(m.text).toContain("state.call.secret");
  });

  it("keeps a token placed in the permission's description out of the output, as before", async () => {
    snapshot = snapshotWith({ ...IDLE_STATE, permission: { id: "p", toolName: "Bash", description: `curl -H ${FAKE_TOKEN}` } });

    const { cli: c, mcp: m } = await both();

    expect(c.stdout).toContain("Permission: pending for Bash");
    expect(`${c.stdout}${m.text}`).not.toContain(FAKE_TOKEN);
  });
});

/**
 * A configured name the call cannot use is left out with only a warning where the bridge starts,
 * so doctor says so on both surfaces, from the session's own environment.
 */
describe("doctor and the session's VOX_USER_NAME", () => {
  it("notes, identically on both surfaces, a VOX_USER_NAME the call cannot use and why", async () => {
    const reports = await both({ VOX_USER_NAME: 'Robert "Bob" Smith' });
    const note =
      'Note: VOX_USER_NAME not used: contains a double quote ("); a name is 1 to 40 characters, without control characters, bidirectional controls, zero-width spaces, brackets, double quotes, backticks, backslashes or a vertical bar. The voice agent says "the user".';
    expect(reports.cli.code).toBe(0);
    expect(reports.mcp.isError).toBe(false);
    expect(reports.mcp.text).toBe(`${head(THIS_VOX)}${REPORT_BODY}\n${note}`);
    expect(reports.cli.stdout).toBe(`${reports.mcp.text}\n`);
  });

  /** A throwaway HOME whose `~/.agentvox/.env` holds `text`, readable by others (mode 0644). */
  function homeWithSettings(text: string): { home: string; file: string } {
    const home = mkdtempSync(join(tmpdir(), "agentvox-home-"));
    mkdirSync(join(home, ".agentvox"));
    const file = join(home, ".agentvox", ".env");
    writeFileSync(file, text, { mode: 0o644 });
    chmodSync(file, 0o644);
    return { home, file };
  }

  it("notes a refused VOX_USER_NAME set in ~/.agentvox/.env, on both surfaces, and leaves the file as it was", async () => {
    // Regression: the bridge ignores a refused name from the settings file too, but doctor read
    // only its own environment and said nothing.
    const { home, file } = homeWithSettings('OPENAI_PROJECT_ID=proj_fake\nVOX_USER_NAME="Ada\u200bLovelace"\n');
    const reports = await both({ HOME: home });
    const note =
      'Note: VOX_USER_NAME in ~/.agentvox/.env not used: contains a zero-width space (U+200B); a name is 1 to 40 characters, without control characters, bidirectional controls, zero-width spaces, brackets, double quotes, backticks, backslashes or a vertical bar. The voice agent says "the user".';
    expect(reports.mcp.isError).toBe(false);
    expect(reports.mcp.text).toContain(`\n${note}`);
    expect(reports.cli.stdout).toBe(`${reports.mcp.text}\n`);
    // Read-only: the file is not narrowed to its owner, as loading it at start-up would.
    expect(statSync(file).mode & 0o777).toBe(0o644);
  });

  it("notes a refused name when no bridge answers too, identically on both surfaces", async () => {
    // Regression: the note was added only after a snapshot was read, so with no bridge running
    // (when someone is most likely to wonder why they were not named) doctor said nothing of it.
    const { home } = homeWithSettings('VOX_USER_NAME="Ada [dev]"\n');
    bridge.closeAllConnections();
    await new Promise<void>((resolve) => {
      bridge.close(() => {
        resolve();
      });
    });
    // `port` now refuses connections, as a port with no bridge does.
    const reports = await both({ HOME: home });
    const note =
      'Note: VOX_USER_NAME in ~/.agentvox/.env not used: contains a square bracket ([); a name is 1 to 40 characters, without control characters, bidirectional controls, zero-width spaces, brackets, double quotes, backticks, backslashes or a vertical bar. The voice agent says "the user".';
    expect(reports.cli.code).toBe(1);
    expect(reports.mcp.isError).toBe(true);
    expect(reports.mcp.text).toContain(`\n${note}`);
    expect(reports.cli.stderr).toContain(`\n${note}`);
  });

  it("lets the shell's VOX_USER_NAME win over the file's, as vox start does", async () => {
    const { home } = homeWithSettings('VOX_USER_NAME="Ada [dev]"\n');
    const reports = await both({ HOME: home, VOX_USER_NAME: "Ada" });
    expect(reports.mcp.text).not.toContain("not used");
    expect(reports.cli.stdout).toBe(`${reports.mcp.text}\n`);
  });

  // One case per test: each starts both surfaces, so a loop would put several pairs in one budget.
  it.each(["VOX_USER_NAME=Ada\n", '# VOX_USER_NAME="Ada [dev]"\n'])(
    "adds nothing for a usable name in the file, or a file that only mentions it in a comment (%j)",
    async (text) => {
      const { home } = homeWithSettings(text);
      const reports = await both({ HOME: home });
      expect(reports.mcp.text).not.toContain("not used");
      expect(reports.cli.stdout).toBe(`${reports.mcp.text}\n`);
    },
  );

  it.each([{ VOX_USER_NAME: "Ada" }, { VOX_USER_NAME: "" }, {}])("adds nothing for a usable or unset name (%j)", async (env) => {
    const reports = await both(env);
    expect(reports.mcp.text).toBe(`${head(THIS_VOX)}${REPORT_BODY}`);
    expect(reports.cli.stdout).toBe(`${reports.mcp.text}\n`);
  });
});
