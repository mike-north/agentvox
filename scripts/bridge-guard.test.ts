/**
 * Tests for the bridge guard (`bridge-guard/`): a test must fail, even when the code under test
 * swallows the error, if it reaches the Agent Vox bridge's default port 7331, whether directly
 * (`fetch`, `http`, `net`) or through a spawned `vox`, hook script or Node entry point; and the
 * guard must leave every other port alone.
 *
 * Each case that provokes the guard on purpose consumes the violation with `drainViolations`, so
 * the suite's own after-each check stays green. Nothing here connects to 7331: the guard stops
 * the connection before it leaves the process.
 *
 * @see ./bridge-guard/net-guard.ts
 * @see ./bridge-guard/spawn-guard.ts
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_PORT_BLOCKED_ENV } from "./bridge-guard/spawn-guard.ts";
import { drainViolations, isDefaultBridgeTarget } from "./bridge-guard/net-guard.ts";

let dir: string;
const listeners: http.Server[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bridge-guard-"));
});

afterEach(async () => {
  for (const server of listeners.splice(0)) await new Promise<void>((resolve) => server.close(() => { resolve(); }));
});

/** A fake bridge on a port the OS chose, answering every request with `ok`. */
async function fakeListener(): Promise<number> {
  const server = http.createServer((_req, res) => res.end("ok"));
  listeners.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as net.AddressInfo).port;
}

function script(name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
}

const SAFE_PATH = process.env["PATH"] ?? "/usr/bin:/bin";

describe("a connection to the default port from this process", () => {
  it.each(["http://127.0.0.1:7331/", "http://localhost:7331/", "http://[::1]:7331/", "http://127.1.2.3:7331/x"])(
    "is refused by fetch with the guard's message, and recorded: %s",
    async (url) => {
      await expect(fetch(url)).rejects.toThrow(/default port 7331/);
      expect(drainViolations()).toHaveLength(1);
    },
  );

  it("is recorded even when the caller swallows the failure as 'not running'", async () => {
    await fetch("http://127.0.0.1:7331/api/health").catch(() => "not running");
    expect(drainViolations()).toHaveLength(1);
  });

  it("is refused by http.request and net.connect, by number or by string port", async () => {
    const viaHttp = await new Promise<string>((resolve) => {
      http.get({ host: "127.0.0.1", port: 7331 }).on("error", (e: NodeJS.ErrnoException) => { resolve(e.code ?? ""); });
    });
    const viaNet = await new Promise<string>((resolve) => {
      net.connect(7331, "localhost").on("error", (e: NodeJS.ErrnoException) => { resolve(e.code ?? ""); });
    });
    const viaString = await new Promise<string>((resolve) => {
      net.connect({ port: "7331" as unknown as number, host: "127.0.0.1" }).on("error", (e: NodeJS.ErrnoException) => {
        resolve(e.code ?? "");
      });
    });
    expect([viaHttp, viaNet, viaString]).toEqual(["EBRIDGEGUARD", "EBRIDGEGUARD", "EBRIDGEGUARD"]);
    expect(drainViolations()).toHaveLength(3);
  });

  it("leaves a fake listener on any other port alone", async () => {
    const port = await fakeListener();
    expect(port).not.toBe(7331);
    const res = await fetch(`http://127.0.0.1:${String(port)}/`);
    expect(await res.text()).toBe("ok");
    expect(drainViolations()).toEqual([]);
  });

  it("names only loopback hosts on 7331 as the default bridge", () => {
    expect(isDefaultBridgeTarget("127.0.0.1", 7331)).toBe(true);
    expect(isDefaultBridgeTarget(undefined, "7331")).toBe(true);
    expect(isDefaultBridgeTarget("::ffff:127.0.0.1", 7331)).toBe(true);
    expect(isDefaultBridgeTarget("example.com", 7331)).toBe(false);
    expect(isDefaultBridgeTarget("127.0.0.1", 7332)).toBe(false);
    expect(isDefaultBridgeTarget("127.0.0.1", 73310)).toBe(false);
  });
});

