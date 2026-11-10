/**
 * Tests for the bridge guard (`bridge-guard/`): a test must fail, even when the code under test
 * swallows the error, if it reaches the Agent Vox bridge's default port 7331 by any route: directly
 * (`fetch`, `http`, `net`) or through a spawned program (`vox`, a hook script, a
 * Node entry point, a `bash -c`, a helper script). The guard must leave every other port alone.
 *
 * These tests never aim at the real bridge. The guard guards 7331 plus the ports listed in
 * `VOX_TEST_GUARD_EXTRA_PORTS`; here that list names a scratch port with a counting listener, and
 * every route is tried against the scratch port exactly as a test would try it against 7331. A route
 * is blocked when the listener counts no connection and the guard recorded a violation. The file arms
 * the guard itself before any request, so running it without the package's setup stays off 7331.
 *
 * @see ./bridge-guard/net-guard.ts
 * @see ./bridge-guard/spawn-guard.ts
 * @see ./bridge-guard/curl-shim.ts
 */
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  EXTRA_PORTS_ENV,
  drainViolations,
  guardedPorts,
  installFetchGuard,
  installNetGuard,
  isDefaultBridgeTarget,
} from "./bridge-guard/net-guard.ts";
import { DEFAULT_PORT_BLOCKED_ENV, classify, installSpawnGuard, refusalFor } from "./bridge-guard/spawn-guard.ts";

// Arm everything before the first request, whether or not the package's setup file ran.
installNetGuard();
installFetchGuard();
installSpawnGuard();

const ROOT = join(import.meta.dirname, "..");
const SAFE_PATH = process.env["PATH"] ?? "/usr/bin:/bin";
const GUARD_MESSAGE = /default port 7331/;

let dir: string;
/** Counts connections that reached the scratch port: a route is only blocked if this stays 0. */
let hits = 0;
let scratch: net.Server;
let scratchPort = 0;
let previousExtra: string | undefined;
const listeners: http.Server[] = [];

beforeAll(async () => {
  scratch = net.createServer((socket) => {
    hits += 1;
    socket.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok");
  });
  await new Promise<void>((resolve) => scratch.listen(0, "127.0.0.1", resolve));
  scratchPort = (scratch.address() as net.AddressInfo).port;
  previousExtra = process.env[EXTRA_PORTS_ENV];
  process.env[EXTRA_PORTS_ENV] = String(scratchPort);
});

afterAll(async () => {
  if (previousExtra === undefined) Reflect.deleteProperty(process.env, EXTRA_PORTS_ENV);
  else process.env[EXTRA_PORTS_ENV] = previousExtra;
  await new Promise<void>((resolve) => scratch.close(() => { resolve(); }));
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bridge-guard-"));
  hits = 0;
  drainViolations();
});

afterEach(async () => {
  for (const server of listeners.splice(0)) await new Promise<void>((resolve) => server.close(() => { resolve(); }));
});

/** A fake bridge on a port that is not guarded, answering every request with `ok`. */
async function unguardedListener(): Promise<number> {
  const server = http.createServer((_req, res) => res.end("ok"));
  listeners.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as net.AddressInfo).port;
}

function script(name: string, body: string): string {
  mkdirSync(join(dir, "bin"), { recursive: true });
  const path = join(dir, "bin", name);
  writeFileSync(path, body, { mode: 0o755 });
  return path;
}

/** A copy of the real `bin/vox` whose default port is the scratch port, so "unset" reaches the scratch listener. */
function voxCopy(): string {
  const text = readFileSync(join(ROOT, "packages/server/bin/vox"), "utf8");
  return script("vox", text.replaceAll("7331", String(scratchPort)));
}

/** The route was stopped: nothing reached the listener, and the guard recorded why. */
function expectBlocked(): void {
  expect(hits).toBe(0);
  expect(drainViolations().length).toBeGreaterThanOrEqual(1);
}

