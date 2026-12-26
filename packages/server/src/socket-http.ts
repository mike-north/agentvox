/**
 * Terminal callers' HTTP requests to the bridge over its private socket. The fetch-compatible
 * client carries tool and surface requests; the diagnostic probe classifies socket failures.
 *
 * Node's global `fetch` cannot address a Unix socket without an undici dispatcher, so this uses
 * `node:http` with `socketPath`. The URL host stays `127.0.0.1`, so the bridge's `Host` guard
 * treats a socket request like any other; no `Origin` is sent, since the socket refuses one.
 *
 * Every diagnostic outcome is a value, never a rejection, so a caller can word each one: nothing at the
 * path, nothing listening behind it, no answer in time, or the answer itself.
 *
 * Invariant: {@link socketFetch} and {@link probeBridgeSocket}, which address a bridge by its place
 * in the user's home, connect only once `checkSocketForClient` accepts that place. A socket that
 * fails the check is sent nothing. {@link getOverSocket} takes any path and checks nothing.
 */
import { request } from "node:http";
import { homedir } from "node:os";
import { bridgeSocketPath } from "@agtvox/contracts";
import { checkSocketForClient, UntrustedSocketError } from "./private-socket.js";

/**
 * A fetch-compatible bridge client whose only transport is the selected private socket. A socket
 * that is not provably the user's own rejects as an unreachable bridge does, with the reason as
 * the error's `cause`.
 */
export function socketFetch(port: number, home = homedir()): typeof fetch {
  const socketPath = bridgeSocketPath(home, port);
  return (input, init) => new Promise<Response>((resolve, reject) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const headers = new Headers(init?.headers);
    headers.set("host", "127.0.0.1");
    const fail = (error: Error): void => { reject(new TypeError("fetch failed", { cause: error })); };
    try {
      checkSocketForClient(socketPath);
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    let connected = false;
    const lost = (error: Error): void => { reject(new TypeError("bridge response lost", { cause: error })); };
    const req = request({ socketPath, path: `${url.pathname}${url.search}`, method: init?.method ?? "GET", headers: Object.fromEntries(headers) }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => { chunks.push(chunk); });
      res.on("error", lost);
      res.on("end", () => {
        const status = res.statusCode ?? 500;
        const responseHeaders = new Headers();
        for (const [name, value] of Object.entries(res.headers)) {
          if (value !== undefined) responseHeaders.set(name, Array.isArray(value) ? value.join(", ") : value);
        }
        const body = status === 204 || status === 205 || status === 304 ? null : Buffer.concat(chunks);
        resolve(new Response(body, { status, headers: responseHeaders }));
      });
    });
    req.on("socket", (socket) => {
      if (!socket.connecting) connected = true;
      else socket.once("connect", () => { connected = true; });
    });
    req.on("error", (error) => { if (connected) lost(error); else fail(error); });
    const signal = init?.signal;
    if (signal !== undefined && signal !== null) {
      const abort = (): void => { req.destroy(); reject(signal.reason instanceof Error ? signal.reason : new Error("request aborted")); };
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
      req.once("close", () => { signal.removeEventListener("abort", abort); });
    }
    if (typeof init?.body === "string") req.end(init.body);
    else if (init?.body === undefined || init.body === null) req.end();
    else { req.destroy(); reject(new TypeError("unsupported socket request body")); }
  });
}

/** What became of one request over the socket. */
export type SocketAnswer =
  /** The bridge answered; `body` is the parsed JSON, or null when the body was not JSON. */
  | { readonly kind: "answered"; readonly status: number; readonly body: unknown }
  /** No file at the path: no bridge has bound it. */
  | { readonly kind: "absent" }
  /** A file is there but nothing accepts connections on it: a stale socket. */
  | { readonly kind: "refused" }
  /** The path exists but this process may not reach it (another account's directory, a sandbox). */
  | { readonly kind: "denied" }
  /** The socket or a directory it rests on is not the user's alone, so nothing was sent; `message` says what to fix. */
  | { readonly kind: "untrusted"; readonly message: string }
  /** Something accepted the connection but did not answer within the time allowed. */
  | { readonly kind: "timeout" }
  /** Any other failure, with the system's wording. */
  | { readonly kind: "failed"; readonly message: string };

/** The health payload is small metadata. Bound buffering even when the local peer is faulty. */
const MAX_HEALTH_RESPONSE_BYTES = 64 * 1024;

/** What a failure to inspect or connect to the socket says about it. */
function unreachable(err: NodeJS.ErrnoException): SocketAnswer {
  if (err.code === "ENOENT") return { kind: "absent" };
  if (err.code === "ECONNREFUSED") return { kind: "refused" };
  if (err.code === "EACCES" || err.code === "EPERM") return { kind: "denied" };
  return { kind: "failed", message: err.message };
}

/** {@link getOverSocket} for the bridge's socket at `socketPath`, sent only if the user alone could have put it there. */
export function probeBridgeSocket(socketPath: string, path: string, timeoutMs: number): Promise<SocketAnswer> {
  try {
    checkSocketForClient(socketPath);
  } catch (err) {
    return Promise.resolve(
      err instanceof UntrustedSocketError ? { kind: "untrusted", message: err.message } : unreachable(err as NodeJS.ErrnoException),
    );
  }
  return getOverSocket(socketPath, path, timeoutMs);
}

/** GETs a diagnostic response within `timeoutMs`, buffering at most 64 KiB of body data. */
export function getOverSocket(socketPath: string, path: string, timeoutMs: number): Promise<SocketAnswer> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (answer: SocketAnswer): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(answer);
    };

    const req = request({ socketPath, path, method: "GET", headers: { host: "127.0.0.1" } }, (res) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      res.on("data", (chunk: Buffer) => {
        if (settled) return;
        bytes += chunk.length;
        if (bytes > MAX_HEALTH_RESPONSE_BYTES) {
          settle({ kind: "failed", message: `Health response exceeds ${String(MAX_HEALTH_RESPONSE_BYTES)} bytes` });
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        if (settled) return;
        let body: unknown = null;
        try {
          body = JSON.parse(Buffer.concat(chunks, bytes).toString("utf8")) as unknown;
        } catch {
          body = null;
        }
        settle({ kind: "answered", status: res.statusCode ?? 0, body });
      });
      res.on("error", (err) => {
        settle({ kind: "failed", message: err.message });
      });
    });
    const deadline = setTimeout(() => {
      settle({ kind: "timeout" });
      req.destroy();
    }, timeoutMs);
    req.on("error", (err: NodeJS.ErrnoException) => {
      settle(unreachable(err));
    });
    req.end();
  });
}
