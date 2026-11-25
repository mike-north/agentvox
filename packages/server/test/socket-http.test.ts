/**
 * The private-socket health probe must finish within its total time and body-size budgets, even
 * when a peer keeps the connection active or sends a response without a declared length.
 *
 * @see ../../../docs/superpowers/specs/2026-11-02-observability-design.md (section 3.7)
 */
import { mkdtempSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it, onTestFinished, vi } from "vitest";

import { getOverSocket } from "../src/socket-http.js";

/** Owns a test peer on a scratch Unix socket, including any connections left open by a probe. */
async function listenOnScratchSocket(listener: RequestListener): Promise<string> {
  const path = join(mkdtempSync(join(tmpdir(), "sh-")), "health.sock");
  const server = createServer(listener);
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(path, resolve));
  onTestFinished(() => {
    return new Promise<void>((resolve) => {
      server.close(() => { resolve(); });
      server.closeAllConnections();
    });
  });
  return path;
}

it("times out even when health response chunks keep the socket active past the total deadline", async () => {
  const path = await listenOnScratchSocket((_req, res) => {
    res.write(" ");
    let remaining = 50;
    const drip = setInterval(() => {
      if (--remaining === 0) {
        res.end("{}");
      } else {
        res.write(" ");
      }
    }, 10);
    res.once("close", () => { clearInterval(drip); });
  });

  expect(await getOverSocket(path, "/api/health", 250)).toEqual({ kind: "timeout" });
});

it("disconnects before an oversized chunked health response finishes", async () => {
  let disconnectedBeforeEnd = false;
  const path = await listenOnScratchSocket((_req, res) => {
    // Each write fits the 16 KiB budget, but their combined byte count exceeds it.
    const chunk = Buffer.alloc(10 * 1024, " ");
    res.write(chunk);
    res.write(chunk);
    const finish = setTimeout(() => { res.end("{}"); }, 500);
    res.once("close", () => {
      clearTimeout(finish);
      disconnectedBeforeEnd = !res.writableEnded;
    });
  });

  expect(await getOverSocket(path, "/api/health", 2_000)).toEqual({
    kind: "failed",
    message: "Response exceeds the diagnostic size limit of 16384 bytes",
  });
  await vi.waitFor(() => { expect(disconnectedBeforeEnd).toBe(true); });
});
