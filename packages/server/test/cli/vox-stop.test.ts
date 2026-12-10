/**
 * Exercises the stop dispatcher through a real bridge or a stand-in with the same private socket
 * transport. This suite owns its scratch ports, homes and subprocesses so it can run independently
 * of the other CLI cases.
 *
 * Messages and exit codes follow the stop contract. A confirmed stop exits 0, a refusal or
 * unreachable bridge exits 1, and a usage error exits 2.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { BRIDGE_STOP_PATH, bridgeSocketPath } from "@agtvox/contracts";
import type { StopBridgeResponse } from "@agtvox/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { registerBridgeRoutes } from "../../src/http/bridge-api.js";
import { Router } from "../../src/http/router.js";
import { openRejoinResponse } from "../../src/mailbox/rejoin-wire.js";
import { socketFetch } from "../../src/socket-http.js";
import { isRunning } from "../../src/util/process-liveness.js";
import { startBridge } from "../conformance/bridge-fixture.js";
import { listen, listenPrivately, pageBindingGeneration, postJson, postSocketJson } from "../http/helpers.js";
import type { RunningServer, RunningSocket } from "../http/helpers.js";
import { FAST_MAILBOX_TIMINGS, openOnPhone } from "../mailbox/fake-phone.js";
import { fakeStore } from "../mailbox/fake-store.js";
import { guardedPath } from "../support/no-real-claude.js";
import { own } from "../support/owned-children.js";
import { privateHome } from "../support/private-home.js";
import { CLI_BUNDLE } from "../support/server-build.js";
import { freePort, installFixture, runVox } from "./vox-cli-fixture.js";
import type { IVoxRunOptions, IVoxRunResult as RunResult } from "./vox-cli-fixture.js";

/** Gives subprocesses a cwd with no developer settings. */
const SCRATCH_CWD = mkdtempSync(join(tmpdir(), "vox-cli-cwd-"));
/** Collects subprocess event logs alongside the other scratch files. */
const EVENTS_DIR = mkdtempSync(join(tmpdir(), "agentvox-events-"));
/** Uses the running Node binary even when the test removes version-manager shims from PATH. */
const NODE_PATH = guardedPath(`${dirname(process.execPath)}:/usr/bin:/bin`);

/** A fresh home and a private listener on that home's socket for the older-bridge case. */
let TEST_HOME: string;
let port: number;
let server: RunningServer;
let privateSocket: RunningSocket;

/** Every command inherits the current case's private home, unless a case supplies its own. */
const NODE_SUBCOMMAND_ENV = {
  PATH: NODE_PATH,
  get HOME(): string { return TEST_HOME; },
  VOX_EVENTS_DIR: EVENTS_DIR,
};

beforeEach(async () => {
  TEST_HOME = privateHome();
  // A bridge installed before the stop route responds with the router's own 404.
  const router = new Router();
  server = await listen(router);
  port = Number(new URL(server.baseUrl).port);
  privateSocket = await listenPrivately(router, TEST_HOME, port);
});

afterEach(async () => {
  await privateSocket.close();
  await server.close();
});

/** Supplies the stop subprocess with the same terminal session and isolated cwd as the CLI suite. */
function run(args: readonly string[], options: IVoxRunOptions & { readonly env: Record<string, string> }): Promise<RunResult> {
  const { env, ...opts } = options;
  return runVox(args, SCRATCH_CWD, { CLAUDE_CODE_SESSION_ID: "s-42", ...env }, opts);
}