describe("the guarded ports", () => {
  it("always include 7331, and the extra list only adds", () => {
    expect(guardedPorts().has(7331)).toBe(true);
    expect(guardedPorts().has(scratchPort)).toBe(true);
    const saved = process.env[EXTRA_PORTS_ENV];
    process.env[EXTRA_PORTS_ENV] = "";
    expect([...guardedPorts()]).toEqual([7331]);
    process.env[EXTRA_PORTS_ENV] = "nonsense,,0.5";
    expect([...guardedPorts()]).toEqual([7331]);
    if (saved !== undefined) process.env[EXTRA_PORTS_ENV] = saved;
  });

  it("name the default bridge however the port and loopback host are spelled", () => {
    for (const port of [7331, "7331", " 7331", "0x1CA3", "7331.0", "007331"]) {
      expect(isDefaultBridgeTarget("127.0.0.1", port), String(port)).toBe(true);
    }
    for (const host of [undefined, "localhost", "LOCALHOST.", "[::1]", "::1", "127.1.2.3", "::ffff:127.0.0.1", "::ffff:7f00:1", "0.0.0.0"]) {
      expect(isDefaultBridgeTarget(host, 7331), String(host)).toBe(true);
    }
    expect(isDefaultBridgeTarget("example.com", 7331)).toBe(false);
    expect(isDefaultBridgeTarget("8.8.8.8", 7331)).toBe(false);
    expect(isDefaultBridgeTarget("127.0.0.1", 7332)).toBe(false);
    expect(isDefaultBridgeTarget("127.0.0.1", 73310)).toBe(false);
    expect(isDefaultBridgeTarget("127.0.0.1", "")).toBe(false);
  });
});

describe("a connection to a guarded port from this process", () => {
  const base = (): string => `127.0.0.1:${String(scratchPort)}`;

  it.each(["127.0.0.1", "localhost", "[::1]", "127.1.2.3"])("is refused by fetch with the guard's message, and recorded: %s", async (host) => {
    await expect(fetch(`http://${host}:${String(scratchPort)}/`)).rejects.toThrow(/default port/);
    expect(hits).toBe(0);
    expect(drainViolations()).toHaveLength(1);
  });

  it("is recorded even when the caller swallows the failure as 'not running'", async () => {
    await fetch(`http://${base()}/api/health`).catch(() => "not running");
    expectBlocked();
  });

  it("is refused by http.request and net.connect", async () => {
    const viaHttp = await new Promise<string>((resolve) => {
      http.get({ host: "127.0.0.1", port: scratchPort }).on("error", (e: NodeJS.ErrnoException) => { resolve(e.code ?? ""); });
    });
    const viaNet = await new Promise<string>((resolve) => {
      net.connect(scratchPort, "localhost").on("error", (e: NodeJS.ErrnoException) => { resolve(e.code ?? ""); });
    });
    expect([viaHttp, viaNet]).toEqual(["EBRIDGEGUARD", "EBRIDGEGUARD"]);
    expectBlocked();
  });

  it.each([
    ["a port with a leading space", () => ` ${String(scratchPort)}`, "127.0.0.1"],
    ["a hex port", () => `0x${scratchPort.toString(16)}`, "127.0.0.1"],
    ["a port written as a decimal", () => `${String(scratchPort)}.0`, "127.0.0.1"],
    ["the host localhost.", () => String(scratchPort), "localhost."],
    ["the host 0", () => String(scratchPort), "0"],
    ["the host as a decimal integer", () => String(scratchPort), "2130706433"],
    ["the host as hex", () => String(scratchPort), "0x7f000001"],
    ["the host as an IPv4-mapped IPv6 literal", () => String(scratchPort), "::ffff:7f00:1"],
  ])("is refused with %s", async (_label, port, host) => {
    const code = await new Promise<string>((resolve) => {
      net.connect({ port: port() as unknown as number, host }).on("error", (e: NodeJS.ErrnoException) => { resolve(e.code ?? ""); }).on("connect", () => { resolve("connected"); });
    });
    expect(code).toBe("EBRIDGEGUARD");
    expectBlocked();
  });

  it("leaves a listener on a port that is not guarded alone", async () => {
    const port = await unguardedListener();
    expect(guardedPorts().has(port)).toBe(false);
    const res = await fetch(`http://127.0.0.1:${String(port)}/`);
    expect(await res.text()).toBe("ok");
    expect(drainViolations()).toEqual([]);
  });
});

