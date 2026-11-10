/**
 * Keeps tests from spawning a bridge client that could reach the default port.
 *
 * The network guard (`net-guard.ts`) only sees sockets opened inside its own process. A test that
 * spawns `bin/vox`, `bridge-hook.sh`, `start-bridge.sh`, a Node entry point (`cli.js`, `cli.ts`) or
 * the real `claude` CLI against the plugin starts a program that picks its own port from its own
 * environment; when `VOX_PORT` is unset, empty or malformed that port is 7331. This module patches
 * every way `node:child_process` starts a process and, for a bridge client, requires the test to
 * have made reaching 7331 impossible by one of:
 *
 *  - an explicit test port: `VOX_PORT`, or `--port` on the command line, is a valid port other than 7331;
 *  - a stub: a `curl` is first on `PATH`, so a shell client's request goes to a script that only
 *    records the URL (not enough for a Node client, which does not use curl);
 *  - the declaration `VOX_TEST_DEFAULT_PORT_BLOCKED=1`: the test asserts what the client does with
 *    an unset or invalid port and relies on the in-child network block (below) for safety;
 *  - for `bridge-hook.sh` and a `claude --plugin-dir` run, a script copy whose origin is not 7331.
 *
 * Without one of these the spawn throws and is recorded as a violation. Every admitted client is
 * also given the network guard as a `--import` preload and the shared violation log, so a
 * connection to 7331 from inside it fails the spawning test too.
 *
 * Owns spawn classification and admission. Never edits product code or a test's own arguments.
 */
import cp from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULT_BRIDGE_PORT, GUARD_LOG_ENV, BridgeGuardViolation, defaultPortMessage, reportViolation } from "./net-guard.ts";

/** Set to "1" by a test that exercises an unset, empty or invalid `VOX_PORT` and relies on the in-child block. */
export const DEFAULT_PORT_BLOCKED_ENV = "VOX_TEST_DEFAULT_PORT_BLOCKED";

const PRELOAD_URL = pathToFileURL(join(import.meta.dirname, "child-preload.ts")).href;

type Kind = "shell-client" | "node-client" | "bridge-hook" | "plugin-host";

