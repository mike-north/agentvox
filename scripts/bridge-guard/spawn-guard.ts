/**
 * Keeps tests from starting a program that could reach the default bridge port.
 *
 * The network guard (`net-guard.ts`) only sees sockets opened inside its own process. A program a
 * test spawns picks its own port from its own environment and command line; when `VOX_PORT` is
 * unset, empty or malformed that port is 7331. This module patches every way `node:child_process`
 * starts a process, and does two separate things:
 *
 *  1. **Backstops, for every child, whatever it is.** Each child's environment gets the network
 *     guard as a `--import` preload (so a Node program blocks the guarded ports, and the preload
 *     installs this spawn guard too, so its own children get the same), the shared violation log,
 *     and a guard-owned `curl` shim first on `PATH` (`curl-shim.ts`; a child with no `PATH` gets one
 *     made of the shim and the usual system directories). These make the guarded ports unreachable
 *     through a `bash -c`, a helper script, a `VOX_PORT=` override or a pass-through `curl` stub.
 *     They travel in the environment, so a process that rebuilds its environment drops them:
 *     `env -i`, a `PATH` rewritten inside a child, `/usr/bin/curl` by absolute path, and a worker
 *     thread (Node runs no `--import` in one). On macOS `scripts/test-sandboxed.sh` closes those
 *     with a kernel-level rule that every descendant inherits; elsewhere no live bridge runs.
 *  2. **A clear early refusal, for recognised bridge clients.** `vox`, `start-bridge.sh`,
 *     `bridge-hook.sh`, a Node `cli`/`voice-tools` entry and a `claude` run that can fire hooks
 *     must come with proof that the test thought about the port: an explicit test port (`VOX_PORT`,
 *     or `--port` on `start`), a `curl` stub first on `PATH` (shell clients), the declaration
 *     `VOX_TEST_DEFAULT_PORT_BLOCKED=1` (the test asserts an unset or invalid port's behaviour and
 *     relies on the backstops), or, for hooks, a script that no longer addresses 7331. `claude`
 *     must have its own `CLAUDE_CONFIG_DIR`, so the user's installed plugin cannot run. Recognition
 *     is a heuristic that only shapes the error; safety rests on the backstops.
 *
 * Owns spawn interception and the backstops. Never edits product code or a test's own arguments.
 */
import cp from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { writeCurlShim } from "./curl-shim.ts";
import {
  BridgeGuardViolation,
  DEFAULT_BRIDGE_PORT,
  EXTRA_PORTS_ENV,
  GUARD_LOG_ENV,
  defaultPortMessage,
  isDefaultBridgeTarget,
  reportViolation,
} from "./net-guard.ts";

/** Set to "1" by a test that exercises an unset, empty or invalid `VOX_PORT` and relies on the backstops. */
export const DEFAULT_PORT_BLOCKED_ENV = "VOX_TEST_DEFAULT_PORT_BLOCKED";

const PRELOAD_URL = pathToFileURL(join(import.meta.dirname, "child-preload.ts")).href;

type Kind = "shell-client" | "node-client" | "bridge-hook" | "claude";

/** True for a word that is the `vox` command: `vox` alone or a `bin/vox` path, not any path ending in `vox`. */
function isVoxCommand(word: string, file: string): boolean {
  return (
    word === "vox" ||
    word.endsWith("/bin/vox") ||
    word.endsWith(".bin/vox") ||
    (word === file && basename(word) === "vox")
  );
}