describe("spawning a shell bridge client", () => {
  const vox = (): string => script("vox", "#!/usr/bin/env bash\necho ran\n");

  it("without a test port or a stub throws the guard's message and is recorded", () => {
    const file = vox();
    expect(() => spawnSync(file, ["say", "hello"], { env: { PATH: SAFE_PATH } })).toThrow(/default port 7331/);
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
    const file = vox();
    const env: Record<string, string> = { PATH: SAFE_PATH };
    if (value !== undefined) env["VOX_PORT"] = value;
    expect(() => execFileSync(file, ["say", "hello"], { env })).toThrow(/default port 7331/);
    expect(drainViolations()).toHaveLength(1);
  });

  it("is refused by every way of starting a process, not only spawnSync", () => {
    const file = vox();
    expect(() => spawn(file, ["say"], { env: { PATH: SAFE_PATH } })).toThrow(/default port 7331/);
    expect(() => spawn("bash", ["-c", `"${file}" say`], { env: { PATH: SAFE_PATH } })).toThrow(/default port 7331/);
    expect(drainViolations()).toHaveLength(2);
  });

  it("runs with an explicit test port", () => {
    const file = vox();
    const out = spawnSync(file, ["say", "hello"], { env: { PATH: SAFE_PATH, VOX_PORT: "47999" }, encoding: "utf8" });
    expect(out.stdout).toBe("ran\n");
    expect(drainViolations()).toEqual([]);
  });

  it("runs with a curl stub first on PATH, with VOX_PORT unset or empty", () => {
    const file = vox();
    mkdirSync(join(dir, "stub"));
    writeFileSync(join(dir, "stub", "curl"), "#!/usr/bin/env bash\nexit 7\n");
    for (const env of [
      { PATH: `${join(dir, "stub")}:${SAFE_PATH}` },
      { PATH: `${join(dir, "stub")}:${SAFE_PATH}`, VOX_PORT: "" },
    ]) {
      expect(spawnSync(file, ["say", "hello"], { env, encoding: "utf8" }).stdout).toBe("ran\n");
    }
    expect(drainViolations()).toEqual([]);
  });

  it("does not count a curl that is not first on PATH as a stub", () => {
    const file = vox();
    mkdirSync(join(dir, "stub"));
    writeFileSync(join(dir, "stub", "curl"), "#!/usr/bin/env bash\nexit 7\n");
    expect(() => spawnSync(file, ["say"], { env: { PATH: `${SAFE_PATH}:${join(dir, "stub")}` } })).toThrow(/default port/);
    expect(drainViolations()).toHaveLength(1);
  });
});

describe("spawning a Node bridge client", () => {
  /** A client entry point that tries the default port the way a `fetch`-based `vox link` would. */
  const cli = (): string => script("cli.js", "await fetch('http://127.0.0.1:7331/api/x').catch(() => {});\nconsole.log('done');\n");

  it("a curl stub is not enough: without a test port it is refused", () => {
    const file = cli();
    mkdirSync(join(dir, "stub"));
    writeFileSync(join(dir, "stub", "curl"), "#!/usr/bin/env bash\nexit 7\n");
    expect(() => spawnSync(process.execPath, [file], { env: { PATH: `${join(dir, "stub")}:${SAFE_PATH}` } })).toThrow(
      /default port 7331/,
    );
    expect(drainViolations()).toHaveLength(1);
  });

  it("with an explicit test port is admitted", () => {
    const file = cli();
    // The script still aims at 7331, so the in-child block fires: this also proves the preload.
    const out = spawnSync(process.execPath, [file], { env: { PATH: SAFE_PATH, VOX_PORT: "47999" }, encoding: "utf8" });
    expect(out.stdout).toBe("done\n");
    expect(drainViolations()).toHaveLength(1);
  });

  it("declared as default-port-blocked is admitted, and a connection to 7331 from inside the child fails the spawner", () => {
    const file = cli();
    const env = { PATH: SAFE_PATH, [DEFAULT_PORT_BLOCKED_ENV]: "1" };
    const out = spawnSync(process.execPath, [file], { env, encoding: "utf8" });
    expect(out.stdout).toBe("done\n");
    const violations = drainViolations();
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatch(/default port 7331/);
  });

  it("an entry point that does not reach 7331 leaves nothing recorded", () => {
    const file = script("cli.ts", "console.log('quiet');\n");
    const out = spawnSync(process.execPath, [file], { env: { PATH: SAFE_PATH, VOX_PORT: "47999" }, encoding: "utf8" });
    expect(out.stdout).toBe("quiet\n");
    expect(drainViolations()).toEqual([]);
  });
});

describe("spawning the plugin's hook script", () => {
  const original = (origin: string): string => `#!/usr/bin/env bash\nORIGIN="${origin}"\necho "$ORIGIN"\n`;

  it("a copy that still addresses 7331 is refused; a copy rewritten to a test port runs", () => {
    const bad = script("bridge-hook.sh", original("http://127.0.0.1:7331"));
    expect(() => spawnSync("/bin/bash", [bad, "stop", "4"], { env: { PATH: SAFE_PATH } })).toThrow(/still addresses 7331/);
    expect(drainViolations()).toHaveLength(1);

    mkdirSync(join(dir, "copy"));
    writeFileSync(join(dir, "copy", "bridge-hook.sh"), original("http://127.0.0.1:47999"));
    const out = spawnSync("/bin/bash", [join(dir, "copy", "bridge-hook.sh"), "stop", "4"], {
      env: { PATH: SAFE_PATH },
      encoding: "utf8",
    });
    expect(out.stdout).toBe("http://127.0.0.1:47999\n");
    expect(drainViolations()).toEqual([]);
  });

  it("the real claude CLI with a plugin copy that still addresses 7331 is refused", () => {
    mkdirSync(join(dir, "plugin", "scripts"), { recursive: true });
    writeFileSync(join(dir, "plugin", "scripts", "bridge-hook.sh"), original("http://127.0.0.1:7331"));
    expect(() => spawnSync("claude", ["-p", "hi", "--plugin-dir", join(dir, "plugin")], { env: { PATH: SAFE_PATH } })).toThrow(
      /still addresses 7331/,
    );
    expect(drainViolations()).toHaveLength(1);
  });
});

describe("spawning something that is not a bridge client", () => {
  it("is untouched, with no port at all", () => {
    expect(spawnSync("echo", ["hi"], { env: { PATH: SAFE_PATH }, encoding: "utf8" }).stdout).toBe("hi\n");
    expect(drainViolations()).toEqual([]);
  });
});