/** What kind of bridge client a command line is, or undefined when it is not one. */
export function classify(file: string, args: readonly string[]): { kind: Kind; script?: string } | undefined {
  // Words inside a `bash -c` script count too: `printf x | bash "$BIN" say` is a call to `vox`.
  const tokens = [file, ...args].flatMap((t) => [t, ...t.split(/[\s"'`|;&()]+/)]).filter((t) => t !== "");
  // Checked first: the plugin directory is itself named `vox`, which must not read as the `vox` command.
  if (basename(file) === "claude") {
    const at = args.indexOf("--plugin-dir");
    const dir = at >= 0 ? args[at + 1] : undefined;
    if (dir !== undefined) return { kind: "plugin-host", script: join(dir, "scripts", "bridge-hook.sh") };
  }
  const hook = tokens.find((t) => t.endsWith("bridge-hook.sh"));
  if (hook !== undefined) return { kind: "bridge-hook", script: hook };
  if (tokens.some((t) => t.endsWith("start-bridge.sh") || basename(t) === "vox")) return { kind: "shell-client" };
  if (tokens.some((t) => /^(cli|voice-tools)\.(js|ts)$/.test(basename(t)))) return { kind: "node-client" };
  return undefined;
}

/** True when `VOX_PORT` is a valid port that is not the default one. */
function hasExplicitTestPort(env: Record<string, string | undefined>): boolean {
  const value = env["VOX_PORT"];
  if (value === undefined || !/^\d+$/.test(value)) return false;
  const port = Number.parseInt(value, 10);
  return port >= 1 && port <= 65535 && port !== DEFAULT_BRIDGE_PORT;
}

/** True when the command line itself names a valid, non-default port: `vox start --port 47999`. */
function hasExplicitPortArgument(args: readonly string[]): boolean {
  const at = args.indexOf("--port");
  const value = at >= 0 ? args[at + 1] : undefined;
  return value !== undefined && hasExplicitTestPort({ VOX_PORT: value });
}

/** True when the first `PATH` entry holds a `curl`, i.e. the test put a stub in front of the real one. */
function hasCurlStub(env: Record<string, string | undefined>): boolean {
  const first = (env["PATH"] ?? "").split(delimiter)[0];
  return first !== undefined && first !== "" && existsSync(join(first, "curl"));
}

/** True when the hook script at `path` was rewritten to address a bridge other than 7331. */
function scriptAvoidsDefaultOrigin(path: string | undefined): boolean {
  if (path === undefined) return false;
  try {
    return !readFileSync(path, "utf8").includes(`127.0.0.1:${String(DEFAULT_BRIDGE_PORT)}`);
  } catch {
    return false;
  }
}

/** Why the spawn may not run, or undefined when the test has made the default port unreachable. */
export function refusalFor(file: string, args: readonly string[], env: Record<string, string | undefined>): string | undefined {
  const client = classify(file, args);
  if (client === undefined) return undefined;
  const declared = env[DEFAULT_PORT_BLOCKED_ENV] === "1";
  const ok =
    client.kind === "bridge-hook" || client.kind === "plugin-host"
      ? scriptAvoidsDefaultOrigin(client.script) || (client.kind === "bridge-hook" && hasCurlStub(env))
       : hasExplicitTestPort(env) || hasExplicitPortArgument(args) || declared || (client.kind === "shell-client" && hasCurlStub(env));
  if (ok) return undefined;
  return defaultPortMessage(`Spawning ${basename(file)} ${args.join(" ")}`.trim()) +
    ` It was spawned with ${client.kind === "bridge-hook" || client.kind === "plugin-host" ? "a hook script that still addresses 7331" : `VOX_PORT=${JSON.stringify(env["VOX_PORT"] ?? null)} and no curl stub`}. ` +
    `Set VOX_PORT to a test port, put a curl stub first on PATH (shell clients), or set ${DEFAULT_PORT_BLOCKED_ENV}=1 to assert the default-port behaviour under the in-child block.`;
}

/** What an admitted bridge client is given on top of its environment. */
function additionsFor(env: Record<string, string | undefined>): Record<string, string> {
  const log = process.env[GUARD_LOG_ENV];
  const existing = env["NODE_OPTIONS"];
  const preload = `--import ${PRELOAD_URL}`;
  return {
    NODE_OPTIONS: existing === undefined || existing === "" ? preload : `${existing} ${preload}`,
    ...(log === undefined ? {} : { [GUARD_LOG_ENV]: log }),
  };
}

function toRecord(pairs: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of pairs) {
    const at = pair.indexOf("=");
    if (at > 0) out[pair.slice(0, at)] = pair.slice(at + 1);
  }
  return out;
}

/** Throws a recorded violation when the spawn is a bridge client with no proof, else returns the additions. */
function admit(file: string, args: readonly string[], env: Record<string, string | undefined>): Record<string, string> {
  const refusal = refusalFor(file, args, env);
  if (refusal !== undefined) {
    reportViolation(refusal);
    throw new BridgeGuardViolation(refusal);
  }
  return classify(file, args) === undefined ? {} : additionsFor(env);
}

interface SpawnOptionsLike {
  env?: NodeJS.ProcessEnv | undefined;
  [key: string]: unknown;
}

function withAdditions(options: SpawnOptionsLike | undefined, add: Record<string, string>): SpawnOptionsLike {
  const base = options?.env ?? process.env;
  return { ...options, env: Object.keys(add).length === 0 ? base : { ...base, ...add } };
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
    const env = toRecord(options.envPairs);
    const add = admit(options.file, options.args.slice(1), env);
    const pairs = Object.entries(add).map(([k, v]) => `${k}=${v}`);
    const kept = options.envPairs.filter((pair) => !Object.keys(add).some((k) => pair.startsWith(`${k}=`)));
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
    const add = admit(file, args, (options?.env ?? process.env));
    return spawnSyncOriginal(file, args, withAdditions(options, add) as cp.SpawnSyncOptions);
  };
  (cp as { execFileSync: unknown }).execFileSync = (file: string, a?: unknown, b?: unknown) => {
    const { args, options } = split(a, b);
    const add = admit(file, args, (options?.env ?? process.env));
    return execFileSyncOriginal(file, args, withAdditions(options, add) as cp.ExecFileSyncOptions);
  };
  (cp as { execSync: unknown }).execSync = (command: string, options?: SpawnOptionsLike) => {
    const add = admit("sh", ["-c", command], (options?.env ?? process.env));
    return execSyncOriginal(command, withAdditions(options, add) as cp.ExecSyncOptions);
  };

  holder[INSTALLED] = true;
  syncBuiltinESMExports();
}