/** The words of a command line, including those inside a `bash -c` script: `printf x | bash "$BIN" say` is a call to `vox`. */
function commandWords(file: string, args: readonly string[]): string[] {
  return [file, ...args].flatMap((t) => [t, ...t.split(/[\s"'`|;&()]+/)]).filter((t) => t !== "");
}

/** What kind of bridge client a command line is, or undefined when it is not recognised as one. */
export function classify(
  file: string,
  args: readonly string[],
): { kind: Kind; script?: string } | undefined {
  // Words inside a `bash -c` script count too: `printf x | bash "$BIN" say` is a call to `vox`.
  const words = [file, ...args]
    .flatMap((t) => [t, ...t.split(/[\s"'`|;&()]+/)])
    .filter((t) => t !== "");
  if (basename(file) === "claude") {
    const hooksCanFire = args.some((a) => a === "-p" || a === "--print" || a === "--plugin-dir");
    return hooksCanFire ? { kind: "claude" } : undefined;
  }
  const hook = words.find((t) => t.endsWith("bridge-hook.sh"));
  if (hook !== undefined) return { kind: "bridge-hook", script: hook };
  if (words.some((t) => t.endsWith("start-bridge.sh") || isVoxCommand(t, file)))
    return { kind: "shell-client" };
  if (words.some((t) => /^(cli|voice-tools)\.(js|ts)$/.test(basename(t))))
    return { kind: "node-client" };
  return undefined;
}

/** True when `VOX_PORT` is a valid port that is not the default one. */
function hasExplicitTestPort(env: Record<string, string | undefined>): boolean {
  const value = env["VOX_PORT"];
  if (value === undefined || !/^\d+$/.test(value)) return false;
  const port = Number.parseInt(value, 10);
  return port >= 1 && port <= 65535 && port !== DEFAULT_BRIDGE_PORT;
}

/** True when the command is `start ... --port <valid, non-default>`, the only subcommand that takes `--port`. */
function hasExplicitStartPort(args: readonly string[]): boolean {
  const start = args.indexOf("start");
  const at = args.indexOf("--port");
  const value = start >= 0 && at > start ? args[at + 1] : undefined;
  return value !== undefined && hasExplicitTestPort({ VOX_PORT: value });
}

/** True when the first `PATH` entry holds a `curl`, i.e. the test put a stub in front of the real one. */
function hasCurlStub(env: Record<string, string | undefined>): boolean {
  const first = (env["PATH"] ?? "").split(delimiter)[0];
  return first !== undefined && first !== "" && existsSync(join(first, "curl"));
}

/** True when the hook script at `path` has no uncommented line naming 7331. */
function scriptAvoidsDefaultPort(path: string | undefined): boolean {
  if (path === undefined) return false;
  try {
    const live = readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#"));
    return !live.some((line) => line.includes(String(DEFAULT_BRIDGE_PORT)));
  } catch {
    return false;
  }
}

/** True when a `claude` run has its own config directory, so the user's installed plugins cannot load. */
function hasIsolatedClaudeConfig(env: Record<string, string | undefined>): boolean {
  const dir = env["CLAUDE_CONFIG_DIR"];
  return dir !== undefined && dir !== "" && dir !== join(homedir(), ".claude");
}

/** True when `word` is, or contains, a URL (or `host:port` form) addressing a guarded port on this machine. */
function namesGuardedUrl(word: string): boolean {
  for (const match of word.match(/(?:[a-z][a-z0-9+.-]*:\/\/)?[^\s"'<>]+/gi) ?? []) {
    try {
      const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(match) ? match : `http://${match}`);
      if (url.port !== "" && isDefaultBridgeTarget(url.hostname, url.port)) return true;
    } catch {
      // Not a URL; keep looking.
    }
  }
  return false;
}

/**
 * Why a command that hands a URL to another application may not run: `open`, `xdg-open` and
 * `osascript` start their target through LaunchServices (or the desktop), outside this process
 * tree, where the kernel rule in `scripts/test-sandboxed.sh` does not reach. A guarded loopback URL
 * in the command line is refused, whatever the verb or script language (`tell application`, `open
 * location`, JXA `openLocation`), and also when the program is named inside a `sh -c` or `bash -c`
 * script (the same word split `classify` uses).
 */
function launcherRefusal(file: string, args: readonly string[]): string | undefined {
  const words = commandWords(file, args);
  const launches = words.some((w) => ["open", "xdg-open", "osascript"].includes(basename(w)));
  if (!launches || !args.some(namesGuardedUrl)) return undefined;
  return `${defaultPortMessage(`Spawning ${basename(file)} ${args.join(" ")}`.trim())} It would hand the address to another application, outside the reach of the test sandbox.`;
}

/** Why the spawn may not run, or undefined when it is not a recognised client or has its proof. */
export function refusalFor(
  file: string,
  args: readonly string[],
  env: Record<string, string | undefined>,
): string | undefined {
  const launcher = launcherRefusal(file, args);
  if (launcher !== undefined) return launcher;
  const client = classify(file, args);
  if (client === undefined) return undefined;
  const what = defaultPortMessage(`Spawning ${basename(file)} ${args.join(" ")}`.trim());
  if (client.kind === "claude") {
    return hasIsolatedClaudeConfig(env)
      ? undefined
      : `${what} It was spawned without its own CLAUDE_CONFIG_DIR, so the user's installed agentvox plugin could run its hooks. Give it a throwaway CLAUDE_CONFIG_DIR.`;
  }
  const declared = env[DEFAULT_PORT_BLOCKED_ENV] === "1";
  if (client.kind === "bridge-hook") {
    if (scriptAvoidsDefaultPort(client.script) || hasCurlStub(env) || declared) return undefined;
    return `${what} The hook script still addresses 7331. Rewrite its origin to a test port, put a curl stub first on PATH, or set ${DEFAULT_PORT_BLOCKED_ENV}=1.`;
  }
  if (hasExplicitTestPort(env) || hasExplicitStartPort(args) || declared) return undefined;
  if (client.kind === "shell-client" && hasCurlStub(env)) return undefined;
  return `${what} It was spawned with VOX_PORT=${JSON.stringify(env["VOX_PORT"] ?? null)}. Set VOX_PORT to a test port, put a curl stub first on PATH (shell clients), or set ${DEFAULT_PORT_BLOCKED_ENV}=1 to assert the default-port behaviour with the guard's backstops in place.`;
}

/** Environment variable naming the shim directory, so a child that installs this guard reuses it. */
const SHIM_DIR_ENV = "VOX_TEST_GUARD_SHIM_DIR";

/** The directory holding the guard's `curl` shim, created on first use and shared with descendants. */
function curlShimDir(): string {
  const existing = process.env[SHIM_DIR_ENV];
  if (existing !== undefined && existing !== "" && existsSync(join(existing, "curl")))
    return existing;
  const dir = writeCurlShim(mkdtempSync(join(tmpdir(), "vox-guard-curl-")));
  process.env[SHIM_DIR_ENV] = dir;
  return dir;
}

/** Where a child with no `PATH` of its own finds programs: bash's usual default. */
const DEFAULT_SEARCH_PATH = "/usr/local/bin:/usr/bin:/bin";

/** True when some directory on `path` holds a `curl`: only then can a child reach the network through it. */
function pathHoldsCurl(path: string): boolean {
  return path.split(delimiter).some((dir) => dir !== "" && existsSync(join(dir, "curl")));
}

/**
 * What every child is given on top of the environment its test chose. The `curl` shim goes in only
 * when the child's effective search path (its own `PATH`, or the default one when it has none)
 * holds a `curl`; a path with none must stay without one, or the guard would change what the code
 * under test sees ("curl is missing").
 */
export function backstopsFor(env: Record<string, string | undefined>): Record<string, string> {
  const add: Record<string, string> = {};
  const options = env["NODE_OPTIONS"] ?? "";
  const preload = `--import ${PRELOAD_URL}`;
  add["NODE_OPTIONS"] = options.includes(PRELOAD_URL)
    ? options
    : options === ""
      ? preload
      : `${options} ${preload}`;
  const log = process.env[GUARD_LOG_ENV];
  if (log !== undefined && log !== "") add[GUARD_LOG_ENV] = log;
  const extra = process.env[EXTRA_PORTS_ENV];
  if (extra !== undefined && extra !== "") add[EXTRA_PORTS_ENV] = extra;
  // The sandbox wrapper's marker and opt-out are carried down so the shim can tell which rule applies.
  for (const name of ["VOX_TEST_SANDBOXED", "VOX_TEST_NO_SANDBOX"]) {
    const value = process.env[name];
    if (value !== undefined && value !== "") add[name] = value;
  }
  const path = env["PATH"] ?? DEFAULT_SEARCH_PATH;
  if (pathHoldsCurl(path)) {
    const dir = curlShimDir();
    add[SHIM_DIR_ENV] = dir;
    if (path.split(delimiter)[0] !== dir) add["PATH"] = `${dir}${delimiter}${path}`;
  }
  return add;
}

function toRecord(pairs: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of pairs) {
    const at = pair.indexOf("=");
    if (at > 0) out[pair.slice(0, at)] = pair.slice(at + 1);
  }
  return out;
}

/** Throws a recorded violation when a recognised client has no proof; otherwise returns the backstops to add. */
function admit(
  file: string,
  args: readonly string[],
  env: Record<string, string | undefined>,
): Record<string, string> {
  const refusal = refusalFor(file, args, env);
  if (refusal !== undefined) {
    reportViolation(refusal);
    throw new BridgeGuardViolation(refusal);
  }
  return backstopsFor(env);
}

interface SpawnOptionsLike {
  env?: NodeJS.ProcessEnv | undefined;
  [key: string]: unknown;
}

function withAdditions(
  options: SpawnOptionsLike | undefined,
  add: Record<string, string>,
): SpawnOptionsLike {
  return { ...options, env: { ...(options?.env ?? process.env), ...add } };
}

const INSTALLED = Symbol.for("agentvox.spawnGuard");

/** Patches every `node:child_process` entry point. Idempotent. */
export function installSpawnGuard(): void {
  const holder = cp as unknown as Record<symbol, unknown>;
  if (holder[INSTALLED] === true) return;

  // Async family (spawn, execFile, exec, fork) all start a process through ChildProcess#spawn.
  const proto = cp.ChildProcess.prototype as unknown as {
    spawn: (
      this: unknown,
      options: { file: string; args: string[]; envPairs: string[] },
    ) => unknown;
  };
  const originalSpawn = proto.spawn;
  proto.spawn = function guardedSpawn(options) {
    const add = admit(options.file, options.args.slice(1), toRecord(options.envPairs));
    const kept = options.envPairs.filter(
      (pair) => !Object.keys(add).some((k) => pair.startsWith(`${k}=`)),
    );
    const pairs = Object.entries(add).map(([k, v]) => `${k}=${v}`);
    return Reflect.apply(originalSpawn, this, [{ ...options, envPairs: [...kept, ...pairs] }]);
  };

  // The sync family does not go through ChildProcess#spawn, and each calls its own internal spawnSync.
  const spawnSyncOriginal = cp.spawnSync;
  const execFileSyncOriginal = cp.execFileSync;
  const execSyncOriginal = cp.execSync;

  const split = (
    a?: unknown,
    b?: unknown,
  ): { args: string[]; options: SpawnOptionsLike | undefined } =>
    Array.isArray(a)
      ? { args: a as string[], options: b as SpawnOptionsLike | undefined }
      : { args: [], options: a as SpawnOptionsLike | undefined };

  (cp as { spawnSync: unknown }).spawnSync = (file: string, a?: unknown, b?: unknown) => {
    const { args, options } = split(a, b);
    const add = admit(file, args, options?.env ?? process.env);
    return spawnSyncOriginal(file, args, withAdditions(options, add) as cp.SpawnSyncOptions);
  };
  (cp as { execFileSync: unknown }).execFileSync = (file: string, a?: unknown, b?: unknown) => {
    const { args, options } = split(a, b);
    const add = admit(file, args, options?.env ?? process.env);
    return execFileSyncOriginal(file, args, withAdditions(options, add) as cp.ExecFileSyncOptions);
  };
  (cp as { execSync: unknown }).execSync = (command: string, options?: SpawnOptionsLike) => {
    const add = admit("sh", ["-c", command], options?.env ?? process.env);
    return execSyncOriginal(command, withAdditions(options, add) as cp.ExecSyncOptions);
  };

  holder[INSTALLED] = true;
  syncBuiltinESMExports();
}
