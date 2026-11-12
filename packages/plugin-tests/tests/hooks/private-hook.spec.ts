/**
 * A hook accepts decisions only from the private bridge socket, even when another process owns
 * the corresponding TCP port. A missing socket leaves the hook silent.
 * @see ../../../../docs/superpowers/specs/2026-11-09-local-trust.md
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { pluginCopyFor } from "./testing/hook-harness";

it("ignores TCP and takes the hook answer only from the socket", async () => {
  let tcpHits = 0;
  const tcp = createServer((_req, res) => { tcpHits += 1; res.end('{"source":"tcp"}'); });
  await new Promise<void>((resolve) => tcp.listen(0, "127.0.0.1", resolve));
  const port = (tcp.address() as AddressInfo).port;
  const copy = pluginCopyFor(port);
  const home = mkdtempSync(join(tmpdir(), "vox-hook-home-"));
  const runDir = join(home, ".agentvox", "run");
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const socketPath = join(runDir, `${String(port)}.sock`);
  const runHook = (): Promise<{ stdout: string; code: number | null }> => new Promise((resolve, reject) => {
    const child = spawn("/bin/bash", [copy.script, "permission-request", "2"], {
      env: { ...process.env, HOME: home, VOX_PORT: String(port) }, stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.on("error", reject);
    child.on("close", (code) => { resolve({ stdout, code }); });
    child.stdin.end("{}");
  });
  const socket = createServer((_req, res) => { res.end('{"source":"socket"}'); });
  try {
    expect(await runHook()).toEqual({ stdout: "", code: 0 });
    await new Promise<void>((resolve) => socket.listen(socketPath, resolve));
    expect(await runHook()).toEqual({ stdout: '{"source":"socket"}', code: 0 });
    expect(tcpHits).toBe(0);
  } finally {
    if (socket.listening) await new Promise<void>((resolve) => socket.close(() => { resolve(); }));
    await new Promise<void>((resolve) => tcp.close(() => { resolve(); }));
  }
});
