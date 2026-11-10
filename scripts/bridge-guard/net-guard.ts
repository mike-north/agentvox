/**
 * Keeps tests off the Agent Vox bridge's default port.
 *
 * A bridge on port 7331 may be carrying someone's live call. A test that reaches it (a `vox`
 * client whose `VOX_PORT` is unset, empty or malformed and so falls back to 7331, or a stray
 * `fetch` to the default URL) speaks into that call or mints a phone link on it. This module is the
 * network half of the guard: it makes a connection to a guarded port on this machine fail and
 * records the attempt, so the test fails even when the code under test swallows the error as
 * "bridge not running".
 *
 * A connection is judged by where it goes, not by how it is spelled: the port is coerced the way
 * Node coerces it, and a host that is not an IP literal is judged by the address it resolves to.
 * The guarded ports are always 7331, plus any listed in `VOX_TEST_GUARD_EXTRA_PORTS`; the guard's
 * own tests list a scratch port there so that the real bridge is never probed. The extra list only
 * adds ports, so it cannot weaken the guard.
 *
 * It owns the connection check and the violation record. It does not decide which spawned
 * programs may run (`spawn-guard.ts`) and never changes product behaviour: nothing here is
 * imported by shipped code. Self-contained and erasable TypeScript, so Node can load it as a
 * `--import` preload in a spawned child as well as inside the vitest worker.
 *
 * Out of scope: a `worker_threads` Worker has its own `net` and `fetch`, and Node does not run an
 * `--import` preload inside one, so a worker thread's connections are not seen. No code in the
 * workspace starts one. A bridge client that is not Node, `curl` or reached through them (a
 * program calling `curl` by absolute path, `wget`, Python) is out of scope too.
 */
import dns from "node:dns";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";

/** The port a real bridge listens on by default, the one no test may reach. */
export const DEFAULT_BRIDGE_PORT = 7331;

/**
 * Environment variable naming the file violations are appended to, one JSON string per line. The
 * vitest worker sets it and the spawn guard hands it to every child, so a violation in a child
 * process (or in the `curl` shim) surfaces in the test that spawned it.
 */
export const GUARD_LOG_ENV = "VOX_TEST_GUARD_LOG";

/** Environment variable listing extra guarded ports, comma separated; only adds to 7331. */
export const EXTRA_PORTS_ENV = "VOX_TEST_GUARD_EXTRA_PORTS";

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

/** The ports no test may reach: 7331 and any `VOX_TEST_GUARD_EXTRA_PORTS`. */
export function guardedPorts(): ReadonlySet<number> {
  const ports = new Set<number>([DEFAULT_BRIDGE_PORT]);
  for (const item of (process.env[EXTRA_PORTS_ENV] ?? "").split(",")) {
    const n = Number(item.trim());
    if (item.trim() !== "" && Number.isInteger(n)) ports.add(n);
  }
  return ports;
}

/** True when `port`, coerced as Node coerces a socket port, is guarded (`" 7331"`, `"0x1CA3"` and `"7331.0"` all are). */
export function isGuardedPort(port: unknown): boolean {
  if (typeof port !== "number" && typeof port !== "string") return false;
  if (typeof port === "string" && port.trim() === "") return false;
  const n = Number(port);
  return Number.isInteger(n) && guardedPorts().has(n);
}

const LOOPBACK = new net.BlockList();
LOOPBACK.addSubnet("127.0.0.0", 8, "ipv4");
LOOPBACK.addAddress("0.0.0.0", "ipv4");
LOOPBACK.addAddress("::1", "ipv6");
LOOPBACK.addAddress("::", "ipv6");

/** True for an IP literal that reaches this machine: 127/8, `::1`, the unspecified addresses, and their IPv4-mapped forms. */
export function isLoopbackAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 0) return false;
  if (family === 4) return LOOPBACK.check(address, "ipv4");
  if (LOOPBACK.check(address, "ipv6")) return true;
  // `::ffff:7f00:1` and `::ffff:127.0.0.1` are the same IPv4 address in an IPv6 socket.
  const mapped = /^::ffff:(?:([0-9a-f]{1,4}):([0-9a-f]{1,4})|(\d+\.\d+\.\d+\.\d+))$/i.exec(address);
  if (mapped === null) return false;
  if (mapped[3] !== undefined) return LOOPBACK.check(mapped[3], "ipv4");
  const high = Number.parseInt(mapped[1] ?? "0", 16);
  const low = Number.parseInt(mapped[2] ?? "0", 16);
  return LOOPBACK.check(`${String(high >> 8)}.${String(high & 255)}.${String(low >> 8)}.${String(low & 255)}`, "ipv4");
}

/**
 * True when `host` can be judged as this machine without resolving it: a missing host (Node
 * connects to `localhost`), `localhost`, or a loopback IP literal. Other names are judged by the
 * address they resolve to.
 */
