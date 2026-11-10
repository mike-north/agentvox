/**
 * Keeps tests off the Agent Vox bridge's default port.
 *
 * A bridge on port 7331 may be carrying someone's live call. A test that reaches it (a `vox`
 * client whose `VOX_PORT` is unset, empty or malformed and so falls back to 7331, or a stray
 * `fetch` to the default URL) speaks into that call or mints a phone link on it. This module is the
 * network half of the guard: it makes a connection to the default port from any loopback name fail
 * and records the attempt, so the test fails even when the code under test swallows the error as
 * "bridge not running".
 *
 * It owns the connection check and the violation record. It does not decide which spawned
 * programs may run (that is `spawn-guard.ts`) and it never changes product behaviour: nothing here
 * is imported by shipped code. Self-contained and erasable TypeScript, so Node can load it as a
 * `--import` preload in a spawned child as well as inside the vitest worker.
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";

/** The port a real bridge listens on by default, the one no test may reach. */
export const DEFAULT_BRIDGE_PORT = 7331;

/**
 * Environment variable naming the file violations are appended to, one JSON string per line. The
 * vitest worker sets it and the spawn guard hands it to every bridge client it admits, so a
 * violation in a child process surfaces in the test that spawned it.
 */
export const GUARD_LOG_ENV = "VOX_TEST_GUARD_LOG";

/** What a blocked connection fails with; the `code` lets a test tell the guard from a real refusal. */
export class BridgeGuardViolation extends Error {
  readonly code = "EBRIDGEGUARD";
  constructor(message: string) {
    super(message);
    this.name = "BridgeGuardViolation";
  }
}

/** The explanation every violation carries: what was blocked and the two ways to fix the test. */
export function defaultPortMessage(what: string): string {
  return (
    `${what} would reach the Agent Vox bridge's default port ${String(DEFAULT_BRIDGE_PORT)}, where a live call ` +
    `may be running. Give the test its own port (a listener on port 0 and VOX_PORT set to it) or stub the ` +
    `client so nothing goes out.`
  );
}

const memory: string[] = [];

/** Records a violation in memory and, when a log file is configured, in that file. */
export function reportViolation(message: string): void {
  memory.push(message);
  const log = process.env[GUARD_LOG_ENV];
  if (log === undefined || log === "") return;
  try {
    appendFileSync(log, `${JSON.stringify(message)}\n`);
  } catch {
    // The in-memory record still stands; a log that cannot be written must not hide the violation.
  }
}

/**
 * Returns and clears every violation recorded since the last call, from this process and from any
 * child that shares the log file. A guard's own tests call it to consume the violations they
 * provoked on purpose.
 */
export function drainViolations(): string[] {
  const log = process.env[GUARD_LOG_ENV];
  const own = memory.splice(0);
  if (log === undefined || log === "") return own;
  let text = "";
  try {
    text = readFileSync(log, "utf8");
    writeFileSync(log, "");
  } catch {
    return own;
  }
  const fromFile = text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as string);
  // In-process violations are in both places; the file also holds the children's.
  return fromFile.length >= own.length ? fromFile : own;
}

/** True when `host` names this machine: a loopback address, `localhost`, or the unspecified address. */
function isLoopbackName(host: string | undefined | null): boolean {
  if (host === undefined || host === null || host === "") return true;
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h === "::1" ||
    h === "::" ||
    h === "0.0.0.0" ||
    h.startsWith("127.") ||
    /^::ffff:(127\.|0\.0\.0\.0)/.test(h)
  );
}

/** True for a loopback host and the default bridge port, however either is spelled. */
export function isDefaultBridgeTarget(host: string | undefined | null, port: unknown): boolean {
  const n = typeof port === "string" && /^\d+$/.test(port) ? Number.parseInt(port, 10) : port;
  return n === DEFAULT_BRIDGE_PORT && isLoopbackName(host);
}

/** The host and port a `Socket.prototype.connect` call is aimed at; undefined for a unix socket. */
function connectTarget(args: unknown[]): { host: string | undefined; port: unknown } | undefined {
  // `net.connect` hands the socket an array: [options, callback] tagged with a symbol.
  const first: unknown = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0];
  if (typeof first === "object" && first !== null) {
    const o = first as { host?: unknown; port?: unknown; path?: unknown };
    if (o.port === undefined) return undefined;
    return { host: typeof o.host === "string" ? o.host : undefined, port: o.port };
  }
  if (typeof first === "number" || (typeof first === "string" && /^\d+$/.test(first))) {
    return { host: typeof args[1] === "string" ? args[1] : undefined, port: first };
  }
  return undefined;
}

type Connect = (this: net.Socket, ...args: unknown[]) => net.Socket;
const INSTALLED = Symbol.for("agentvox.netGuard");

/**
 * Makes every TCP connection to the default port on a loopback name fail with a
 * `BridgeGuardViolation` and records it. `Socket.prototype.connect` is the single entry for
 * `net.connect`, `http.request`, `tls.connect`, undici (`fetch`) and `ws`. Idempotent.
 */
export function installNetGuard(): void {
  const proto = net.Socket.prototype as unknown as Record<symbol, unknown> & { connect: Connect };
  if (proto[INSTALLED] === true) return;
  const original = proto.connect;
  proto.connect = function guardedConnect(this: net.Socket, ...args: unknown[]): net.Socket {
    const target = connectTarget(args);
    if (target !== undefined && isDefaultBridgeTarget(target.host, target.port)) {
      const message = defaultPortMessage("A network connection");
      reportViolation(message);
      process.nextTick(() => {
        this.destroy(new BridgeGuardViolation(message));
      });
      return this;
    }
    return original.apply(this, args);
  };
  proto[INSTALLED] = true;
}

/** The URL a `fetch` input names, or undefined when it is not parseable. */
function fetchUrl(input: unknown): URL | undefined {
  try {
    if (input instanceof URL) return input;
    if (typeof input === "string") return new URL(input);
    if (typeof input === "object" && input !== null && "url" in input) return new URL(String((input).url));
  } catch {
    return undefined;
  }
  return undefined;
}

const FETCH_INSTALLED = Symbol.for("agentvox.fetchGuard");

/**
 * Makes `fetch` to the default port reject up front with the guard's message. Without this the
 * connection-level block would surface as the generic `TypeError: fetch failed`, which the
 * product code reads as "bridge not running". Idempotent.
 */
export function installFetchGuard(): void {
  const holder = globalThis as unknown as Record<symbol, unknown>;
  if (holder[FETCH_INSTALLED] === true) return;
  const original = globalThis.fetch;
  globalThis.fetch = function guardedFetch(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) {
    const url = fetchUrl(input);
    if (url !== undefined && isDefaultBridgeTarget(url.hostname, url.port === "" ? undefined : url.port)) {
      const message = defaultPortMessage(`fetch(${url.origin})`);
      reportViolation(message);
      return Promise.reject(new BridgeGuardViolation(message));
    }
    return original(input, init);
  };
  holder[FETCH_INSTALLED] = true;
}
