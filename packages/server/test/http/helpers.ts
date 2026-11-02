/**
 * Shared helpers for HTTP-level tests: start a {@link Router} on an ephemeral port and read
 * Server-Sent Event streams with `fetch`.
 */
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Router } from "../../src/http/router.js";

export interface RunningServer {
  readonly baseUrl: string;
  readonly close: () => Promise<void>;
}

/** Listens on 127.0.0.1 with an OS-assigned port. */
export async function listen(router: Router): Promise<RunningServer> {
  const server: Server = router.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${String(port)}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };
}

/** POSTs JSON and returns status plus parsed body. */
export async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: unknown }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) };
}

/** Incremental reader over an SSE response body. */
export class SseReader {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly #decoder = new TextDecoder();
  #buffer = "";

  constructor(res: Response) {
    if (!res.body) throw new Error("response has no body");
    this.#reader = res.body.getReader();
  }

  /** Reads until `predicate` accepts the accumulated text, or fails after `timeoutMs`. */
  async readUntil(predicate: (text: string) => boolean, timeoutMs = 2000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate(this.#buffer)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`timed out waiting for stream content; got: ${this.#buffer}`);
      const chunk = await Promise.race([
        this.#reader.read(),
        new Promise<null>((resolve) => setTimeout(() => {
          resolve(null);
        }, remaining)),
      ]);
      if (chunk === null) continue;
      if (chunk.done) break;
      this.#buffer += this.#decoder.decode(chunk.value, { stream: true });
    }
    return this.#buffer;
  }

  /** Parsed `data:` JSON payloads seen so far. */
  dataEvents(): unknown[] {
    return this.#buffer
      .split("\n\n")
      .filter((f) => f.startsWith("data: "))
      .map((f) => JSON.parse(f.slice("data: ".length)) as unknown);
  }

  async cancel(): Promise<void> {
    await this.#reader.cancel();
  }
}

/**
 * GETs `path` with an explicit `Host` header (or none, when `host` is null) and resolves to the
 * status and body text. Uses `node:http` because `fetch` always derives `Host` from the URL. The
 * body is read only for non-2xx responses, so a long-lived event stream is closed after its headers.
 */
export function getWithHost(
  baseUrl: string,
  path: string,
  host: string | null,
): Promise<{ status: number; body: string }> {
  const { hostname, port } = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const req = request(
      { hostname, port, path, method: "GET", setHost: false, headers: host === null ? {} : { host } },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 200 && status < 300) {
          res.destroy();
          resolve({ status, body: "" });
          return;
        }
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({ status, body: Buffer.concat(chunks).toString("utf8") });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}
