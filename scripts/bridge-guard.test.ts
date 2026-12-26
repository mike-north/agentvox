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
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir, userInfo } from "node:os";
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
import {
  DEFAULT_PORT_BLOCKED_ENV,
  classify,
  installSpawnGuard,
  refusalFor,
} from "./bridge-guard/spawn-guard.ts";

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
/** Open connections to the scratch listener, destroyed at the end so closing it cannot wait on a client. */
const scratchSockets = new Set<net.Socket>();
let scratchPort = 0;
let previousExtra: string | undefined;
const listeners: http.Server[] = [];

beforeAll(async () => {
  scratch = net.createServer((socket) => {
    hits += 1;
    scratchSockets.add(socket);
    socket.on("close", () => scratchSockets.delete(socket));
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
  for (const socket of scratchSockets) socket.destroy();
  await new Promise<void>((resolve) =>
    scratch.close(() => {
      resolve();
    }),
  );
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bridge-guard-"));
  mkdirSync(join(dir, "home", ".agentvox", "run"), { recursive: true, mode: 0o700 });
  hits = 0;
  drainViolations();
});

afterEach(async () => {
  for (const server of listeners.splice(0))
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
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
  it.skipIf(process.platform !== "darwin")("also denies the user's bridge socket directory in the ordinary test profile", () => {
    const wrapper = join(ROOT, "scripts/test-sandboxed.sh");
    const accountHome = realpathSync(userInfo().homedir);
    const out = spawnSync("/bin/bash", [wrapper, "--print-profile"], {
      env: { HOME: "", PATH: SAFE_PATH }, encoding: "utf8",
    });
    expect(out.status).toBe(0);
    expect(out.stdout).toContain(`(deny network-outbound (remote unix-socket (subpath "${accountHome}/.agentvox/run")))`);
  });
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
    for (const host of [
      undefined,
      "localhost",
      "LOCALHOST.",
      "[::1]",
      "::1",
      "127.1.2.3",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "0.0.0.0",
    ]) {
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

  it.each(["127.0.0.1", "localhost", "[::1]", "127.1.2.3"])(
    "is refused by fetch with the guard's message, and recorded: %s",
    async (host) => {
      await expect(fetch(`http://${host}:${String(scratchPort)}/`)).rejects.toThrow(/default port/);
      expect(hits).toBe(0);
      expect(drainViolations()).toHaveLength(1);
    },
  );

  it("is recorded even when the caller swallows the failure as 'not running'", async () => {
    await fetch(`http://${base()}/api/health`).catch(() => "not running");
    expectBlocked();
  });

  it("is refused by http.request and net.connect", async () => {
    const viaHttp = await new Promise<string>((resolve) => {
      http.get({ host: "127.0.0.1", port: scratchPort }).on("error", (e: NodeJS.ErrnoException) => {
        resolve(e.code ?? "");
      });
    });
    const viaNet = await new Promise<string>((resolve) => {
      net.connect(scratchPort, "localhost").on("error", (e: NodeJS.ErrnoException) => {
        resolve(e.code ?? "");
      });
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
      net
        .connect({ port: port() as unknown as number, host })
        .on("error", (e: NodeJS.ErrnoException) => {
          resolve(e.code ?? "");
        })
        .on("connect", () => {
          resolve("connected");
        });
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
    spawnSync("curl", ["-sS", "--max-time", "5", ...args], {
      env: { PATH: SAFE_PATH },
      encoding: "utf8",
      timeout: 15_000,
    });

  it.each([
    ["a loopback address", (p: number) => [`http://127.0.0.1:${String(p)}/x`]],
    ["localhost", (p: number) => [`http://localhost:${String(p)}/`]],
    ["IPv6 loopback", (p: number) => [`http://[::1]:${String(p)}/`]],
    ["no scheme", (p: number) => [`127.0.0.1:${String(p)}/x`]],
    ["--url", (p: number) => ["--url", `http://127.0.0.1:${String(p)}/`]],
    ["--url=", (p: number) => [`--url=http://127.0.0.1:${String(p)}/`]],
    ["a leading-zero port", (p: number) => [`http://127.0.0.1:0${String(p)}/`]],
    ["userinfo", (p: number) => [`http://user:pw@127.0.0.1:${String(p)}/`]],
    [
      "a POST with a body",
      (p: number) => ["-X", "POST", "-d", "{}", `http://127.0.0.1:${String(p)}/api`],
    ],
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
      execFile(
        "curl",
        ["-sS", "--max-time", "5", `http://127.0.0.1:${String(port)}/`],
        { env: { PATH: SAFE_PATH } },
        (err, out) => {
          if (err) reject(new Error(err.message));
          else resolve(out);
        },
      );
    });
    expect(stdout).toBe("ok");
    expect(drainViolations()).toEqual([]);
  });

  it("lets a test's own recording stub see an ordinary URL", () => {
    mkdirSync(join(dir, "stub"));
    writeFileSync(join(dir, "stub", "curl"), '#!/usr/bin/env bash\necho "stub saw: ${@: -1}"\n', {
      mode: 0o755,
    });
    const env = { PATH: `${join(dir, "stub")}:${SAFE_PATH}` };
    expect(
      spawnSync("curl", ["http://127.0.0.1:47999/"], { env, encoding: "utf8", timeout: 15_000 })
        .stdout,
    ).toBe("stub saw: http://127.0.0.1:47999/\n");
    expect(drainViolations()).toEqual([]);
  });

  // A stub that hands a guarded URL on to the real curl must never get it, whatever its shebang: the
  // shim refuses by URL and does not guess what a stub does with it.
  it.each([
    ["#!/bin/bash", '#!/bin/bash\nexec /usr/bin/curl "$@"\n'],
    ["#!/usr/bin/env bash", '#!/usr/bin/env bash\n"$REAL_CURL" "$@"\n'],
    ["no shebang", 'exec /usr/bin/curl "$@"\n'],
    [
      "a recording line before the pass-through",
      '#!/bin/bash\necho "$@" >> /dev/null\nexec /usr/bin/curl "$@"\n',
    ],
  ])("refuses a guarded URL for a pass-through stub with %s", (_label, body) => {
    mkdirSync(join(dir, "stub"));
    writeFileSync(join(dir, "stub", "curl"), body, { mode: 0o755 });
    const env = { PATH: `${join(dir, "stub")}:${SAFE_PATH}`, REAL_CURL: "/usr/bin/curl" };
    const out = spawnSync(
      "curl",
      ["-sS", "--max-time", "5", `http://127.0.0.1:${String(scratchPort)}/`],
      { env, encoding: "utf8", timeout: 15_000 },
    );
    expect(out.status).toBe(7);
    expectBlocked();
  });

  it("hands a guarded URL to a script stub only for a test that declares it asserts the URL", () => {
    mkdirSync(join(dir, "stub"));
    writeFileSync(join(dir, "stub", "curl"), '#!/bin/bash\necho "stub saw: ${@: -1}"\n', {
      mode: 0o755,
    });
    const guarded = `http://127.0.0.1:${String(scratchPort)}/`;
    const path = `${join(dir, "stub")}:${SAFE_PATH}`;
    expect(
      spawnSync("curl", [guarded], { env: { PATH: path }, encoding: "utf8", timeout: 15_000 })
        .status,
    ).toBe(7);
    expectBlocked();
    const declared = spawnSync("curl", [guarded], {
      env: { PATH: path, VOX_TEST_STUB_SEES_GUARDED_URL: "1" },
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(declared.stdout).toBe(`stub saw: ${guarded}\n`);
    expect(drainViolations()).toEqual([]);
  });

  it.each([
    ["an octal-octet loopback host", (p: number) => [`http://0177.0.0.1:${String(p)}/`]],
    ["a hex-octet loopback host", (p: number) => [`http://0x7f.0.0.1:${String(p)}/`]],
    [
      "--resolve",
      (p: number) => [
        "--resolve",
        `example.test:80:127.0.0.1`,
        "--connect-to",
        `::127.0.0.1:${String(p)}`,
        "http://example.test/",
      ],
    ],
    [
      "--connect-to",
      (p: number) => [
        "--connect-to",
        `example.test:80:localhost:${String(p)}`,
        "http://example.test/",
      ],
    ],
    [
      "--resolve to a guarded port",
      (p: number) => [
        "--resolve",
        `example.test:${String(p)}:127.0.0.1`,
        `http://example.test:${String(p)}/`,
      ],
    ],
  ])("refuses %s", (_label, argsFor) => {
    const out = spawnSync("curl", ["-sS", "--max-time", "5", ...argsFor(scratchPort)], {
      env: { PATH: SAFE_PATH },
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(out.status).toBe(7);
    expectBlocked();
  });

  it.each([["-K"], ["--config"]])("refuses a config file (%s) that names a guarded url", (flag) => {
    const cfg = join(dir, "curl.cfg");
    writeFileSync(cfg, `silent\nurl = "http://127.0.0.1:${String(scratchPort)}/x"\n`);
    const out = spawnSync("curl", ["-sS", "--max-time", "5", flag, cfg], {
      env: { PATH: SAFE_PATH },
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(out.status).toBe(7);
    expectBlocked();
  });
});

describe("a shell bridge client whose default port is a guarded port", () => {
  const run = (args: string[], env: Record<string, string>, extra?: { input?: string }): void => {
    spawnSync("bash", args, { env: { HOME: join(dir, "home"), ...env }, encoding: "utf8", timeout: 20_000, ...extra });
  };

  it("declared as default-port-blocked is admitted, and its curl is refused", () => {
    run([voxCopy(), "say", "hi"], { PATH: SAFE_PATH, [DEFAULT_PORT_BLOCKED_ENV]: "1" });
    expectBlocked();
  });

  it("with VOX_PORT overridden on its own command line is refused", () => {
    run(["-c", `VOX_PORT=${String(scratchPort)} bash "$V" say hi`], {
      PATH: SAFE_PATH,
      VOX_PORT: "47999",
      V: voxCopy(),
    });
    expectBlocked();
  });

  it("with VOX_PORT removed by `env -u` is refused", () => {
    spawnSync("env", ["-u", "VOX_PORT", "bash", voxCopy(), "say", "hi"], {
      env: { HOME: join(dir, "home"), PATH: SAFE_PATH, VOX_PORT: "47999", [DEFAULT_PORT_BLOCKED_ENV]: "1" },
      timeout: 20_000,
    });
    expectBlocked();
  });

  it("started by a bash -c is refused", () => {
    run(["-c", 'bash "$V" say hi'], {
      PATH: SAFE_PATH,
      V: voxCopy(),
      [DEFAULT_PORT_BLOCKED_ENV]: "1",
    });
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
    [
      "a port taken from the environment",
      (p: number) => `http://127.0.0.1:\${HOOK_PORT:-${String(p)}}`,
    ],
  ])("a hook script copy addressing %s is refused", (_label, origin) => {
    const text = readFileSync(
      join(ROOT, "agent-plugins/agentvox/scripts/bridge-hook.sh"),
      "utf8",
    ).replace("DEFAULT_PORT='7331'", `DEFAULT_PORT='${String(scratchPort)}'`)
      .replace('ORIGIN="http://127.0.0.1:${DEFAULT_PORT}"', `ORIGIN="${origin(scratchPort)}"`);
    // The hook connects only when the check beside it finds the socket directory private.
    script("private-socket.sh", readFileSync(join(ROOT, "agent-plugins/agentvox/scripts/private-socket.sh"), "utf8"));
    mkdirSync(join(dir, "home", ".agentvox", "run"), { recursive: true, mode: 0o700 });
    const hook = script("bridge-hook.sh", text);
    run([hook, "stop", "4"], { PATH: SAFE_PATH }, { input: "{}" });
    expectBlocked();
  });
});

describe("a Node program the guard does not recognise", () => {
  it("is refused when it calls fetch on a guarded port", () => {
    const file = script(
      "client.mjs",
      `await fetch("http://127.0.0.1:${String(scratchPort)}/x").catch(() => {});\nconsole.log("done");\n`,
    );
    // A timeout: with the guard gone the child would wait on this process, whose sync spawn blocks the listener.
    const out = spawnSync(process.execPath, [file], {
      env: { PATH: SAFE_PATH },
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(out.stdout).toBe("done\n");
    expectBlocked();
  });
});

describe("spawning a recognised bridge client without proof", () => {
  const vox = (): string => script("vox", "#!/usr/bin/env bash\necho ran\n");

  it("throws the guard's message and is recorded", () => {
    expect(() => spawnSync(vox(), ["say", "hello"], { env: { PATH: SAFE_PATH } })).toThrow(
      GUARD_MESSAGE,
    );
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
    expect(() => spawn("bash", ["-c", `"${file}" say`], { env: { PATH: SAFE_PATH } })).toThrow(
      GUARD_MESSAGE,
    );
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
      expect(spawnSync(file, args, { env, encoding: "utf8" }).stdout, JSON.stringify(args)).toBe(
        "ran\n",
      );
    }
    expect(drainViolations()).toEqual([]);
  });

  it("does not take --port as proof for a subcommand that has none", () => {
    expect(refusalFor("vox", ["say", "hi", "--port", "47999"], { PATH: SAFE_PATH })).toMatch(
      GUARD_MESSAGE,
    );
  });

  it("does not count a curl that is not first on PATH as a stub", () => {
    mkdirSync(join(dir, "stub"));
    writeFileSync(join(dir, "stub", "curl"), "#!/usr/bin/env bash\nexit 7\n", { mode: 0o755 });
    expect(refusalFor(vox(), ["say"], { PATH: `${SAFE_PATH}:${join(dir, "stub")}` })).toMatch(
      GUARD_MESSAGE,
    );
  });

  it("a Node entry point needs a port too: a curl stub is not proof for it", () => {
    mkdirSync(join(dir, "stub"));
    writeFileSync(join(dir, "stub", "curl"), "#!/usr/bin/env bash\nexit 7\n", { mode: 0o755 });
    const file = script("cli.js", "console.log('x');\n");
    expect(
      refusalFor(process.execPath, [file], { PATH: `${join(dir, "stub")}:${SAFE_PATH}` }),
    ).toMatch(GUARD_MESSAGE);
    expect(
      refusalFor(process.execPath, [file], { PATH: SAFE_PATH, VOX_PORT: "47999" }),
    ).toBeUndefined();
  });
});

describe("recognising a bridge client", () => {
  it("does not mistake a path that merely ends in /vox for the command", () => {
    expect(classify("ls", ["agent-plugins/agentvox"])).toBeUndefined();
    expect(classify("cp", ["-r", "agent-plugins/agentvox", "/tmp/x"])).toBeUndefined();
    expect(refusalFor("ls", ["agent-plugins/agentvox"], { PATH: SAFE_PATH })).toBeUndefined();
  });

  it("recognises vox by command name, bin path or the program itself", () => {
    expect(classify("bash", ["-c", "vox say hi"])?.kind).toBe("shell-client");
    expect(classify("bash", ["/x/packages/server/bin/vox", "say"])?.kind).toBe("shell-client");
    expect(classify("/tmp/t/vox", [])?.kind).toBe("shell-client");
  });

  it("leaves a program that is not a client untouched, with no port at all", () => {
    expect(spawnSync("echo", ["hi"], { env: { PATH: SAFE_PATH }, encoding: "utf8" }).stdout).toBe(
      "hi\n",
    );
    expect(drainViolations()).toEqual([]);
  });
});

describe("a claude run that can fire hooks", () => {
  it("is refused without its own CLAUDE_CONFIG_DIR, whatever the plugin copy says", () => {
    mkdirSync(join(dir, "plugin", "scripts"), { recursive: true });
    writeFileSync(
      join(dir, "plugin", "scripts", "bridge-hook.sh"),
      "#!/usr/bin/env bash\nexit 0\n",
    );
    for (const args of [
      ["-p", "hi", "--plugin-dir", join(dir, "plugin")],
      ["-p", "hi"],
      ["--print", "hi"],
    ]) {
      expect(refusalFor("claude", args, { PATH: SAFE_PATH }), args.join(" ")).toMatch(
        /CLAUDE_CONFIG_DIR/,
      );
    }
  });

  it("is admitted with a throwaway config directory, and `claude plugin test` needs none", () => {
    expect(
      refusalFor("claude", ["-p", "hi", "--plugin-dir", "/x"], {
        PATH: SAFE_PATH,
        CLAUDE_CONFIG_DIR: join(dir, "config"),
      }),
    ).toBeUndefined();
    expect(refusalFor("claude", ["plugin", "test", "/x"], { PATH: SAFE_PATH })).toBeUndefined();
  });
});

describe("a test that ignores a violation", () => {
  it("still fails its run: an undrained violation turns the test red", () => {
    const vitest = join(ROOT, "node_modules", "vitest", "vitest.mjs");
    const out = spawnSync(
      process.execPath,
      [
        vitest,
        "run",
        "--config",
        join(import.meta.dirname, "bridge-guard-fixtures", "vitest.config.ts"),
      ],
      {
        env: { ...process.env, FIXTURE_GUARDED_PORT: String(scratchPort) },
        encoding: "utf8",
        timeout: 120_000,
      },
    );
    expect(hits).toBe(0);
    expect(out.status).not.toBe(0);
    expect(out.stdout + out.stderr).toMatch(/bridge guard blocked 1 attempt/);
    expect(out.stdout + out.stderr).toMatch(/1 failed/);
  });
});

describe("children that rebuild their environment", () => {
  const run = (args: string[], env: Record<string, string>): void => {
    spawnSync("bash", args, { env: { HOME: join(dir, "home"), ...env }, encoding: "utf8", timeout: 20_000 });
  };

  it("a shell client started with no PATH at all still gets the curl shim", () => {
    run([voxCopy(), "say", "hi"], { [DEFAULT_PORT_BLOCKED_ENV]: "1" });
    expectBlocked();
  });

  it("a shell client with VOX_PORT unset and no PATH still gets the curl shim", () => {
    // Unset, not empty: `vox` refuses an empty VOX_PORT before it reaches curl, so only an unset one
    // sends it to the default port.
    run(["-c", 'unset VOX_PORT; /bin/bash "$V" say hi'], {
      V: voxCopy(),
      [DEFAULT_PORT_BLOCKED_ENV]: "1",
    });
    expectBlocked();
  });

  it("a Node child that builds its grandchild's environment from scratch passes the guards on (bash vox)", () => {
    const file = script(
      "grandchild.mjs",
      `import { spawnSync } from "node:child_process";\nspawnSync("bash", [${JSON.stringify(voxCopy())}, "say", "hi"], { env: { HOME: ${JSON.stringify(join(dir, "home"))}, PATH: ${JSON.stringify(SAFE_PATH)}, ${DEFAULT_PORT_BLOCKED_ENV}: "1" }, timeout: 15000 });\nconsole.log("done");\n`,
    );
    const out = spawnSync(process.execPath, [file], {
      env: { PATH: SAFE_PATH },
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(out.stdout).toBe("done\n");
    expectBlocked();
  });

  it("a Node child that builds its grandchild's environment from scratch passes the guards on (Node fetch)", () => {
    const leaf = script(
      "leaf.mjs",
      `await fetch("http://127.0.0.1:${String(scratchPort)}/").catch(() => {});\n`,
    );
    const file = script(
      "grandchild-node.mjs",
      `import { spawnSync } from "node:child_process";\nspawnSync(process.execPath, [${JSON.stringify(leaf)}], { env: { PATH: ${JSON.stringify(SAFE_PATH)} }, timeout: 15000 });\nconsole.log("done");\n`,
    );
    const out = spawnSync(process.execPath, [file], {
      env: { PATH: SAFE_PATH },
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(out.stdout).toBe("done\n");
    expectBlocked();
  });
});

/**
 * The environment guards travel in the environment, so a child that drops it (`env -i`, a rewritten
 * `PATH`, `/usr/bin/curl` by absolute path) escapes them. `scripts/test-sandboxed.sh` closes that on
 * macOS with a kernel rule inherited by every descendant. These tests apply the wrapper's own profile
 * to the scratch port and try each escape.
 */
// sandbox-exec cannot nest ("sandbox_apply: Operation not permitted"), so these tests apply their own
// scratch-port profile only in a run that is not already inside the wrapper; `pnpm test:sandbox`
// is that run.
describe("the test sandbox wrapper", () => {
  const wrapper = join(import.meta.dirname, "test-sandboxed.sh");
  const cleanEnv = (extra: Record<string, string> = {}): Record<string, string> => {
    const env: Record<string, string> = { PATH: SAFE_PATH, ...extra };
    return env;
  };

  /** The wrapper's profile with `VOX_TEST_GUARD_EXTRA_PORTS` set to `ports` (the guard hands this process's value to every child). */
  const profileFor = (ports: string | undefined): string => {
    const saved = process.env[EXTRA_PORTS_ENV];
    if (ports === undefined) Reflect.deleteProperty(process.env, EXTRA_PORTS_ENV);
    else process.env[EXTRA_PORTS_ENV] = ports;
    try {
      return spawnSync("bash", [wrapper, "--print-profile"], { env: cleanEnv(), encoding: "utf8" })
        .stdout;
    } finally {
      if (saved === undefined) Reflect.deleteProperty(process.env, EXTRA_PORTS_ENV);
      else process.env[EXTRA_PORTS_ENV] = saved;
    }
  };

  it.skipIf(process.platform !== "darwin")("denies exactly port 7331 by default, and adds the extra ports", () => {
    const account = realpathSync(userInfo().homedir);
    expect(profileFor(undefined)).toContain(`(deny network-outbound (remote unix-socket (subpath "${account}/.agentvox/run")))`);
    expect(profileFor("5000, 6000,x")).toContain('(deny network-outbound (remote ip "localhost:5000"))(deny network-outbound (remote ip "localhost:6000"))');
  });

  it("refuses a test account-home fixture outside the wrapper self-test", () => {
    const out = spawnSync("bash", [wrapper, "--print-profile"], {
      env: cleanEnv({ VOX_TEST_ACCOUNT_HOME_FIXTURE: "/tmp" }), encoding: "utf8",
    });
    expect(out.status).toBe(78);
    expect(out.stderr).toMatch(/self-test/);
  });

  it.skipIf(process.platform !== "darwin")("adds a self-test fixture without replacing the real account home", () => {
    const fixture = realpathSync(mkdtempSync(join(tmpdir(), "vox-account-profile-")));
    try {
      const out = spawnSync("bash", [wrapper, "--print-profile"], {
        env: cleanEnv({ VOX_TEST_SANDBOX_SELF_TEST: "1", VOX_TEST_ACCOUNT_HOME_FIXTURE: fixture }), encoding: "utf8",
      });
      expect(out.status).toBe(0);
      expect(out.stdout).toContain(`(subpath "${realpathSync(userInfo().homedir)}/.agentvox/run")`);
      expect(out.stdout).toContain(`(subpath "${fixture}/.agentvox/run")`);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "darwin")("denies the canary port 9 as well, which a run claiming to be sandboxed must find denied", () => {
    expect(profileFor(undefined)).toContain('(deny network-outbound (remote ip "localhost:9"))');
  });

  it("executes on non-macOS even when HOME does not exist", () => {
    const bin = mkdtempSync(join(tmpdir(), "vox-uname-"));
    try {
      writeFileSync(join(bin, "uname"), "#!/bin/sh\necho Linux\n", { mode: 0o755 });
      const out = spawnSync("/bin/bash", [wrapper, "/usr/bin/printf", "ran"], {
        env: cleanEnv({ PATH: `${bin}:${SAFE_PATH}`, HOME: join(bin, "missing") }), encoding: "utf8",
      });
      expect(out.status).toBe(0);
      expect(out.stdout).toBe("ran");
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it.each([
    ["--print-profile", 0],
    ["--can-apply", 1],
  ] as const)("handles %s on non-macOS without resolving HOME", (option, status) => {
    const bin = mkdtempSync(join(tmpdir(), "vox-uname-option-"));
    try {
      writeFileSync(join(bin, "uname"), "#!/bin/sh\necho Linux\n", { mode: 0o755 });
      const out = spawnSync("/bin/bash", [wrapper, option], {
        env: cleanEnv({ PATH: `${bin}:${SAFE_PATH}`, HOME: join(bin, "missing") }), encoding: "utf8",
      });
      expect(out.status).toBe(status);
      expect(out.stdout).toBe("");
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("refuses without a command", () => {
    expect(spawnSync("bash", [wrapper], { env: cleanEnv(), encoding: "utf8" }).status).toBe(2);
  });

  /** The agent-session option's variables, with `home` as HOME and `socketDirs` guarded too. */
  const agentEnv = (home: string, socketDirs?: string): Record<string, string> =>
    cleanEnv({
      HOME: home,
      VOX_TEST_GUARD_AGENT_SESSION: "1",
      ...(socketDirs === undefined ? {} : { VOX_TEST_GUARD_EXTRA_SOCKET_DIRS: socketDirs }),
    });

  // Bug: `hc run … curl` from a scratch session reached the stand-in port,
  // because Herdr's daemon, not the sandboxed session, started curl.
  it.skipIf(process.platform !== "darwin")("for an agent session, also denies the launchers that run a command outside the sandbox, and the user's Herdr and bridge sockets", () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "vox-agent-profile-")));
    const profile = spawnSync("bash", [wrapper, "--print-profile"], {
      env: agentEnv(home, "/tmp/guarded,relative,/tmp/also"),
      encoding: "utf8",
    }).stdout;
    for (const launcher of [
      `${home}/.local/bin/hc`,
      `${home}/.local/bin/herdr-agent`,
      "/opt/homebrew/bin/herdr",
      "/usr/bin/open",
      "/usr/bin/osascript",
      "/bin/launchctl",
    ]) {
      expect(profile).toContain(`(deny process-exec (literal "${launcher}"))`);
    }
    for (const socketDir of [
      `${home}/.local/state/herdr-core`,
      `${home}/.agentvox/run`,
      "/tmp/guarded",
      "/tmp/also",
    ]) {
      expect(profile).toContain(
        `(deny network-outbound (remote unix-socket (subpath "${socketDir}")))`,
      );
    }
    expect(profile).not.toContain('"relative"');
    // Ordinary tests deny the account's bridge socket without the launcher restrictions.
    expect(profileFor(undefined)).not.toMatch(/process-exec/);
    rmSync(home, { recursive: true, force: true });
  });

  it.skipIf(process.platform !== "darwin")("for an agent session, refuses to run without HOME, which names the sockets to deny", () => {
    const out = spawnSync("bash", [wrapper, "echo", "ran"], {
      env: cleanEnv({ VOX_TEST_GUARD_AGENT_SESSION: "1" }),
      encoding: "utf8",
    });
    expect(out.status).toBe(78);
    expect(out.stderr).toMatch(/needs HOME/);
    expect(out.stdout).toBe("");
  });

  // These tests apply sandbox rules themselves, and sandbox-exec cannot nest: they run only where the
  // wrapper's own probe says a profile can be applied and the opt-out is not set.
  const skipReason = ((): string | undefined => {
    if (process.platform !== "darwin") return "not macOS";
    if (process.env["VOX_TEST_NO_SANDBOX"] === "1") return "VOX_TEST_NO_SANDBOX=1";
    if (process.env["VOX_TEST_SANDBOXED"] === "1")
      return "already inside the wrapper; run pnpm test:sandbox";
    if (
      spawnSync("bash", [wrapper, "--can-apply"], { env: cleanEnv(), timeout: 15_000 }).status !== 0
    ) {
      return "a sandbox rule cannot be applied here (already sandboxed)";
    }
    return undefined;
  })();

  // The default reporter prints only a count of skipped tests, so say why here.
  if (skipReason !== undefined) console.warn(`bridge-guard: sandbox tests skipped: ${skipReason}`);

  describe.skipIf(skipReason !== undefined)(
    `on macOS, with the profile applied to the scratch port${skipReason === undefined ? "" : ` (skipped: ${skipReason})`}`,
    () => {
      /**
       * The outer sandboxes an agent's own sandbox can resemble: one that denies something, and an
       * all-allow one, which macOS accepts a trivial nested profile inside but not the real one.
       */
      const OUTER_PROFILES = [
        [
          "one that denies a harmless port",
          '(version 1)(allow default)(deny network-outbound (remote ip "localhost:9"))',
        ],
        ["an all-allow one", "(version 1)(allow default)"],
      ] as const;

      /** Runs the wrapper inside an outer sandbox. */
      const insideOuterSandbox = (
        outer: string,
        env: Record<string, string>,
        ...command: string[]
      ): { status: number | null; stdout: string; stderr: string } =>
        spawnSync("sandbox-exec", ["-p", outer, "bash", wrapper, ...command], {
          env: cleanEnv(env),
          encoding: "utf8",
          timeout: 20_000,
        });

      it.each(OUTER_PROFILES)("refuses with exit 78 and its message inside %s", (_label, outer) => {
        const out = insideOuterSandbox(outer, {}, "echo", "ran");
        expect(out.status).toBe(78);
        expect(out.stderr).toMatch(/REFUSING to run: the sandbox rule cannot be applied here/);
        expect(out.stdout).toBe("");
      });

      it.each(OUTER_PROFILES)(
        "with VOX_TEST_NO_SANDBOX=1 warns, then runs the command inside %s",
        (_label, outer) => {
          const out = insideOuterSandbox(outer, { VOX_TEST_NO_SANDBOX: "1" }, "echo", "ran");
          expect(out.status).toBe(0);
          expect(out.stderr).toMatch(/WARNING/);
          expect(out.stdout).toBe("ran\n");
        },
      );

      it("does not trust VOX_TEST_SANDBOXED=1: it refuses when the canary port is not denied", () => {
        const out = spawnSync("bash", [wrapper, "echo", "ran"], {
          env: cleanEnv({ VOX_TEST_SANDBOXED: "1" }),
          encoding: "utf8",
          timeout: 20_000,
        });
        expect(out.status).toBe(78);
        expect(out.stderr).toMatch(/not under the sandbox rule/);
        expect(out.stdout).toBe("");
      });

      it("does not let a pass-through stub reach a listener, even with the declared exception", async () => {
        mkdirSync(join(dir, "stub"));
        writeFileSync(join(dir, "stub", "curl"), '#!/bin/bash\nexec /usr/bin/curl "$@"\n', {
          mode: 0o755,
        });
        const env = {
          PATH: `${join(dir, "stub")}:${SAFE_PATH}`,
          VOX_TEST_STUB_SEES_GUARDED_URL: "1",
        };
        const code = await new Promise<number>((resolve) => {
          execFile(
            "curl",
            ["-sS", "--max-time", "5", `http://127.0.0.1:${String(scratchPort)}/`],
            { env, timeout: 20_000 },
            (err) => {
              resolve(
                err === null
                  ? 0
                  : (((err as NodeJS.ErrnoException & { code?: number }).code as
                      number | undefined) ?? 1),
              );
            },
          );
        });
        expect(code).not.toBe(0);
        expect(hits).toBe(0);
      });

      it("does not wrap twice when the variable is true", () => {
        const out = spawnSync("bash", [wrapper, "bash", wrapper, "echo", "inner"], {
          env: cleanEnv(),
          encoding: "utf8",
          timeout: 20_000,
        });
        expect(out.stdout).toBe("inner\n");
      });

      /** Runs `command` under the wrapper's profile for the scratch port, asynchronously so the listener answers. */
      const sandboxed = (...command: string[]): Promise<{ code: number | null; stdout: string }> =>
        new Promise((resolve) => {
          const env = cleanEnv({
            [EXTRA_PORTS_ENV]: String(scratchPort),
            HOME: dir,
            [DEFAULT_PORT_BLOCKED_ENV]: "1",
          });
          execFile("bash", [wrapper, ...command], { env, timeout: 20_000 }, (err, stdout) => {
            resolve({
              code:
                err === null
                  ? 0
                  : (((err as NodeJS.ErrnoException & { code?: number }).code as
                      number | undefined) ?? 1),
              stdout,
            });
          });
        });
      const url = (): string => `http://127.0.0.1:${String(scratchPort)}/`;

      it("refuses a nested wrapper that adds an unguarded port before starting its command", async () => {
        const sentinel = join(dir, "inner-started");
        const command = script(
          "inner-command",
          '#!/bin/bash\n: > "$1"\nexec /usr/bin/curl -q -sS --max-time 5 "$2"\n',
        );
        const out = await new Promise<{ code: number | string | undefined; stderr: string }>((resolve) => {
          // The spawn guard supplies the scratch port to children. Only the inner wrapper requests it.
          execFile(
            "/usr/bin/env",
            [
              "-u",
              EXTRA_PORTS_ENV,
              "/bin/bash",
              wrapper,
              "/usr/bin/env",
              `${EXTRA_PORTS_ENV}=${String(scratchPort)}`,
              "/bin/bash",
              wrapper,
              command,
              sentinel,
              url(),
            ],
            { env: cleanEnv({ HOME: dir }), encoding: "utf8", timeout: 20_000 },
            (err, _stdout, stderr) => {
              resolve({ code: err === null ? 0 : (err.code ?? undefined), stderr });
            },
          );
        });
        expect({ code: out.code, hits, commandStarted: existsSync(sentinel) }).toEqual({
          code: 78,
          hits: 0,
          commandStarted: false,
        });
        expect(out.stderr).toContain(
          `the inherited sandbox does not cover requested extra port ${String(scratchPort)}`,
        );
      });

      it("is needed: an unsandboxed `env -i curl` reaches a listener on the port (control)", async () => {
        const out = await new Promise<number>((resolve) => {
          execFile("env", ["-i", "/usr/bin/curl", "-s", "--max-time", "5", url()], (err) => {
            resolve(err === null ? 0 : 1);
          });
        });
        expect(out).toBe(0);
        expect(hits).toBe(1);
      });

      it.each([
        ["env -i curl", ["env", "-i", "/usr/bin/curl", "-s", "--max-time", "5"]],
        ["curl by absolute path", ["/usr/bin/curl", "-s", "--max-time", "5"]],
      ])("stops %s", async (_label, argv) => {
        const out = await sandboxed(...argv, url());
        expect(out.code).toBe(7); // curl: could not connect, not the wrapper refusing (78)
        expect(hits).toBe(0);
      });

      it("stops a PATH rewritten inside the child", async () => {
        const out = await sandboxed(
          "bash",
          "-c",
          `export PATH=/usr/bin:$PATH; curl -s --max-time 5 ${url()}`,
        );
        expect(out.code).toBe(7); // curl: could not connect, not the wrapper refusing (78)
        expect(hits).toBe(0);
      });

      it("stops `env -i bash vox say` and `env -i node` fetch", async () => {
        const viaVox = await sandboxed("env", "-i", "/bin/bash", voxCopy(), "say", "hi");
        // vox reports a refused connection as "not running" and exits 0; what matters is that nothing arrived.
        expect(viaVox.stdout).toMatch(/not running/);
        const file = script(
          "envi.mjs",
          `await fetch("${url()}").then(() => console.log("reached"), (e) => console.log("blocked", e.cause?.code ?? e.message));\n`,
        );
        const viaNode = await sandboxed("env", "-i", process.execPath, file);
        expect(viaNode.stdout).toMatch(/^blocked/);
        expect(hits).toBe(0);
      });

      it("stops execSync('env -i curl') inside a Node child", async () => {
        const file = script(
          "execsync.mjs",
          `import { execSync } from "node:child_process";\ntry { execSync("env -i /usr/bin/curl -s --max-time 5 ${url()}"); console.log("reached"); } catch { console.log("blocked"); }\n`,
        );
        const out = await sandboxed(process.execPath, file);
        expect(out.stdout).toBe("blocked\n");
        expect(hits).toBe(0);
      });

      /** Runs a bash script under the agent-session profile, asynchronously so listeners answer. */
      const agentSandboxed = (
        home: string,
        socketDirs: string,
        bashScript: string,
        ...args: string[]
      ): Promise<string> =>
        new Promise((resolve) => {
          execFile(
            "bash",
            [wrapper, "/bin/bash", "-c", bashScript, "agent", ...args],
            { env: agentEnv(home, socketDirs), timeout: 20_000 },
            (_err, stdout) => {
              resolve(stdout);
            },
          );
        });

      /** A Unix-socket listener at `path` that counts connections. */
      const socketListener = async (
        path: string,
      ): Promise<{ count: () => number; close: () => void }> => {
        let n = 0;
        const server = net.createServer((socket) => {
          n += 1;
          socket.destroy();
        });
        await new Promise<void>((resolve) => server.listen(path, resolve));
        return { count: () => n, close: () => server.close() };
      };

      /** A short owner-only folder under the real /tmp (socket paths are limited to 104 bytes). */
      const shortDir = (prefix: string): string => realpathSync(mkdtempSync(join("/tmp", prefix)));

      it.each(["empty", "redirected", "symlink"] as const)("denies the account socket when HOME is %s", async (kind) => {
        const account = shortDir("vox-account-home-");
        const other = shortDir("vox-other-home-");
        const alias = join(other, "alias");
        mkdirSync(join(account, ".agentvox", "run"), { recursive: true });
        symlinkSync(account, alias);
        const path = join(account, ".agentvox", "run", "proof.sock");
        let connections = 0;
        const listener = http.createServer((_req, res) => { connections += 1; res.end("ok"); });
        await new Promise<void>((resolve) => { listener.listen(path, resolve); });
        const curl = ["-q", "--noproxy", "*", "--unix-socket", path, "-fsS", "--max-time", "3", "http://127.0.0.1/proof"];
        try {
          const control = await new Promise<number>((resolve) => { execFile("/usr/bin/curl", curl, { timeout: 5000 }, (err) => { resolve(err === null ? 0 : 1); }); });
          expect(control).toBe(0);
          expect(connections).toBe(1);
          const selectedHome = kind === "empty" ? "" : kind === "redirected" ? other : alias;
          const code = await new Promise<number>((resolve) => {
            execFile("bash", [wrapper, "/usr/bin/curl", ...curl], {
              env: cleanEnv({ HOME: selectedHome, VOX_TEST_SANDBOX_SELF_TEST: "1", VOX_TEST_ACCOUNT_HOME_FIXTURE: account }), timeout: 10000,
            }, (err) => { resolve(err === null ? 0 : Number((err as NodeJS.ErrnoException).code)); });
          });
          expect(code).toBe(7);
          expect(connections).toBe(1);
        } finally {
          await new Promise<void>((resolve) => { listener.close(() => { resolve(); }); });
          rmSync(account, { recursive: true, force: true });
          rmSync(other, { recursive: true, force: true });
        }
      });

      it("for an agent session, stops a launcher under HOME, open and osascript from running", async () => {
        const home = shortDir("vox-guard-home-");
        try {
          mkdirSync(join(home, ".local", "bin"), { recursive: true });
          writeFileSync(join(home, ".local", "bin", "hc"), "#!/bin/sh\necho ran\n", {
            mode: 0o755,
          });
          // Control: outside the rule the stand-in launcher runs.
          expect(execFileSync(join(home, ".local", "bin", "hc"), { encoding: "utf8" })).toBe(
            "ran\n",
          );
          const out = await agentSandboxed(
            home,
            "",
            '"$HOME/.local/bin/hc" >/dev/null 2>&1; echo "hc=$?"; /usr/bin/osascript -e 1 >/dev/null 2>&1; echo "osascript=$?"; /usr/bin/open -h >/dev/null 2>&1; echo "open=$?"; /usr/bin/true; echo "true=$?"',
          );
          // 126: the kernel refused to run it ("Operation not permitted").
          expect(out).toBe("hc=126\nosascript=126\nopen=126\ntrue=0\n");
        } finally {
          rmSync(home, { recursive: true, force: true });
        }
      });

      it("for an agent session, stops Unix-socket connections into the user's bridge folder and a guarded folder, and leaves others alone", async () => {
        const home = shortDir("vox-guard-home-");
        const guarded = shortDir("vox-guard-sock-");
        const open = shortDir("vox-guard-open-");
        mkdirSync(join(home, ".agentvox", "run"), { recursive: true });
        const bridgeSocket = await socketListener(join(home, ".agentvox", "run", "7331.sock"));
        const guardedSocket = await socketListener(join(guarded, "s.sock"));
        const openSocket = await socketListener(join(open, "s.sock"));
        try {
          const out = await agentSandboxed(
            home,
            guarded,
            'for s in "$@"; do /usr/bin/nc -U "$s" </dev/null >/dev/null 2>&1; echo "$?"; done',
            join(home, ".agentvox", "run", "7331.sock"),
            join(guarded, "s.sock"),
            join(open, "s.sock"),
          );
          expect(out.trim().split("\n")).toHaveLength(3);
          expect([bridgeSocket.count(), guardedSocket.count(), openSocket.count()]).toEqual([
            0, 0, 1,
          ]);
        } finally {
          for (const l of [bridgeSocket, guardedSocket, openSocket]) l.close();
          for (const d of [home, guarded, open]) rmSync(d, { recursive: true, force: true });
        }
      });

      it("leaves a port that is not guarded alone", async () => {
        const port = await unguardedListener();
        const out = await sandboxed(
          "/usr/bin/curl",
          "-s",
          "--max-time",
          "5",
          `http://127.0.0.1:${String(port)}/`,
        );
        expect(out.stdout).toBe("ok");
      });
    },
  );
});

describe("the backstops leave what the code under test observes alone", () => {
  // A guard must not change what a program sees: a child whose PATH holds no curl must still find
  // none, or code that reports "curl is missing" would be told otherwise.
  it("a child whose PATH has no curl still finds none", () => {
    mkdirSync(join(dir, "empty"));
    const out = spawnSync("/bin/bash", ["-c", "command -v curl || echo none"], {
      env: { PATH: join(dir, "empty") },
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(out.stdout).toBe("none\n");
    expect(drainViolations()).toEqual([]);
  });

  it("a child whose PATH has a curl finds the shim first", () => {
    const out = spawnSync("/bin/bash", ["-c", "command -v curl"], {
      env: { PATH: SAFE_PATH },
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(out.stdout).toMatch(/vox-guard-curl-[^/]+\/curl\n$/);
  });
});

describe("a program that hands an address to another application", () => {
  // Refused by the pure check: if the guard ever failed, a real `open` would start a browser.
  const url = (): string => `http://127.0.0.1:${String(scratchPort)}/`;

  it.each([
    ["open", ["-g", "{url}"]],
    ["xdg-open", ["{url}"]],
    ["/usr/bin/open", ["-a", "Safari", "{url}"]],
    ["osascript", ["-e", 'tell application "Safari" to open location "{url}"']],
    ["/bin/sh", ["-c", "open {url}"]],
    ["bash", ["-c", 'open -g "{url}"']],
    ["osascript", ["-e", 'open location "{url}"']],
    ["osascript", ["-l", "JavaScript", "-e", 'Application("Safari").openLocation("{url}")']],
  ])("%s with a guarded loopback URL is refused", (file, args) => {
    const resolved = args.map((a) => a.replace("{url}", url()));
    expect(refusalFor(file, resolved, { PATH: SAFE_PATH })).toMatch(GUARD_MESSAGE);
  });

  it("is admitted for another port, or when no guarded URL is on the command line", () => {
    expect(refusalFor("open", ["http://127.0.0.1:47999/"], { PATH: SAFE_PATH })).toBeUndefined();
    expect(refusalFor("open", ["README.md"], { PATH: SAFE_PATH })).toBeUndefined();
    expect(
      refusalFor("osascript", ["-e", 'tell application "Finder" to activate'], { PATH: SAFE_PATH }),
    ).toBeUndefined();
    expect(refusalFor("/bin/sh", ["-c", "open README.md"], { PATH: SAFE_PATH })).toBeUndefined();
  });
});
