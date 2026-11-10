/**
 * Keeps tests from starting a program that could reach the default bridge port.
 *
 * The network guard (`net-guard.ts`) only sees sockets opened inside its own process. A program a
 * test spawns picks its own port from its own environment and command line; when `VOX_PORT` is
 * unset, empty or malformed that port is 7331. This module patches every way `node:child_process`
 * starts a process, and does two separate things:
 *
 *  1. **Backstops, for every child, whatever it is.** Each child's environment gets the network
 *     guard as a `--import` preload (so any Node program, and any worker thread it starts, blocks
 *     the guarded ports), the shared violation log, and a guard-owned `curl` shim first on `PATH`
 *     (`curl-shim.ts`, so a shell client blocks them too). These are what make the default port
 *     unreachable, however the child was started: a `bash -c`, a helper script, a `VOX_PORT=`
 *     override on the command line, a pass-through `curl` stub.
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
  reportViolation,
} from "./net-guard.ts";

/** Set to "1" by a test that exercises an unset, empty or invalid `VOX_PORT` and relies on the backstops. */
export const DEFAULT_PORT_BLOCKED_ENV = "VOX_TEST_DEFAULT_PORT_BLOCKED";

const PRELOAD_URL = pathToFileURL(join(import.meta.dirname, "child-preload.ts")).href;

type Kind = "shell-client" | "node-client" | "bridge-hook" | "claude";

/** True for a word that is the `vox` command: `vox` alone or a `bin/vox` path, not any path ending in `vox`. */
function isVoxCommand(word: string, file: string): boolean {
  return word === "vox" || word.endsWith("/bin/vox") || word.endsWith(".bin/vox") || (word === file && basename(word) === "vox");
}

/** What kind of bridge client a command line is, or undefined when it is not recognised as one. */
export function classify(file: string, args: readonly string[]): { kind: Kind; script?: string } | undefined {
  // Words inside a `bash -c` script count too: `printf x | bash "$BIN" say` is a call to `vox`.
  const words = [file, ...args].flatMap((t) => [t, ...t.split(/[\s"'`|;&()]+/)]).filter((t) => t !== "");
  if (basename(file) === "claude") {
    const hooksCanFire = args.some((a) => a === "-p" || a === "--print" || a === "--plugin-dir");
    return hooksCanFire ? { kind: "claude" } : undefined;
  }
  const hook = words.find((t) => t.endsWith("bridge-hook.sh"));
  if (hook !== undefined) return { kind: "bridge-hook", script: hook };
  if (words.some((t) => t.endsWith("start-bridge.sh") || isVoxCommand(t, file))) return { kind: "shell-client" };
  if (words.some((t) => /^(cli|voice-tools)\.(js|ts)$/.test(basename(t)))) return { kind: "node-client" };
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
    const live = readFileSync(path, "utf8").split("\n").filter((line) => !line.trimStart().startsWith("#"));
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

/** Why the spawn may not run, or undefined when it is not a recognised client or has its proof. */
export function refusalFor(file: string, args: readonly string[], env: Record<string, string | undefined>): string | undefined {
  const client = classify(file, args);
  if (client === undefined) return undefined;
  const what = defaultPortMessage(`Spawning ${basename(file)} ${args.join(" ")}`.trim());
  if (client.kind === "claude") {
    return hasIsolatedClaudeConfig(env)
      ? undefined
      : `${what} It was spawned without its own CLAUDE_CONFIG_DIR, so the user's installed vox plugin could run its hooks. Give it a throwaway CLAUDE_CONFIG_DIR.`;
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

let shimDir: string | undefined;

/** The directory holding the guard's `curl` shim, created on first use. */
function curlShimDir(): string {
  shimDir ??= writeCurlShim(mkdtempSync(join(tmpdir(), "vox-guard-curl-")));
  return shimDir;
}

/** True when some `PATH` entry other than `skip` holds a `curl` for the shim to run. */
function hasRealCurl(path: string, skip: string): boolean {
  return path.split(delimiter).some((dir) => dir !== "" && dir !== skip && existsSync(join(dir, "curl")));
}

/** What every child is given on top of the environment its test chose. */
export function backstopsFor(env: Record<string, string | undefined>): Record<string, string> {
  const add: Record<string, string> = {};
  const options = env["NODE_OPTIONS"] ?? "";
  const preload = `--import ${PRELOAD_URL}`;
  add["NODE_OPTIONS"] = options.includes(PRELOAD_URL) ? options : options === "" ? preload : `${options} ${preload}`;
  const log = process.env[GUARD_LOG_ENV];
  if (log !== undefined && log !== "") add[GUARD_LOG_ENV] = log;
  const extra = process.env[EXTRA_PORTS_ENV];
  if (extra !== undefined && extra !== "") add[EXTRA_PORTS_ENV] = extra;
  const path = env["PATH"];
  const dir = curlShimDir();
  if (path !== undefined && path.split(delimiter)[0] !== dir && hasRealCurl(path, dir)) add["PATH"] = `${dir}${delimiter}${path}`;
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
function admit(file: string, args: readonly string[], env: Record<string, string | undefined>): Record<string, string> {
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

function withAdditions(options: SpawnOptionsLike | undefined, add: Record<string, string>): SpawnOptionsLike {
  return { ...options, env: { ...(options?.env ?? process.env), ...add } };
}

const INSTALLED = Symbol.for("agentvox.spawnGuard");

/** Patches every `node:child_process` entry point. Idempotent. */
export function installSpawnGuard(): void {
  const holder = cp as unknown as Record<symbol, unknown>;
  if (holder[INSTALLED] === true) return;

  // Async family (spawn, execFile, exec, fork) all start a process through ChildProcess#spawn.
  const proto = cp.ChildProcess.prototype as unknown as {
    spawn: (this: unknown, options: { file: string; args: string[]; envPairs: string[] }) => unknown;
  };
  const originalSpawn = proto.spawn;
  proto.spawn = function guardedSpawn(options) {
    const add = admit(options.file, options.args.slice(1), toRecord(options.envPairs));
    const kept = options.envPairs.filter((pair) => !Object.keys(add).some((k) => pair.startsWith(`${k}=`)));
    const pairs = Object.entries(add).map(([k, v]) => `${k}=${v}`);
    return Reflect.apply(originalSpawn, this, [{ ...options, envPairs: [...kept, ...pairs] }]);
  };

  // The sync family does not go through ChildProcess#spawn, and each calls its own internal spawnSync.
  const spawnSyncOriginal = cp.spawnSync;
  const execFileSyncOriginal = cp.execFileSync;
  const execSyncOriginal = cp.execSync;

  const split = (a?: unknown, b?: unknown): { args: string[]; options: SpawnOptionsLike | undefined } =>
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