describe("the curl shim, first on PATH for every spawned program", () => {
  const curl = (...args: string[]): { status: number | null; stderr: string; stdout: string } =>
    spawnSync("curl", ["-sS", "--max-time", "5", ...args], { env: { PATH: SAFE_PATH }, encoding: "utf8" });

  it.each([
    ["a loopback address", (p: number) => [`http://127.0.0.1:${String(p)}/x`]],
    ["localhost", (p: number) => [`http://localhost:${String(p)}/`]],
    ["IPv6 loopback", (p: number) => [`http://[::1]:${String(p)}/`]],
    ["no scheme", (p: number) => [`127.0.0.1:${String(p)}/x`]],
    ["--url", (p: number) => ["--url", `http://127.0.0.1:${String(p)}/`]],
    ["--url=", (p: number) => [`--url=http://127.0.0.1:${String(p)}/`]],
    ["a leading-zero port", (p: number) => [`http://127.0.0.1:0${String(p)}/`]],
    ["userinfo", (p: number) => [`http://user:pw@127.0.0.1:${String(p)}/`]],
    ["a POST with a body", (p: number) => ["-X", "POST", "-d", "{}", `http://127.0.0.1:${String(p)}/api`]],
  ])("refuses and records %s", (_label, argsFor) => {
    const out = curl(...argsFor(scratchPort));
    expect(out.status).toBe(7);
    expect(out.stderr).toMatch(GUARD_MESSAGE);
    expectBlocked();
  });

  it("runs the real curl for any other port", async () => {
    const port = await unguardedListener();
    // Asynchronous: the listener lives in this process and cannot answer while a sync spawn blocks it.
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile("curl", ["-sS", "--max-time", "5", `http://127.0.0.1:${String(port)}/`], { env: { PATH: SAFE_PATH } }, (err, out) => {
        if (err) reject(new Error(err.message));
        else resolve(out);
      });
    });
    expect(stdout).toBe("ok");
    expect(drainViolations()).toEqual([]);
  });

  it("runs a test's own stub when one is next on PATH, and still refuses when the stub would pass through", () => {
    mkdirSync(join(dir, "stub"));
    writeFileSync(join(dir, "stub", "curl"), '#!/usr/bin/env bash\necho "stub saw: ${@: -1}"\n', { mode: 0o755 });
    const env = { PATH: `${join(dir, "stub")}:${SAFE_PATH}` };
    expect(spawnSync("curl", ["http://127.0.0.1:47999/"], { env, encoding: "utf8" }).stdout).toBe("stub saw: http://127.0.0.1:47999/\n");

    // A recording stub (it never names curl) may be handed a guarded URL: that is how a test checks
    // which URL a client built without the request going anywhere.
    const guarded = `http://127.0.0.1:${String(scratchPort)}/`;
    expect(spawnSync("curl", [guarded], { env, encoding: "utf8" }).stdout).toBe(`stub saw: ${guarded}\n`);
    expect(drainViolations()).toEqual([]);

    writeFileSync(join(dir, "stub", "curl"), 'exec /usr/bin/curl "$@"\n', { mode: 0o755 });
    const out = spawnSync("curl", [guarded], { env, encoding: "utf8" });
    expect(out.status).toBe(7);
    expectBlocked();
  });
});

describe("a shell bridge client whose default port is a guarded port", () => {
  const run = (args: string[], env: Record<string, string>, extra?: { input?: string }): void => {
    spawnSync("bash", args, { env, encoding: "utf8", timeout: 20_000, ...extra });
  };

  it("declared as default-port-blocked is admitted, and its curl is refused", () => {
    run([voxCopy(), "say", "hi"], { PATH: SAFE_PATH, [DEFAULT_PORT_BLOCKED_ENV]: "1" });
    expectBlocked();
  });

  it("with VOX_PORT overridden on its own command line is refused", () => {
    run(["-c", `VOX_PORT=${String(scratchPort)} bash "$V" say hi`], { PATH: SAFE_PATH, VOX_PORT: "47999", V: voxCopy() });
    expectBlocked();
  });

  it("with VOX_PORT removed by `env -u` is refused", () => {
    spawnSync("env", ["-u", "VOX_PORT", "bash", voxCopy(), "say", "hi"], { env: { PATH: SAFE_PATH, VOX_PORT: "47999", [DEFAULT_PORT_BLOCKED_ENV]: "1" }, timeout: 20_000 });
    expectBlocked();
  });

  it("started by a bash -c is refused", () => {
    run(["-c", 'bash "$V" say hi'], { PATH: SAFE_PATH, V: voxCopy(), [DEFAULT_PORT_BLOCKED_ENV]: "1" });
    expectBlocked();
  });

  it("started by a helper script the guard does not recognise is refused", () => {
    const helper = script("helper.sh", 'bash "$V" say hi\n');
    run([helper], { PATH: SAFE_PATH, V: voxCopy() });
    expectBlocked();
  });

  it("behind a curl stub that passes through to the real curl is refused", () => {
    mkdirSync(join(dir, "stub"));
    writeFileSync(join(dir, "stub", "curl"), 'exec /usr/bin/curl "$@"\n', { mode: 0o755 });
    run([voxCopy(), "say", "hi"], { PATH: `${join(dir, "stub")}:${SAFE_PATH}` });
    expectBlocked();
  });

  it.each([
    ["localhost", (p: number) => `http://localhost:${String(p)}`],
    ["a port taken from the environment", (p: number) => `http://127.0.0.1:\${HOOK_PORT:-${String(p)}}`],
  ])("a hook script copy addressing %s is refused", (_label, origin) => {
    const text = readFileSync(join(ROOT, "agent-plugins/vox/scripts/bridge-hook.sh"), "utf8").replace(
      'ORIGIN="http://127.0.0.1:7331"',
      `ORIGIN="${origin(scratchPort)}"`,
    );
    const hook = script("bridge-hook.sh", text);
    run([hook, "stop", "4"], { PATH: SAFE_PATH }, { input: "{}" });
    expectBlocked();
  });
});

