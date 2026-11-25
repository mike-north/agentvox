/**
 * Terminal callers' HTTP requests to the bridge over its private socket. The fetch-compatible
 * client carries tool and surface requests. The diagnostic probe classifies socket failures and
 * bounds each health check by its total time and response-body size.
 *
 * Node's global `fetch` cannot address a Unix socket without an undici dispatcher, so this uses
 * `node:http` with `socketPath`. The URL host stays `127.0.0.1`, so the bridge's `Host` guard
 * treats a socket request like any other; no `Origin` is sent, since the socket refuses one.
 *
 * The diagnostic returns a classified outcome so callers can explain why a health check failed.
 */
import { request } from "node:http";
import { homedir } from "node:os";
import { bridgeSocketPath } from "@agtvox/contracts";

/** Gives the small health payload room to grow while bounding diagnostic response buffering. */
const MAX_HEALTH_RESPONSE_BYTES = 16 * 1024;

/** A fetch-compatible bridge client whose only transport is the selected private socket. */
export function socketFetch(port: number, home = homedir()): typeof fetch {
  const socketPath = bridgeSocketPath(home, port);
  return (input, init) => new Promise<Response>((resolve, reject) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const headers = new Headers(init?.headers);
    headers.set("host", "127.0.0.1");
    const req = request({ socketPath, path: `${url.pathname}${url.search}`, method: init?.method ?? "GET", headers: Object.fromEntries(headers) }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => { chunks.push(chunk); });
      res.on("error", reject);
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
  /** The diagnostic deadline expired before a complete answer arrived. */
  | { readonly kind: "timeout" }
  /** Any other failure, with its diagnostic message. */
  | { readonly kind: "failed"; readonly message: string };

/**
 * Reads health over the private socket. The deadline covers connection and the complete body.
 * A body exceeding {@link MAX_HEALTH_RESPONSE_BYTES} is a failed probe.
 * @internal
 */
export function getOverSocket(socketPath: string, path: string, timeoutMs: number): Promise<SocketAnswer> {
  return new Promise((resolve) => {
    /** A completed probe has no remaining time budget to enforce. */
    function settle(answer: SocketAnswer): void {
      clearTimeout(deadline);
      resolve(answer);
    }

    const req = request({ socketPath, path, method: "GET", headers: { host: "127.0.0.1" } }, (res) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      res.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_HEALTH_RESPONSE_BYTES) {
          settle({ kind: "failed", message: `Response exceeds the diagnostic size limit of ${String(MAX_HEALTH_RESPONSE_BYTES)} bytes` });
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        let body: unknown = null;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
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
