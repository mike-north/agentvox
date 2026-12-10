/**
 * Unit tests for the private socket's start-up checks: the two directories, the path's length,
 * a file already at the path, and the bind's file mode. Expected messages and limits come from the
 * local-trust design; each case runs in its own throwaway home.
 *
 * Directories with loose modes are made with a cleared umask rather than by changing a mode
 * afterwards, so no test widens anything that exists.
 *
 * @see ../../../docs/superpowers/specs/2026-11-09-local-trust.md (Part 1, "Files and permissions"; "Failure modes")
 * @see https://man7.org/linux/man-pages/man7/unix.7.html (sun_path is 108 bytes on Linux)
 */
import { spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { Socket, createServer } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bridgeSocketPath } from "@agtvox/contracts";
import {
  PrivateSocketRefusal,
  SOCKET_PATH_LIMITS,
  checkStateDir,
  clearStaleSocket,
  listenPrivately,
  preparePrivateSocket,
  prepareRunDir,
  privateSocketSupported,
  socketPathFits,
} from "../src/private-socket.js";
import { privateHome } from "./support/private-home.js";

const UID = process.getuid?.() ?? -1;

/** What the design says for a directory that is not the user's or not private. */
const RUN_DIR_REFUSAL =
  "Agent Vox won't start: ~/.agentvox/run must belong to you and be private (chmod 700 ~/.agentvox/run).";
const STATE_DIR_REFUSAL =
  "Agent Vox won't start: ~/.agentvox must belong to you and be private (chmod 700 ~/.agentvox).";
/**
 * What the bridge says when the system denies it a directory it needs, as a coding agent's sandbox
 * does: it names the folder to allow, since the directory's own mode is not the problem.
 */
const notPermitted = (shown: string, code: string): string =>
  `Agent Vox won't start: it is not allowed to write in ${shown} (${code}). If a sandbox runs this command, such as a coding agent's, allow it to write to ~/.agentvox and start again.`;
const TOO_LONG = "Agent Vox won't start: the socket path in your home folder is too long for this system.";

/** Creates `dir` with exactly `mode`, by clearing the umask for the one call. */
function mkdirWithMode(dir: string, mode: number): void {
  const previous = process.umask(0);
  try {
    mkdirSync(dir, { mode });
  } finally {
    process.umask(previous);
  }
}

const modeOf = (path: string): number => lstatSync(path).mode & 0o777;

/** Expects `run` to throw a refusal with `reason` and exactly `message`. */
function expectRefusal(run: () => unknown, reason: PrivateSocketRefusal["reason"], message: string): void {
  let thrown: unknown;
  try {
    run();
  } catch (err) {
    thrown = err;
  }
  expect(thrown).toBeInstanceOf(PrivateSocketRefusal);
  expect((thrown as PrivateSocketRefusal).reason).toBe(reason);
  expect((thrown as PrivateSocketRefusal).message).toBe(message);
}