describe("vox stop", () => {
  const stop = (args: readonly string[], stopPort: number, extraEnv: Record<string, string> = {}): Promise<RunResult> =>
    run(["stop", ...args], {
      command: installFixture({ built: true }),
      env: { ...NODE_SUBCOMMAND_ENV, VOX_PORT: String(stopPort), ...extraEnv },
    });

  it("refuses to stop while the phone can rejoin and records revocation with --hang-up", async () => {
    const fake = fakeStore();
    let shutdown: Promise<void> | undefined;
    const h = await startBridge(0, {
      mailbox: { store: fake.store, timings: FAST_MAILBOX_TIMINGS },
      exit: () => { shutdown ??= h.server.close(); },
    });
    try {
      const socket = h.server.socketPath;
      if (socket === null) throw new Error("fixture bridge has no socket");
      const home = dirname(dirname(dirname(socket)));
      const res = await socketFetch(h.port, home)(`http://127.0.0.1:${String(h.port)}/api/surface/commands`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ surface: { host: "cli", role: "launcher", id: "invitation" },
          command: { type: "command", id: "mint", name: "remoteLink.mint", args: {} } }),
      });
      const { result: { link } } = await res.json() as { result: { link: string } };
      const phone = await openOnPhone(fake, link, false, true, true);
      await phone.exchange("v=0 phone", "stop-phone");
      await vi.waitFor(() => { expect(h.server.stateStore.state.call.phase).toBe("live"); });
      h.dropCall("connection_lost");

      expect(await stop([], h.port, { HOME: home })).toEqual({
        code: 1, stdout: "",
        stderr: "vox: a call is waiting for the phone to reconnect, so Agent Vox was not stopped. If the person on the call agrees to end it, run vox stop --hang-up.\n",
      });
      expect(h.server.stateStore.state.call.phase).toBe("awaiting-rejoin");
      // The fixture shares the test process. Exercise the stop request behind --hang-up without
      // asking the CLI to wait for this test process to exit.
      expect((await postSocketJson(socket, BRIDGE_STOP_PATH, { hangUp: true })).body).toMatchObject({ ok: true });
      await shutdown;
      const call = phone.call();
      const disposition = fake.objects.get(`calls/${phone.link.id}/rejoin-answer`);
      if (call === null || disposition === undefined) throw new Error("no ending for the retained call");
      expect(await openRejoinResponse(call.callKey, phone.link.id, disposition)).toEqual({
        attempt: 0, outcome: { refused: "revoked" },
      });
    } finally {
      await (shutdown ?? h.server.close());
    }
  }, 15_000);

  /** A stand-in bridge whose stop route answers `answer` and records the requests' bodies. */
  async function standIn(answer: StopBridgeResponse, delayMs = 0): Promise<{ server: RunningServer; hangUps: boolean[] }> {
    const router = new Router();
    const hangUps: boolean[] = [];
    registerBridgeRoutes(router, {
      stop: async (options) => {
        hangUps.push(options.hangUp);
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        return answer;
      },
      exit: () => undefined,
    });
    const tcp = await listen(router);
    const socket = await listenPrivately(router, TEST_HOME, Number(new URL(tcp.baseUrl).port));
    return { server: { baseUrl: tcp.baseUrl, close: async () => { await socket.close(); await tcp.close(); } }, hangUps };
  }

  it("stops a real bridge, reports it, and the port then refuses", async () => {
    const bridgePort = await freePort();
    const child = own(spawn(
      installFixture({ built: true }),
      [
        "start",
        "--port",
        String(bridgePort),
        "--no-open",
        "--socket",
        join(mkdtempSync(join(tmpdir(), "agentvox-sock-")), "absent.sock"),
        "--cwd",
        mkdtempSync(join(tmpdir(), "agentvox-cwd-")),
      ],
      { cwd: SCRATCH_CWD, env: { ...NODE_SUBCOMMAND_ENV, VOX_USER_NAME: "" } },
    ));
    const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
    const socketPath = bridgeSocketPath(TEST_HOME, bridgePort);
    try {
      for (let i = 0; i < 300; i++) {
        const up = await fetch(`http://127.0.0.1:${String(bridgePort)}/api/health`).then(
          (r) => r.ok,
          () => false,
        );
        // The socket binds just after TCP, so wait for both listeners.
        if (up && existsSync(socketPath)) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(existsSync(socketPath)).toBe(true);

      const res = await stop([], bridgePort);

      expect(res).toEqual({ code: 0, stdout: `Agent Vox stopped (port ${String(bridgePort)}).\n`, stderr: "" });
      await expect(fetch(`http://127.0.0.1:${String(bridgePort)}/api/health`)).rejects.toThrow();
      expect(await exited).toBe(0);
      // A bridge stopped through vox stop closes both listeners, so it leaves no socket file for the next start to clear.
      expect(existsSync(socketPath)).toBe(false);
    } finally {
      child.kill("SIGTERM");
    }
  }, 30_000);

  it("refuses a pending SDP answer and closes the late provider session before CLI exit", async () => {
    const bridgePort = await freePort();
    const preload = join(SCRATCH_CWD, "gated-provider.mjs");
    writeFileSync(preload, `
      import { registerHooks } from "node:module";
      const provider = ${JSON.stringify(`
        import { EventEmitter, once } from "node:events";
        import { writeSync } from "node:fs";
        export class SidebandWS extends EventEmitter {
          socket = { readyState: 1, once() {} };
          constructor(_client, { session_id }) {
            super();
            if (session_id !== "live_shutdown") throw new Error("unexpected provider session");
          }
          send(event) {
            if (event.type !== "session.close") throw new Error("unexpected sideband event");
            const acknowledge = once(process, "message");
            writeSync(1, "provider: session.close\\n");
            process.send("closing");
            void acknowledge.then(() => {
              writeSync(1, "provider: session.closed\\n");
              this.emit("event", { type: "session.closed", reason: "client_closed" });
            });
          }
          close() {}
        }
      `)};
      registerHooks({
        resolve(specifier, context, next) {
          if (specifier === "openai/resources/live/sideband/ws") {
            return { url: "data:text/javascript," + encodeURIComponent(provider), shortCircuit: true };
          }
          return next(specifier, context);
        },
      });
      globalThis.fetch = async (input) => {
        if (new URL(input).origin !== "https://api.openai.com") throw new Error("unexpected provider URL");
        const release = new Promise((resolve) => process.once("message", resolve));
        process.send("creating");
        await release;
        return Response.json({ session: { id: "live_shutdown" }, transport: { type: "webrtc", sdp: "v=0 answer" } });
      };
    `);
    const child = own(spawn(process.execPath, [
      "--import", preload, CLI_BUNDLE, "start", "--port", String(bridgePort), "--no-open",
      "--socket", join(SCRATCH_CWD, "absent.sock"), "--cwd", SCRATCH_CWD,
    ], {
      cwd: SCRATCH_CWD,
      env: { ...NODE_SUBCOMMAND_ENV, VOX_PORT: String(bridgePort), OPENAI_API_KEY: "test-key-not-real", OPENAI_PROJECT_ID: "test-project" },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    }));
    const nextProviderMessage = (): Promise<unknown> => new Promise((resolve) => { child.once("message", resolve); });
    const creating = nextProviderMessage();
    let stdout = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    let stderr = "";
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    const exited = new Promise<number | null>((resolve) => { child.once("close", resolve); });
    const baseUrl = `http://127.0.0.1:${String(bridgePort)}`;
    const awaitProvider = (event: Promise<unknown>, phase: string): Promise<unknown> => Promise.race([
      event,
      exited.then((code) => { throw new Error(`CLI exited (${String(code)}) before provider ${phase}\n${stdout}${stderr}`); }),
    ]);
    const exitsWhileGated = (): Promise<boolean> => Promise.race([
      exited.then(() => true),
      new Promise<boolean>((resolve) => { setTimeout(() => { resolve(false); }, 300).unref(); }),
    ]);
    try {
      await Promise.race([
        vi.waitFor(() => { expect(existsSync(bridgeSocketPath(TEST_HOME, bridgePort))).toBe(true); }, { timeout: 5_000 }),
        exited.then((code) => { throw new Error(`CLI exited (${String(code)}) before listening\n${stdout}${stderr}`); }),
      ]);
      const bindingGeneration = await pageBindingGeneration(baseUrl, "shutdown-page");
      const pending = postJson(`${baseUrl}/api/surface/commands`, {
        surface: { host: "page", role: "media", id: "shutdown-page" },
        command: { type: "command", id: "shutdown-start", name: "call.start", args: { bindingGeneration, sdpOffer: "v=0 offer" } },
      });
      // The rejection handler also covers a child that exits before the route can respond.
      void pending.catch(() => undefined);
      expect(await awaitProvider(creating, "creation")).toBe("creating");
      const stopping = stop(["--hang-up"], bridgePort);
      expect((await pending).body).toEqual({
        type: "rejected", commandId: "shutdown-start", reason: "not-allowed-now",
        message: "The connection to Agent Vox dropped while the call was being set up. Start the call again.",
      });
      expect(await exitsWhileGated()).toBe(false);
      const closing = nextProviderMessage();
      child.send("release creation");
      expect(await awaitProvider(closing, "close request")).toBe("closing");
      expect(await exitsWhileGated()).toBe(false);
      expect(await Promise.race([stopping.then(() => false), new Promise((resolve) => { setTimeout(() => { resolve(true); }, 300); })])).toBe(true);
      child.send("acknowledge close");
      expect(await exited).toBe(0);
      expect(stdout).toContain("provider: session.close\nprovider: session.closed\n");
      expect(await stopping).toEqual({
        code: 0, stdout: `Agent Vox stopped (port ${String(bridgePort)}).\n`,
        stderr: "",
      });
    } finally {
      if (child.connected) child.disconnect();
    }
  }, 20_000);

  it.each(["stalled error body", "allocated session with no response", "retryable error", "stalled start with a queued start"] as const)(
    "bounds real CLI provider creation: %s",
    async (scenario) => {
      const bridgePort = await freePort();
      let markCreate!: () => void;
      const creating = new Promise<void>((resolve) => { markCreate = resolve; });
      let markAborted!: () => void;
      const aborted = new Promise<void>((resolve) => { markAborted = resolve; });
      let creates = 0;
      let allocated = false;
      const provider = createHttpServer((req, res) => {
        creates++;
        req.resume();
        res.once("close", markAborted);
        if (scenario === "allocated session with no response") {
          allocated = true;
        } else if (scenario === "stalled error body" || (scenario === "stalled start with a queued start" && creates === 1)) {
          res.writeHead(400, { "content-type": "application/json" });
          res.write('{"error":');
        } else {
          res.writeHead(503, { "content-type": "application/json", "retry-after-ms": "10" });
          res.end('{"error":{"message":"unavailable"}}');
        }
        markCreate();
      });
      await new Promise<void>((resolve) => { provider.listen(0, "127.0.0.1", resolve); });
      try {
        const address = provider.address();
        if (address === null || typeof address === "string") throw new Error("missing fake provider port");
        const preload = join(SCRATCH_CWD, "loopback-provider.mjs");
        writeFileSync(preload, `
          const fetch = globalThis.fetch;
          globalThis.fetch = (input, init) => {
            const url = new URL(input);
            if (url.origin !== "https://api.openai.com") throw new Error("unexpected provider URL");
            return fetch("http://127.0.0.1:${String(address.port)}" + url.pathname, init);
          };
        `);
        const child = own(spawn(process.execPath, [
          "--import", preload, CLI_BUNDLE, "start", "--port", String(bridgePort), "--no-open",
          "--socket", join(SCRATCH_CWD, "absent.sock"), "--cwd", SCRATCH_CWD,
        ], {
          cwd: SCRATCH_CWD,
          env: { ...NODE_SUBCOMMAND_ENV, VOX_PORT: String(bridgePort), OPENAI_API_KEY: "test-key-not-real", OPENAI_PROJECT_ID: "test-project" },
        }));
        child.stdout.resume();
        child.stderr.resume();
        const exited = new Promise<number | null>((resolve) => { child.once("exit", resolve); });
        await vi.waitFor(() => { expect(existsSync(bridgeSocketPath(TEST_HOME, bridgePort))).toBe(true); }, { timeout: 5_000 });
        const baseUrl = `http://127.0.0.1:${String(bridgePort)}`;
        const bindingGeneration = await pageBindingGeneration(baseUrl, "shutdown-page");
        const offer = postJson(`${baseUrl}/api/surface/commands`, {
          surface: { host: "page", role: "media", id: "shutdown-page" },
          command: { type: "command", id: "shutdown-start", name: "call.start", args: { bindingGeneration, sdpOffer: "v=0 offer" } },
        });
        void offer.catch(() => undefined);
        await creating;
        if (scenario === "stalled start with a queued start") {
          const queued = postJson(`http://127.0.0.1:${String(bridgePort)}/api/surface/commands`, {
            surface: { host: "page", role: "media", id: "queued-page" },
            command: { type: "command", id: "queued-start", name: "call.start", args: { bindingGeneration, sdpOffer: "v=0 offer" } },
          });
          void queued.catch(() => undefined);
          await expect(Promise.race([
            queued.then(() => "answered"),
            new Promise((resolve) => { setTimeout(() => { resolve("queued"); }, 100).unref(); }),
          ])).resolves.toBe("queued");
          expect(creates).toBe(1);
          const timeoutAnswer = await Promise.race([
            offer,
            new Promise<never>((_resolve, reject) => {
              setTimeout(() => { reject(new Error("the first start did not reach its deadline")); }, 23_000).unref();
            }),
          ]);
          expect(timeoutAnswer.body).toEqual({
            type: "rejected", commandId: "shutdown-start", reason: "failed",
            message: "The voice service took too long to start the call. Try again.",
          });
          await aborted;
          await vi.waitFor(() => { expect(creates).toBe(2); });
          expect((await queued).body).toMatchObject({ type: "rejected", commandId: "queued-start" });
          expect(await stop([], bridgePort)).toMatchObject({ code: 0 });
          return;
        }
        if (scenario === "retryable error") {
          expect((await offer).body).toMatchObject({ type: "rejected" });
          expect(creates).toBe(1);
          expect(await stop([], bridgePort)).toMatchObject({ code: 0 });
          expect(await exited).toBe(0);
          return;
        }
        expect(allocated).toBe(scenario === "allocated session with no response");
        const started = performance.now();
        const stopping = own(spawn(installFixture({ built: true }), ["stop", "--hang-up"], {
          cwd: SCRATCH_CWD, env: { ...NODE_SUBCOMMAND_ENV, VOX_PORT: String(bridgePort) },
        }));
        let stdout = "";
        let stderr = "";
        const stopped = new Promise<number | null>((resolve) => { stopping.once("close", resolve); });
        stopping.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
        stopping.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
        expect((await offer).body).toEqual({
          type: "rejected", commandId: "shutdown-start", reason: "not-allowed-now",
          message: "The connection to Agent Vox dropped while the call was being set up. Start the call again.",
        });
        expect(stdout).toBe("");
        expect(child.exitCode).toBeNull();
        if (scenario === "stalled error body") {
          await vi.waitFor(async () => {
            await expect(socketFetch(bridgePort, TEST_HOME)(`http://127.0.0.1:${String(bridgePort)}/api/health`)).rejects.toThrow();
          });
          expect(await stop([], bridgePort)).toMatchObject({ code: 1, stdout: "" });
          expect(child.exitCode).toBeNull();
        }
        const stopResult = stopped.then((code) => ({
          code, bridgeRunning: child.pid !== undefined && isRunning(child.pid),
        }));
        await vi.waitFor(() => { expect(child.exitCode).toBe(0); }, { timeout: Math.max(1, 23_000 - (performance.now() - started)) });
        // The CLI may see the zombie before this worker receives its child's exit event.
        expect(await stopResult).toEqual({ code: 0, bridgeRunning: false });
        expect(await exited).toBe(0);
        await aborted;
        expect(performance.now() - started).toBeLessThan(23_000);
        expect(stdout).toBe(`Agent Vox stopped (port ${String(bridgePort)}).\n`);
        expect(stderr).toBe("");
        expect(creates).toBe(1);
      } finally {
        provider.closeAllConnections();
        await new Promise<void>((resolve) => { provider.close(() => { resolve(); }); });
      }
    },
    30_000,
  );

  it("reports no reachable private bridge, and fails, when the socket is absent", async () => {
    const closed = await freePort();

    const res = await stop([], closed);

    expect(res).toEqual({
      code: 1,
      stdout: "",
      stderr: `vox: no reachable Agent Vox private bridge on port ${String(closed)}; an older TCP-only bridge may still be running.\n`,
    });
  });

  // Regression (B1): inside Claude Code's sandbox (SANDBOX_RUNTIME=1) a refused loopback connection
  // says nothing about the bridge, so "not running; nothing to stop" with exit 0 was false comfort
  // while a call could be up.
  it("does not claim the bridge is not running inside the sandbox, and exits 1", async () => {
    const closed = await freePort();

    const res = await stop([], closed, { SANDBOX_RUNTIME: "1" });

    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe(
      `vox: Agent Vox could not be reached on port ${String(closed)}. Claude Code's sandbox is on and is the likely cause: Agent Vox may well be running. Run vox stop from your own terminal.\n`,
    );
  });

  it.each(["0", "", "true"])("reports no reachable private bridge when SANDBOX_RUNTIME is %j", async (value) => {
    const closed = await freePort();
    const res = await stop([], closed, { SANDBOX_RUNTIME: value });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe(
      `vox: no reachable Agent Vox private bridge on port ${String(closed)}; an older TCP-only bridge may still be running.\n`,
    );
  });

  it("prints only the refusal when a live call delays the stop response", async () => {
    const { server: bridge, hangUps } = await standIn({
      ok: false,
      outcome: "call-not-idle",
      phase: "live",
      session: "my-session",
    }, 400);
    try {
      const res = await stop([], Number(new URL(bridge.baseUrl).port));

      expect(res.code).toBe(1);
      expect(res.stdout).toBe("");
      expect(res.stderr).toBe(
        "vox: a call is up in my-session, so Agent Vox was not stopped. If the person on the call agrees to end it, run vox stop --hang-up.\n",
      );
      expect(hangUps).toEqual([false]);
    } finally {
      await bridge.close();
    }
  });

  it("sends hangUp with --hang-up", async () => {
    const { server: bridge, hangUps } = await standIn({ ok: false, outcome: "call-not-idle", phase: "live", session: null });
    try {
      await stop(["--hang-up"], Number(new URL(bridge.baseUrl).port));

      expect(hangUps).toEqual([true]);
    } finally {
      await bridge.close();
    }
  });

  it("tells an older bridge without the route how to stop it, never with an unscoped kill", async () => {
    // The suite's stand-in bridge has no stop route, so it answers 404 as an older bridge does.
    const res = await stop([], port);

    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe(
      `vox: the Agent Vox on port ${String(port)} is older than this vox and cannot be stopped this way. Stop it where it was started (Ctrl-C). Or, only once vox doctor shows no call (an older bridge cannot refuse one, and this ends any call that is up), run: kill $(lsof -ti tcp:${String(port)} -sTCP:LISTEN)\n`,
    );
  });

  it("is a usage error for an unknown option, and prints help for --help", async () => {
    const bad = await stop(["--force"], port);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("vox: stop: unknown option --force");

    const help = await stop(["--help"], port);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("vox stop [--hang-up]");
  });
});
