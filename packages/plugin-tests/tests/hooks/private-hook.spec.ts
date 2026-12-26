/**
 * A hook accepts decisions only from the private bridge socket, even when another process owns
 * the corresponding TCP port. A missing socket leaves the hook silent, and so does one in
 * directories another account could have changed: the payload is not sent there.
 * @see ../../../../docs/superpowers/specs/2026-11-09-local-trust.md
 */
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, renameSync, symlinkSync } from "node:fs";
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

it.each<[string, (dirs: { state: string; run: string }) => void, number]>([
  ["a state directory others may read", ({ state }) => { chmodSync(state, 0o755); }, 1],
  ["a group-writable state directory", ({ state }) => { chmodSync(state, 0o770); }, 0],
  ["a run directory others can enter", ({ run }) => { chmodSync(run, 0o755); }, 0],
  ["a symlinked run directory", ({ run }) => { renameSync(run, `${run}-real`); symlinkSync(`${run}-real`, run); }, 0],
])("with %s, posts the payload only if the socket must be the user's", async (_name, tamper, expectedHits) => {
  const port = 47_997;
  const copy = pluginCopyFor(port);
  const home = mkdtempSync(join(tmpdir(), "vox-hook-home-"));
  const state = join(home, ".agentvox");
  const run = join(state, "run");
  mkdirSync(run, { recursive: true, mode: 0o700 });
  let hits = 0;
  const planted = createServer((_req, res) => { hits += 1; res.end('{"source":"socket"}'); });
  await new Promise<void>((resolve) => planted.listen(join(run, `${String(port)}.sock`), resolve));
  tamper({ state, run });
  try {
    const outcome = await new Promise<{ stdout: string; code: number | null; stdinError: string | undefined }>((resolve, reject) => {
      const child = spawn("/bin/bash", [copy.script, "permission-request", "2"], {
        env: { ...process.env, HOME: home }, stdio: ["pipe", "pipe", "ignore"],
      });
      let stdout = "";
      let stdinError: string | undefined;
      child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
      child.stdin.on("error", (err: NodeJS.ErrnoException) => { stdinError = err.code; });
      child.on("error", reject);
      child.on("close", (code) => { resolve({ stdout, code, stdinError }); });
      // Larger than a pipe holds, so a hook that exits without reading it breaks the pipe.
      child.stdin.end(JSON.stringify({ padding: "x".repeat(500_000) }));
    });
    expect(outcome).toEqual({ stdout: expectedHits === 1 ? '{"source":"socket"}' : "", code: 0, stdinError: undefined });
    expect(hits).toBe(expectedHits);
  } finally {
    planted.closeAllConnections();
    await new Promise<void>((resolve) => planted.close(() => { resolve(); }));
  }
});