/** Expects `promise` to reject with a refusal with `reason` and exactly `message`. */
async function expectRefusalAsync(promise: Promise<unknown>, reason: PrivateSocketRefusal["reason"], message: string): Promise<void> {
  const err: unknown = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(PrivateSocketRefusal);
  expect((err as PrivateSocketRefusal).reason).toBe(reason);
  expect((err as PrivateSocketRefusal).message).toBe(message);
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("socketPathFits", () => {
  // The limit counts the terminating NUL: 104 bytes on macOS, 108 on Linux.
  it("takes a path of 103 bytes on macOS and refuses one of 104", () => {
    expect(SOCKET_PATH_LIMITS.darwin).toBe(104);
    expect(socketPathFits(`/${"a".repeat(102)}`, "darwin")).toBe(true);
    expect(socketPathFits(`/${"a".repeat(103)}`, "darwin")).toBe(false);
  });

  it("takes a path of 107 bytes on Linux and refuses one of 108", () => {
    expect(SOCKET_PATH_LIMITS.linux).toBe(108);
    expect(socketPathFits(`/${"a".repeat(106)}`, "linux")).toBe(true);
    expect(socketPathFits(`/${"a".repeat(107)}`, "linux")).toBe(false);
  });

  it("counts bytes, not characters: 50 two-byte characters are 100 bytes", () => {
    expect(socketPathFits(`/a/${"é".repeat(50)}`, "darwin")).toBe(true); // 103 bytes
    expect(socketPathFits(`/ab/${"é".repeat(50)}`, "darwin")).toBe(false); // 104 bytes
  });

  it("uses the smaller BSD limit on a POSIX platform it does not list", () => {
    expect(socketPathFits(`/${"a".repeat(102)}`, "freebsd")).toBe(true);
    expect(socketPathFits(`/${"a".repeat(103)}`, "freebsd")).toBe(false);
  });

  it("fits a typical home's socket with room to spare", () => {
    expect(socketPathFits(bridgeSocketPath("/Users/ada", 7331), "darwin")).toBe(true);
  });
});

describe("privateSocketSupported", () => {
  it("is false on Windows only", () => {
    expect(privateSocketSupported("win32")).toBe(false);
    expect(privateSocketSupported("darwin")).toBe(true);
    expect(privateSocketSupported("linux")).toBe(true);
  });
});

describe("checkStateDir (~/.agentvox)", () => {
  it("creates a missing ~/.agentvox owner-only", () => {
    const dir = join(privateHome(), ".agentvox");
    checkStateDir(dir, UID);
    expect(lstatSync(dir).isDirectory()).toBe(true);
    expect(modeOf(dir)).toBe(0o700);
  });

  it("accepts one others may read but not write", () => {
    const dir = join(privateHome(), ".agentvox");
    mkdirWithMode(dir, 0o755);
    expect(() => {
      checkStateDir(dir, UID);
    }).not.toThrow();
  });

  it.each(["770", "707", "777"])("refuses one the group or others can write (mode %s), and leaves its mode alone", (octal) => {
    const mode = parseInt(octal, 8);
    const dir = join(privateHome(), ".agentvox");
    mkdirWithMode(dir, mode);
    expectRefusal(() => {
      checkStateDir(dir, UID);
    }, "state-dir-not-private", STATE_DIR_REFUSAL);
    expect(modeOf(dir)).toBe(mode);
  });

  it("refuses a symlink, even to a private directory", () => {
    const home = privateHome();
    const target = join(home, "elsewhere");
    mkdirWithMode(target, 0o700);
    symlinkSync(target, join(home, ".agentvox"));
    expectRefusal(() => {
      checkStateDir(join(home, ".agentvox"), UID);
    }, "state-dir-not-private", STATE_DIR_REFUSAL);
  });

  it("refuses one owned by another account", () => {
    const dir = join(privateHome(), ".agentvox");
    mkdirWithMode(dir, 0o700);
    expectRefusal(() => {
      checkStateDir(dir, UID + 1);
    }, "state-dir-not-private", STATE_DIR_REFUSAL);
  });

  it("refuses a plain file in its place", () => {
    const dir = join(privateHome(), ".agentvox");
    writeFileSync(dir, "");
    expectRefusal(() => {
      checkStateDir(dir, UID);
    }, "state-dir-not-private", STATE_DIR_REFUSAL);
  });
});

describe("prepareRunDir (~/.agentvox/run)", () => {
  function stateDir(): string {
    const dir = join(privateHome(), ".agentvox");
    mkdirWithMode(dir, 0o700);
    return dir;
  }

  it("creates a missing run directory owner-only", () => {
    const run = join(stateDir(), "run");
    prepareRunDir(run, UID);
    expect(modeOf(run)).toBe(0o700);
  });

  it.each(["750", "705", "701", "710", "755"])(
    "refuses one that grants the group or others anything (mode %s), and leaves its mode alone",
    (octal) => {
      const mode = parseInt(octal, 8);
      const run = join(stateDir(), "run");
      mkdirWithMode(run, mode);
      expectRefusal(() => {
        prepareRunDir(run, UID);
      }, "run-dir-not-private", RUN_DIR_REFUSAL);
      expect(modeOf(run)).toBe(mode);
    },
  );

  it.each(["500", "600", "300"])(
    "refuses one its owner cannot read, write and enter (mode %s), so the bind could not create the socket there",
    (octal) => {
      const mode = parseInt(octal, 8);
      const run = join(stateDir(), "run");
      mkdirWithMode(run, mode);
      expectRefusal(() => {
        prepareRunDir(run, UID);
      }, "run-dir-not-private", RUN_DIR_REFUSAL);
      expect(modeOf(run)).toBe(mode);
    },
  );

  it("refuses a symlink, even to a private directory", () => {
    const state = stateDir();
    const target = join(state, "real-run");
    mkdirWithMode(target, 0o700);
    symlinkSync(target, join(state, "run"));
    expectRefusal(() => {
      prepareRunDir(join(state, "run"), UID);
    }, "run-dir-not-private", RUN_DIR_REFUSAL);
  });

  it("refuses one owned by another account", () => {
    const run = join(stateDir(), "run");
    mkdirWithMode(run, 0o700);
    expectRefusal(() => {
      prepareRunDir(run, UID + 1);
    }, "run-dir-not-private", RUN_DIR_REFUSAL);
  });
});

describe("clearStaleSocket", () => {
  function runDir(): string {
    const home = privateHome();
    const run = join(home, ".agentvox", "run");
    mkdirWithMode(join(home, ".agentvox"), 0o700);
    mkdirWithMode(run, 0o700);
    return run;
  }

  /** Leaves a socket file nobody listens on, as a bridge killed without closing does. */
  async function staleSocketAt(path: string): Promise<void> {
    const child = spawn(process.execPath, [
      "-e",
      `require("node:net").createServer().listen(${JSON.stringify(path)}, () => process.kill(process.pid, "SIGKILL"))`,
    ]);
    await new Promise((resolve) => child.once("exit", resolve));
  }

  it("does nothing when nothing is at the path", async () => {
    await expect(clearStaleSocket(join(runDir(), "7331.sock"))).resolves.toBeUndefined();
  });

  it("removes a socket nothing listens on", async () => {
    const path = join(runDir(), "7331.sock");
    await staleSocketAt(path);
    expect(lstatSync(path).isSocket()).toBe(true);
    await clearStaleSocket(path);
    expect(existsSync(path)).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)("bug: a stale socket the system will not let the bridge remove gives a raw unlink error", async () => {
    const run = runDir();
    const path = join(run, "7331.sock");
    await staleSocketAt(path);
    chmodSync(run, 0o500);
    try {
      await expectRefusalAsync(clearStaleSocket(path), "not-permitted", notPermitted("~/.agentvox/run", "EACCES"));
    } finally {
      chmodSync(run, 0o700);
    }
    expect(lstatSync(path).isSocket()).toBe(true);
  });

  it("refuses with 'already running' when something answers on the socket, and leaves it in place", async () => {
    const path = join(runDir(), "7331.sock");
    const live = createServer();
    await new Promise<void>((resolve) => live.listen(path, resolve));
    cleanups.push(() => new Promise<void>((resolve) => live.close(() => { resolve(); })));
    await expectRefusalAsync(clearStaleSocket(path), "already-running", "Agent Vox is already running.");
    expect(lstatSync(path).isSocket()).toBe(true);
  });

  /** Listens on `path` with a socket file of mode `000`, as a bridge this process may not connect to would look. */
  async function unreachableLiveSocketAt(path: string): Promise<void> {
    const live = createServer();
    const previous = process.umask(0o777);
    try {
      await new Promise<void>((resolve) => live.listen(path, resolve));
    } finally {
      process.umask(previous);
    }
    cleanups.push(() => new Promise<void>((resolve) => live.close(() => { resolve(); })));
  }

  /** A connect that fails at once with `code`, as one blocked by a sandbox or a full backlog does. */
  function failingConnect(code: string): (path: string) => Socket {
    return () => {
      const socket = new Socket();
      setImmediate(() => socket.emit("error", Object.assign(new Error(`connect ${code}`), { code })));
      return socket;
    };
  }

  const uncheckable = (code: string): string =>
    `Agent Vox won't start: it can't tell whether a running Agent Vox owns ~/.agentvox/run/7331.sock (${code}), so it left the file alone.`;

  // Regression (B1): any failed connect was taken to mean a stale socket, so a start that was not
  // allowed to connect to a live bridge's socket (EACCES) deleted it out from under that bridge.
  it("refuses, and leaves in place, a live bridge's socket it is not allowed to connect to (EACCES)", async () => {
    const path = join(runDir(), "7331.sock");
    await unreachableLiveSocketAt(path);
    await expectRefusalAsync(clearStaleSocket(path), "socket-unchecked", uncheckable("EACCES"));
    expect(lstatSync(path).isSocket()).toBe(true);
  });

  // Regression (B1): a sandbox that denies the connect (EPERM), or a busy bridge's full backlog
  // (EAGAIN), says nothing about whether a bridge is there, so the socket must not be removed.
  it.each(["EPERM", "EAGAIN"])(
    "refuses, and leaves in place, a socket whose connect fails with %s rather than being refused",
    async (code) => {
      const path = join(runDir(), "7331.sock");
      await staleSocketAt(path);
      await expectRefusalAsync(clearStaleSocket(path, failingConnect(code)), "socket-unchecked", uncheckable(code));
      expect(lstatSync(path).isSocket()).toBe(true);
    },
  );

  // A socket that accepts the connection but never answers is held by something, not stale.
  it("refuses with 'already running', keeping the file, when the connect neither succeeds nor fails in time", async () => {
    const path = join(runDir(), "7331.sock");
    await staleSocketAt(path);
    // Waits out the real liveness timeout: a socket's own timer is not one the fake clock drives.
    await expectRefusalAsync(
      clearStaleSocket(path, () => new Socket()),
      "already-running",
      "Agent Vox is already running.",
    );
    expect(lstatSync(path).isSocket()).toBe(true);
  });

  it("removes the socket only when the connect is refused (ECONNREFUSED)", async () => {
    const path = join(runDir(), "7331.sock");
    await staleSocketAt(path);
    await clearStaleSocket(path, failingConnect("ECONNREFUSED"));
    expect(existsSync(path)).toBe(false);
  });

  it("does nothing when the socket vanishes before the connect (ENOENT)", async () => {
    const path = join(runDir(), "7331.sock");
    await staleSocketAt(path);
    await expect(clearStaleSocket(path, failingConnect("ENOENT"))).resolves.toBeUndefined();
  });

  it("refuses when the path cannot be inspected, rather than taking it as empty", async () => {
    const run = runDir();
    writeFileSync(join(run, "not-a-dir"), "");
    const path = join(run, "not-a-dir", "7331.sock");
    const err: unknown = await clearStaleSocket(path).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(PrivateSocketRefusal);
    expect((err as PrivateSocketRefusal).reason).toBe("socket-unchecked");
    expect((err as PrivateSocketRefusal).message).toContain("(ENOTDIR)");
  });

  it("refuses, without deleting it, a file at the path that is not a socket", async () => {
    const path = join(runDir(), "7331.sock");
    writeFileSync(path, "the user's own");
    await expectRefusalAsync(
      clearStaleSocket(path),
      "not-a-socket",
      "Agent Vox won't start: ~/.agentvox/run/7331.sock is not a socket; move it out of the way.",
    );
    expect(readFileSync(path, "utf8")).toBe("the user's own");
  });
});

describe("preparePrivateSocket", () => {
  const host = (home: string) => ({ home, platform: process.platform, uid: UID });

  it("on a fresh home creates ~/.agentvox and its run directory owner-only and names the port's socket", async () => {
    const home = privateHome();
    const path = await preparePrivateSocket(host(home), 7483);
    expect(path).toBe(join(home, ".agentvox", "run", "7483.sock"));
    expect(modeOf(join(home, ".agentvox"))).toBe(0o700);
    expect(modeOf(join(home, ".agentvox", "run"))).toBe(0o700);
    expect(existsSync(path)).toBe(false);
  });

  it("refuses a home whose socket path would be one byte over the platform's limit, and takes one at it", async () => {
    const limit = SOCKET_PATH_LIMITS.darwin ?? 0;
    const base = privateHome();
    const suffix = "/.agentvox/run/7483.sock";
    // The longest path that fits is limit - 1 bytes; pad the home to reach exactly that, then one more.
    const fits = join(base, "h".repeat(limit - 1 - Buffer.byteLength(base) - 1 - suffix.length));
    const over = `${fits}x`;
    mkdirSync(fits);
    mkdirSync(over);
    expect(Buffer.byteLength(bridgeSocketPath(fits, 7483))).toBe(limit - 1);
    await expect(preparePrivateSocket({ home: fits, platform: "darwin", uid: UID }, 7483)).resolves.toBe(
      bridgeSocketPath(fits, 7483),
    );
    await expectRefusalAsync(preparePrivateSocket({ home: over, platform: "darwin", uid: UID }, 7483), "path-too-long", TOO_LONG);
  });

  it("checks ~/.agentvox before its run directory", async () => {
    const home = privateHome();
    mkdirWithMode(join(home, ".agentvox"), 0o777);
    await expectRefusalAsync(preparePrivateSocket(host(home), 7483), "state-dir-not-private", STATE_DIR_REFUSAL);
    expect(existsSync(join(home, ".agentvox", "run"))).toBe(false);
  });
});

// A sandbox that denied writes under ~/.agentvox (Codex's default) left `vox session start`
// saying only that its bridge did not start, or the bridge calling a private directory not private.
// A 0o500 directory denies nothing to root, so these cases only hold for an ordinary user.
describe.skipIf(process.getuid?.() === 0)("a directory the system will not let the bridge write", () => {
  it("is refused as not permitted, not as not private, when ~/.agentvox cannot be created", () => {
    const home = privateHome();
    const locked = join(home, "locked");
    mkdirWithMode(locked, 0o500);
    expectRefusal(() => { checkStateDir(join(locked, ".agentvox"), UID); }, "not-permitted", notPermitted("~/.agentvox", "EACCES"));
  });

  it("is refused as not permitted when the socket cannot be bound in the run directory", async () => {
    const home = privateHome();
    const locked = join(home, "locked");
    mkdirWithMode(locked, 0o500);
    const server = createHttpServer();
    await expectRefusalAsync(listenPrivately(server, join(locked, "7483.sock")), "not-permitted", notPermitted("~/.agentvox/run", "EACCES"));
    expect(server.listening).toBe(false);
  });
});

describe("listenPrivately", () => {
  it("binds a socket that only its owner may use, inside the private directory", async () => {
    const home = privateHome();
    const path = await preparePrivateSocket({ home, platform: process.platform, uid: UID }, 7483);
    const server = createHttpServer((_req, res) => res.end("ok"));
    await listenPrivately(server, path);
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => { resolve(); })));
    const info = lstatSync(path);
    expect(info.isSocket()).toBe(true);
    // Created under a 077 umask: no group or other bits at all.
    expect(info.mode & 0o077).toBe(0);
    expect(info.uid).toBe(UID);
  });

  it("restores the process umask after binding", async () => {
    const home = privateHome();
    const before = process.umask(0o022);
    try {
      const path = await preparePrivateSocket({ home, platform: process.platform, uid: UID }, 7484);
      const server = createHttpServer();
      await listenPrivately(server, path);
      cleanups.push(() => new Promise<void>((resolve) => server.close(() => { resolve(); })));
      expect(process.umask(0o022)).toBe(0o022);
    } finally {
      process.umask(before);
    }
  });

  it("removes the socket file when the listener closes", async () => {
    const home = privateHome();
    const path = await preparePrivateSocket({ home, platform: process.platform, uid: UID }, 7485);
    const server = createHttpServer();
    await listenPrivately(server, path);
    await new Promise<void>((resolve) => server.close(() => { resolve(); }));
    expect(existsSync(path)).toBe(false);
  });
});