function isLoopbackName(host: string | undefined | null): boolean {
  if (host === undefined || host === null || host === "") return true;
  const h = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return h === "localhost" || h.endsWith(".localhost") || isLoopbackAddress(h);
}

/** True for a guarded port on a host that is statically this machine. */
export function isDefaultBridgeTarget(host: string | undefined | null, port: unknown): boolean {
  return isGuardedPort(port) && isLoopbackName(host);
}

type Options = Record<string, unknown>;

/** The host and port a `Socket.prototype.connect` call is aimed at; undefined for a unix socket. */
function connectTarget(args: unknown[]): { host: string | undefined; port: unknown } | undefined {
  // `net.connect` hands the socket an array: [options, callback] tagged with a symbol.
  const first: unknown = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0];
  if (typeof first === "object" && first !== null) {
    const o = first as Options;
    if (o["port"] === undefined) return undefined;
    return { host: typeof o["host"] === "string" ? o["host"] : undefined, port: o["port"] };
  }
  if (typeof first === "number" || (typeof first === "string" && first.trim() !== "" && Number.isInteger(Number(first)))) {
    return { host: typeof args[1] === "string" ? args[1] : undefined, port: first };
  }
  return undefined;
}

type LookupCallback = (err: Error | null, address?: unknown, family?: number) => void;
type Lookup = (hostname: string, options: unknown, callback: LookupCallback) => void;

/** Wraps a `lookup` so that a name resolving to this machine on a guarded port fails the connection and is recorded. */
function guardedLookup(user: unknown): Lookup {
  const base = (typeof user === "function" ? user : dns.lookup) as Lookup;
  return (hostname, options, callback) => {
    base(hostname, options, (err, address, family) => {
      if (err === null) {
        const list = Array.isArray(address) ? address.map((a: { address: string }) => a.address) : [String(address)];
        if (list.some(isLoopbackAddress)) {
          const message = defaultPortMessage(`A connection to ${hostname}`);
          reportViolation(message);
          callback(new BridgeGuardViolation(message));
          return;
        }
      }
      callback(err, address, family);
    });
  };
}

/** The same connect arguments with a guarded `lookup`; the connection's other options are untouched. */
function withGuardedLookup(args: unknown[]): unknown[] {
  const first = args[0];
  if (Array.isArray(first)) {
    const options = (first as unknown[])[0] as Options;
    options["lookup"] = guardedLookup(options["lookup"]);
    return args;
  }
  if (typeof first === "object" && first !== null) {
    const options = first as Options;
    return [{ ...options, lookup: guardedLookup(options["lookup"]) }, ...args.slice(1)];
  }
  const callback = args.find((a) => typeof a === "function");
  return [
    { port: first, host: typeof args[1] === "string" ? args[1] : undefined, lookup: guardedLookup(undefined) },
    ...(callback === undefined ? [] : [callback]),
  ];
}

type Connect = (this: net.Socket, ...args: unknown[]) => net.Socket;
const INSTALLED = Symbol.for("agentvox.netGuard");

/**
 * Makes every TCP connection to a guarded port on this machine fail with a `BridgeGuardViolation`
 * and records it. `Socket.prototype.connect` is the single entry for `net.connect`, `http.request`,
 * `tls.connect`, undici (`fetch`) and `ws`. Idempotent.
 */
export function installNetGuard(): void {
  const proto = net.Socket.prototype as unknown as Record<symbol, unknown> & { connect: Connect };
  if (proto[INSTALLED] === true) return;
  const original = proto.connect;
  proto.connect = function guardedConnect(this: net.Socket, ...args: unknown[]): net.Socket {
    const target = connectTarget(args);
    if (target === undefined || !isGuardedPort(target.port)) return original.apply(this, args);
    if (isLoopbackName(target.host)) {
      const message = defaultPortMessage("A network connection");
      reportViolation(message);
      process.nextTick(() => {
        this.destroy(new BridgeGuardViolation(message));
      });
      return this;
    }
    if (net.isIP(target.host ?? "") !== 0) return original.apply(this, args);
    return original.apply(this, withGuardedLookup(args));
  };
  proto[INSTALLED] = true;
}

/** The URL a `fetch` input names, or undefined when it is not parseable. */
function fetchUrl(input: unknown): URL | undefined {
  try {
    if (input instanceof URL) return input;
    if (typeof input === "string") return new URL(input);
    if (typeof input === "object" && input !== null && "url" in input) return new URL(String(input.url));
  } catch {
    return undefined;
  }
  return undefined;
}

const FETCH_INSTALLED = Symbol.for("agentvox.fetchGuard");

/**
 * Makes `fetch` to a guarded port reject up front with the guard's message. Without this the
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