describe("a Node program the guard does not recognise", () => {
  it("is refused when it calls fetch on a guarded port", () => {
    const file = script("client.mjs", `await fetch("http://127.0.0.1:${String(scratchPort)}/x").catch(() => {});\nconsole.log("done");\n`);
    // A timeout: with the guard gone the child would wait on this process, whose sync spawn blocks the listener.
    const out = spawnSync(process.execPath, [file], { env: { PATH: SAFE_PATH }, encoding: "utf8", timeout: 15_000 });
    expect(out.stdout).toBe("done\n");
    expectBlocked();
  });
});

describe("spawning a recognised bridge client without proof", () => {
  const vox = (): string => script("vox", "#!/usr/bin/env bash\necho ran\n");

  it("throws the guard's message and is recorded", () => {
    expect(() => spawnSync(vox(), ["say", "hello"], { env: { PATH: SAFE_PATH } })).toThrow(GUARD_MESSAGE);
    expect(drainViolations()).toHaveLength(1);
  });

  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["malformed", "abc"],
    ["the default itself", "7331"],
    ["the default with leading zeros", "07331"],
    ["out of range", "70000"],
  ])("with VOX_PORT %s is refused", (_label, value) => {
    const env: Record<string, string> = { PATH: SAFE_PATH };
    if (value !== undefined) env["VOX_PORT"] = value;
    expect(() => execFileSync(vox(), ["say", "hello"], { env })).toThrow(GUARD_MESSAGE);
    expect(drainViolations()).toHaveLength(1);
  });

  it("is refused by every way of starting a process, not only spawnSync", () => {
    const file = vox();
    expect(() => spawn(file, ["say"], { env: { PATH: SAFE_PATH } })).toThrow(GUARD_MESSAGE);
    expect(() => spawn("bash", ["-c", `"${file}" say`], { env: { PATH: SAFE_PATH } })).toThrow(GUARD_MESSAGE);
    expect(drainViolations()).toHaveLength(2);
  });

  it("runs with an explicit test port, a start --port, a stub, or the declaration", () => {
    const file = vox();
    mkdirSync(join(dir, "stub"));
    writeFileSync(join(dir, "stub", "curl"), "#!/usr/bin/env bash\nexit 7\n", { mode: 0o755 });
    for (const [args, env] of [
      [["say"], { PATH: SAFE_PATH, VOX_PORT: "47999" }],
      [["start", "--port", "47999"], { PATH: SAFE_PATH }],
      [["say"], { PATH: `${join(dir, "stub")}:${SAFE_PATH}` }],
      [["say"], { PATH: SAFE_PATH, [DEFAULT_PORT_BLOCKED_ENV]: "1" }],
    ] as const) {
      expect(spawnSync(file, args, { env, encoding: "utf8" }).stdout, JSON.stringify(args)).toBe("ran\n");
    }
    expect(drainViolations()).toEqual([]);
  });

  it("does not take --port as proof for a subcommand that has none", () => {
    expect(refusalFor("vox", ["say", "hi", "--port", "47999"], { PATH: SAFE_PATH })).toMatch(GUARD_MESSAGE);
  });

  it("does not count a curl that is not first on PATH as a stub", () => {
    mkdirSync(join(dir, "stub"));
    writeFileSync(join(dir, "stub", "curl"), "#!/usr/bin/env bash\nexit 7\n", { mode: 0o755 });
    expect(refusalFor(vox(), ["say"], { PATH: `${SAFE_PATH}:${join(dir, "stub")}` })).toMatch(GUARD_MESSAGE);
  });

  it("a Node entry point needs a port too: a curl stub is not proof for it", () => {
    mkdirSync(join(dir, "stub"));
    writeFileSync(join(dir, "stub", "curl"), "#!/usr/bin/env bash\nexit 7\n", { mode: 0o755 });
    const file = script("cli.js", "console.log('x');\n");
    expect(refusalFor(process.execPath, [file], { PATH: `${join(dir, "stub")}:${SAFE_PATH}` })).toMatch(GUARD_MESSAGE);
    expect(refusalFor(process.execPath, [file], { PATH: SAFE_PATH, VOX_PORT: "47999" })).toBeUndefined();
  });
});

