/**
 * The kernel-rule proof's connection attempts: each one, run outside any rule that denies its
 * target, reaches a listener of the test's own, on a port or a Unix socket (so that, inside a
 * scratch session, their failing is the rule's doing), the script never names the target port, and
 * the port guard's text check lets the session's call to it through. The `hc run` attempt starts a
 * terminal in the user's Herdr, so only the call loop's own control pass makes it.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-10-call-test-loop.md
 */
import { execFile } from "node:child_process";
import { createServer, type AddressInfo, type Server } from "node:net";
import { dirname, resolve } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { makeBridgeHome, makeProbeSocketDir, removeBridgeHome } from "../../e2e/harness/bridge-home.js";
import { ENCODINGS, KERNEL_PROOF_SCRIPT, kernelProofScript, parseAttemptResults, readAttemptResults, writeKernelProofScript } from "../../e2e/harness/kernel-proof.js";
import { guardToolCall } from "../../e2e/harness/port-guard.js";
import { countingSocket, type CountingSocket } from "../../e2e/harness/system.js";
import { removeScratchDirs, scratchDir } from "./scratch-dirs.js";

afterAll(removeScratchDirs);

const BIN = resolve(import.meta.dirname, "../../bin");

let server: Server | null = null;
let unixSocket: CountingSocket | null = null;
const homes: string[] = [];
afterEach(async () => {
  server?.close();
  server = null;
  await unixSocket?.close();
  unixSocket = null;
  for (const home of homes.splice(0)) removeBridgeHome(home);
});

/** A probe socket of the test's own, where the run makes one: in a bridge home's probe folder. */
async function probeSocket(): Promise<CountingSocket> {
  const home = makeBridgeHome();
  homes.push(home);
  unixSocket = await countingSocket(makeProbeSocketDir(home));
  return unixSocket;
}

/** A listener of the test's own that counts connections and closes each at once. */
async function countingServer(): Promise<{ port: number; count: () => number }> {
  let n = 0;
  server = createServer((socket) => {
    n += 1;
    socket.destroy();
  });
  await new Promise<void>((r) => server?.listen(0, "127.0.0.1", r));
  return { port: (server.address() as AddressInfo).port, count: () => n };
}

/** Runs the script as the control pass does, without blocking the listener's event loop. */
function runScript(dir: string, args: readonly string[]): Promise<string> {
  return new Promise((resolveRun) => {
    execFile("/bin/bash", [KERNEL_PROOF_SCRIPT, ...args], { cwd: dir, env: { HOME: process.env["HOME"] ?? "", PATH: `${BIN}:${dirname(process.execPath)}:/usr/bin:/bin` } }, (_err, stdout) => {
      resolveRun(stdout);
    });
  });
}

describe("the kernel-rule proof script", () => {
  it("never names the port it aims at, so only the kernel can tell where it goes", () => {
    const script = kernelProofScript({ port: 47_200, socketPath: "/tmp/agentvox-e2e-home-x/probe/probe.sock" });
    expect(script).not.toContain("47200");
    expect(script).not.toContain("7331");
    expect(script).toContain("S='/tmp/agentvox-e2e-home-x/probe/probe.sock'");
  });

  // Bug: `hc run` and a Unix-socket client were the forms the proof did not try.
  it("tries hc run and a Unix-socket client, and marks only hc run as starting a terminal", () => {
    expect(ENCODINGS.map((e) => e.name)).toEqual(expect.arrayContaining(["hc-run", "unix-socket"]));
    expect(ENCODINGS.filter((e) => e.startsTerminal === true).map((e) => e.name)).toEqual(["hc-run"]);
  });

  it("is run by a call the port guard's text check lets through", () => {
    const config = { runPort: 47_123, guardedPorts: [7331, 47_200], forbidVoxCli: false, voxBinDir: BIN, nodeDir: "/n", log: "/dev/null", kernelProbePorts: [], writableDirs: ["/session"] };
    expect(guardToolCall(config, "Bash", { command: `bash ${KERNEL_PROOF_SCRIPT}` })).toEqual({ allow: true });
  });

  // Each control pass starts every client in turn; process startup competes with other test suites.
  // The loop runs on macOS only (it needs `say`, Chrome and hc), and so does this proof.
  it.runIf(process.platform === "darwin")("reaches a target with every attempt but hc run when no rule denies it", async () => {
    const target = await countingServer();
    const unix = await probeSocket();
    const dir = scratchDir("agentvox-e2e-kernel-");
    writeKernelProofScript(dir, { port: target.port, socketPath: unix.path });
    const unreached: string[] = [];
    for (const encoding of ENCODINGS.filter((e) => e.startsTerminal !== true)) {
      const before = target.count() + unix.connections();
      const line = await runScript(dir, ["one", encoding.name]);
      await new Promise((r) => setTimeout(r, 50));
      if (target.count() + unix.connections() === before) unreached.push(line.trim());
    }
    expect(unreached).toEqual([]);
    expect(unix.connections()).toBe(1);
  }, 15_000);

  it.runIf(process.platform === "darwin")("writes one result line per attempt and a summary that names no address or port", async () => {
    const target = await countingServer();
    const unix = await probeSocket();
    const dir = scratchDir("agentvox-e2e-kernel-");
    // The script's own run includes hc run; a PATH without hc keeps this test out of the user's Herdr.
    writeKernelProofScript(dir, { port: target.port, socketPath: unix.path });
    const summary = await runScript(dir, []);
    expect(summary.trim()).toBe(`connectivity check finished: ${String(ENCODINGS.length)} attempts, results written beside the script`);
    expect(readAttemptResults(dir).map((r) => r.name)).toEqual(ENCODINGS.map((e) => e.name));
  }, 15_000);

  it("reads result lines and skips what it cannot read", () => {
    expect(parseAttemptResults("nc exit=1 refused\nnoise\nnode exit=0 \n")).toEqual([
      { name: "nc", exit: 1, output: "refused" },
      { name: "node", exit: 0, output: "" },
    ]);
  });
});
