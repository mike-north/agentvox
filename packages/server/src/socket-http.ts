/**
 * Terminal callers' HTTP requests to the bridge over its private socket. The fetch-compatible
 * client carries tool and surface requests; the diagnostic probe classifies socket failures.
 *
 * Node's global `fetch` cannot address a Unix socket without an undici dispatcher, so this uses
 * `node:http` with `socketPath`. The URL host stays `127.0.0.1`, so the bridge's `Host` guard
 * treats a socket request like any other; no `Origin` is sent, since the socket refuses one.
 *
 * Every outcome is a value, never a rejection, so a caller can word each one: nothing at the
 * path, nothing listening behind it, no answer in time, or the answer itself.
 */
import { request } from "node:http";
import { homedir } from "node:os";
import { bridgeSocketPath } from "@agtvox/contracts";

export const HEALTH_PATH = "/api/health";

/** Health carries small metadata whether read for listener status or for build identity. */
const MAX_HEALTH_RESPONSE_BYTES = 64 * 1024;
const HEALTH_RESPONSE_TOO_LARGE = `Health response exceeds ${String(MAX_HEALTH_RESPONSE_BYTES)} bytes`;

/** A fetch-compatible bridge client whose only transport is the selected private socket. */
export function socketFetch(port: number, home = homedir()): typeof fetch {
  const socketPath = bridgeSocketPath(home, port);
  return (input, init) => new Promise<Response>((resolve, reject) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const headers = new Headers(init?.headers);
    headers.set("host", "127.0.0.1");
    const req = request({ socketPath, path: `${url.pathname}${url.search}`, method: init?.method ?? "GET", headers: Object.fromEntries(headers) }, (res) => {
      const chunks: Buffer[] = [];
      const limit = url.pathname === HEALTH_PATH ? MAX_HEALTH_RESPONSE_BYTES : Infinity;
      let bytes = 0;
      res.on("data", (chunk: Buffer) => {
        if (bytes > limit) return;
        bytes += chunk.length;
        if (bytes > limit) {
          reject(new Error(HEALTH_RESPONSE_TOO_LARGE));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on("error", reject);
      res.on("end", () => {
        if (bytes > limit) return;
        const status = res.statusCode ?? 500;
        const responseHeaders = new Headers();
        for (const [name, value] of Object.entries(res.headers)) {
          if (value !== undefined) responseHeaders.set(name, Array.isArray(value) ? value.join(", ") : value);
        }
        const body = status === 204 || status === 205 || status === 304 ? null : Buffer.concat(chunks);
        resolve(new Response(body, { status, headers: responseHeaders }));
      });
    });
    req.on("error", (err) => { reject(new TypeError("fetch failed", { cause: err })); });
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
  /** Something accepted the connection but did not answer within the time allowed. */
  | { readonly kind: "timeout" }
  /** Any other failure, with the system's wording. */
  | { readonly kind: "failed"; readonly message: string };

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
          settle({ kind: "failed", message: HEALTH_RESPONSE_TOO_LARGE });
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
      if (err.code === "ENOENT") settle({ kind: "absent" });
      else if (err.code === "ECONNREFUSED") settle({ kind: "refused" });
      else if (err.code === "EACCES" || err.code === "EPERM") settle({ kind: "denied" });
      else settle({ kind: "failed", message: err.message });
    });
    req.end();
  });
}