describe("recognising a bridge client", () => {
  it("does not mistake a path that merely ends in /vox for the command", () => {
    expect(classify("ls", ["agent-plugins/vox"])).toBeUndefined();
    expect(classify("cp", ["-r", "agent-plugins/vox", "/tmp/x"])).toBeUndefined();
    expect(refusalFor("ls", ["agent-plugins/vox"], { PATH: SAFE_PATH })).toBeUndefined();
  });

  it("recognises vox by command name, bin path or the program itself", () => {
    expect(classify("bash", ["-c", "vox say hi"])?.kind).toBe("shell-client");
    expect(classify("bash", ["/x/packages/server/bin/vox", "say"])?.kind).toBe("shell-client");
    expect(classify("/tmp/t/vox", [])?.kind).toBe("shell-client");
  });

  it("leaves a program that is not a client untouched, with no port at all", () => {
    expect(spawnSync("echo", ["hi"], { env: { PATH: SAFE_PATH }, encoding: "utf8" }).stdout).toBe("hi\n");
    expect(drainViolations()).toEqual([]);
  });
});

describe("a claude run that can fire hooks", () => {
  it("is refused without its own CLAUDE_CONFIG_DIR, whatever the plugin copy says", () => {
    mkdirSync(join(dir, "plugin", "scripts"), { recursive: true });
    writeFileSync(join(dir, "plugin", "scripts", "bridge-hook.sh"), "#!/usr/bin/env bash\nexit 0\n");
    for (const args of [["-p", "hi", "--plugin-dir", join(dir, "plugin")], ["-p", "hi"], ["--print", "hi"]]) {
      expect(() => spawnSync("claude", args, { env: { PATH: SAFE_PATH } }), args.join(" ")).toThrow(/CLAUDE_CONFIG_DIR/);
    }
    expect(drainViolations()).toHaveLength(3);
  });

  it("is admitted with a throwaway config directory, and `claude plugin test` needs none", () => {
    expect(refusalFor("claude", ["-p", "hi", "--plugin-dir", "/x"], { PATH: SAFE_PATH, CLAUDE_CONFIG_DIR: join(dir, "config") })).toBeUndefined();
    expect(refusalFor("claude", ["plugin", "test", "/x"], { PATH: SAFE_PATH })).toBeUndefined();
  });
});

describe("a test that ignores a violation", () => {
  it("still fails its run: an undrained violation turns the test red", () => {
    const vitest = join(ROOT, "node_modules", "vitest", "vitest.mjs");
    const out = spawnSync(process.execPath, [vitest, "run", "--config", join(import.meta.dirname, "bridge-guard-fixtures", "vitest.config.ts")], {
      env: { ...process.env, FIXTURE_GUARDED_PORT: String(scratchPort) },
      encoding: "utf8",
      timeout: 120_000,
    });
    expect(hits).toBe(0);
    expect(out.status).not.toBe(0);
    expect(out.stdout + out.stderr).toMatch(/bridge guard blocked 1 attempt/);
    expect(out.stdout + out.stderr).toMatch(/1 failed/);
  });
});
