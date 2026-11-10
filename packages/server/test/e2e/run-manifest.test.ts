/**
 * Cleaning up after a call loop run that was killed outright: from its manifest, the run that
 * takes over its lock ends its terminal by name, stops its Chrome only when the pid is still that
 * Chrome, and purges its traces by its session id. Real processes stand for Chrome and the
 * session; hc and `claude purge` are recorded, never run, and the Claude home is a scratch one.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-10-call-test-loop.md
 * @see https://man.freebsd.org/cgi/man.cgi?query=pgrep (BSD pgrep, as on macOS: `-l` with `-f`)
 * @see https://man7.org/linux/man-pages/man1/pgrep.1.html (procps-ng pgrep: `-l` is the name, `-a` the command line)
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { BRIDGE_HOME_PREFIX } from "../../e2e/harness/bridge-home.js";
import { waitForExit, type ClaudeHome } from "../../e2e/harness/claude-traces.js";
import { cleanUpDeadRun, ManifestWriter, MANIFEST_FILE, readManifests, type CleanupDeps, type RunManifest } from "../../e2e/harness/run-manifest.js";
import { isRunning, pgrepFullCommandArgs, processGroupMembers } from "../../e2e/harness/system.js";
import { removeScratchDirs, scratchDir } from "./scratch-dirs.js";

afterAll(removeScratchDirs);

const SESSION = "11111111-2222-4333-8444-555555555555";

/** Where the tests' bridge homes are made, standing in for `/tmp`. */
const HOME_PARENT = scratchDir("agentvox-e2e-homes-");


const started: number[] = [];
afterEach(() => {
  for (const pid of started.splice(0)) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
});

/**
 * How long a test waits for a process it expects gone. It stays under vitest's 5 s test timeout so
 * a process that never exits fails as that assertion, after the test's other assertions have said
 * what clean-up did, rather than as a bare timeout.
 */
const EXIT_WAIT_MS = 4000;

/** A process group leader standing for Chrome: node, with `--user-data-dir=<profileDir>` on its command line. */
function fakeChrome(profileDir: string): number {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", `--user-data-dir=${profileDir}`], { detached: true, stdio: "ignore" });
  child.unref();
  return track(child);
}

function track(child: ChildProcess): number {
  if (child.pid === undefined) throw new Error("could not start a stand-in process");
  started.push(child.pid);
  return child.pid;
}

/** A scratch Claude home holding the dead run's session traces. */
function homeWithTraces(sessionCwd: string): ClaudeHome {
  const root = scratchDir("agentvox-e2e-home-");
  const home: ClaudeHome = { configFile: join(root, ".claude.json"), dir: join(root, ".claude") };
  mkdirSync(join(home.dir, "session-env", SESSION), { recursive: true });
  mkdirSync(join(home.dir, "sessions"), { recursive: true });
  writeFileSync(join(home.dir, "sessions", "4242.json"), JSON.stringify({ pid: 4242, sessionId: SESSION }));
  writeFileSync(home.configFile, JSON.stringify({ projects: { [sessionCwd]: { lastSessionId: SESSION } } }));
  return home;
}

/** Real processes and signals; hc and purge recorded, purge removing the entry as `claude purge` would. */
function deps(home: ClaudeHome, calls: string[]): CleanupDeps {
  return {
    home,
    bridgeHomeParent: HOME_PARENT,
    groupMembers: processGroupMembers,
    isRunning,
    signal: (pid, signal) => {
      calls.push(`signal ${String(pid)} ${signal}`);
      try {
        process.kill(pid, signal);
      } catch {
        // Already gone.
      }
    },
    waitForExit,
    hcKill: (name) => {
      calls.push(`hc kill ${name}`);
      return Promise.resolve();
    },
    hcRm: (name) => {
      calls.push(`hc rm ${name}`);
      return Promise.resolve();
    },
    purge: (dir) => {
      calls.push(`claude purge ${dir}`);
      writeFileSync(home.configFile, JSON.stringify({ projects: {} }));
      return Promise.resolve("");
    },
  };
}

/**
 * A dead run's directories and manifest. Its bridge home exists only when `withBridgeHome` says
 * so; otherwise the manifest names one that was never made, which cleanup passes over silently.
 */
function deadRun(withBridgeHome = false): { runDir: string; sessionCwd: string; profileDir: string; bridgeHome: string; writer: ManifestWriter } {
  const runsDir = scratchDir("agentvox-e2e-run-");
  const runDir = join(runsDir, "agentvox-e2e-what-branch-cli-AbC");
  mkdirSync(join(runDir, "session"), { recursive: true });
  const sessionCwd = join(runDir, "session");
  // Made as `makeBridgeHome` makes one, under the tests' parent (too long a path for a real socket).
  const bridgeHome = withBridgeHome ? mkdtempSync(join(HOME_PARENT, BRIDGE_HOME_PREFIX)) : join(HOME_PARENT, `${BRIDGE_HOME_PREFIX}never-made`);
  if (withBridgeHome) mkdirSync(join(bridgeHome, ".agentvox", "run"), { recursive: true });
  const writer = new ManifestWriter({ runnerPid: 99_999, scenario: "what-branch-cli", runDir, sessionCwd, bridgeHome });
  return { runDir, sessionCwd, profileDir: join(runDir, "chrome"), bridgeHome, writer };
}

describe("a run's manifest", () => {
  it("is written before anything starts and records each thing as it starts", () => {
    const { runDir, writer } = deadRun();
    const read = (): RunManifest => JSON.parse(readFileSync(join(runDir, MANIFEST_FILE), "utf8")) as RunManifest;
    expect(read()).toMatchObject({ scenario: "what-branch-cli", terminal: null, session: null, chrome: null });
    writer.update({ terminal: { name: "vox-e2e-11111111", id: null }, session: { id: SESSION, pid: null } });
    writer.update({ chrome: { pid: 123, executable: "/chrome", profileDir: join(runDir, "chrome") } });
    expect(read()).toMatchObject({ terminal: { name: "vox-e2e-11111111" }, session: { id: SESSION }, chrome: { pid: 123 } });
    expect(readManifests(join(runDir, ".."))).toEqual([read()]);
  });

  it("reads as none from a runs directory that is gone or holds none", () => {
    expect(readManifests("/nonexistent/agentvox-e2e-run-x")).toEqual([]);
    expect(readManifests(scratchDir("agentvox-e2e-run-"))).toEqual([]);
  });
});

describe("a process group's members", () => {
  // Bug: on Linux, `pgrep -lf` prints only each process's name, so clean-up never saw a Chrome's
  // profile, took the run's own Chrome for another program and left it running.
  it("are listed with their full command lines on this platform, profile included", async () => {
    const profileDir = join(scratchDir("agentvox-e2e-group-"), "chrome");
    const leader = fakeChrome(profileDir);
    const rows = await processGroupMembers(leader);
    expect(rows).toEqual([{ pid: leader, command: `${process.execPath} -e setInterval(() => {}, 1000) -- --user-data-dir=${profileDir}` }]);
  });

  it("are asked of pgrep with the options each pgrep prints full command lines for", () => {
    // BSD: `-l` with `-f` prints the full argument list. procps-ng: `-a` does; its `-l` is the name only.
    expect(pgrepFullCommandArgs("darwin")).toEqual(["-lf"]);
    expect(pgrepFullCommandArgs("linux")).toEqual(["-a"]);
  });
});

describe("cleaning up after a run killed outright", () => {
  // Bug: a SIGKILLed run left its scratch session, its Chrome and its config traces, and the next
  // run took over its lock without a word.
  it("ends its terminal by name, stops its Chrome, removes its bridge home, purges its folder and removes what its session id names", async () => {
    const { sessionCwd, profileDir, bridgeHome, writer } = deadRun(true);
    const chrome = fakeChrome(profileDir);
    writer.update({ terminal: { name: "vox-e2e-11111111", id: "t2df" }, session: { id: SESSION, pid: null }, chrome: { pid: chrome, executable: process.execPath, profileDir } });
    const home = homeWithTraces(sessionCwd);
    const calls: string[] = [];
    const did = await cleanUpDeadRun(writer.manifest, deps(home, calls));
    expect(calls).toEqual(expect.arrayContaining(["hc kill vox-e2e-11111111", "hc rm vox-e2e-11111111", `signal -${String(chrome)} SIGTERM`, `claude purge ${sessionCwd}`]));
    expect(calls.indexOf("hc kill vox-e2e-11111111")).toBeLessThan(calls.indexOf(`claude purge ${sessionCwd}`));
    expect(existsSync(join(home.dir, "session-env", SESSION))).toBe(false);
    expect(existsSync(join(home.dir, "sessions", "4242.json"))).toBe(false);
    expect(did).toEqual([
      "ended and removed its terminal vox-e2e-11111111",
      `stopped its Chrome (process group ${String(chrome)}, profile ${profileDir})`,
      `removed its bridge home ${bridgeHome}`,
      `purged ${sessionCwd} with claude purge`,
      `removed by its session id: ~/.claude/session-env/${SESSION}, ~/.claude/sessions/4242.json`,
      "no trace of it remains in the user's Claude Code config",
    ]);
    expect(existsSync(bridgeHome)).toBe(false);
    expect(await waitForExit(chrome, EXIT_WAIT_MS)).toBe(true);
  });

  // A damaged or planted manifest may name any directory as the bridge home.
  it("removes nothing a manifest names as its bridge home unless it is one", async () => {
    const { runDir, sessionCwd } = deadRun();
    const notAHome = scratchDir("agentvox-e2e-precious-");
    const writer = new ManifestWriter({ runnerPid: 99_999, scenario: "what-branch-cli", runDir, sessionCwd, bridgeHome: notAHome });
    const did = await cleanUpDeadRun(writer.manifest, deps(homeWithTraces(sessionCwd), []));
    expect(existsSync(notAHome)).toBe(true);
    expect(did.some((line) => line.includes("bridge home"))).toBe(false);
  });

  // A pid can be reused: the recorded Chrome pid may now be another program's.
  it("leaves a process alone whose pid the manifest names but which is not that run's Chrome", async () => {
    const { sessionCwd, profileDir, writer } = deadRun();
    const other = fakeChrome(join(profileDir, "..", "someone-elses-profile"));
    writer.update({ chrome: { pid: other, executable: process.execPath, profileDir } });
    const calls: string[] = [];
    const did = await cleanUpDeadRun(writer.manifest, deps(homeWithTraces(sessionCwd), calls));
    expect(isRunning(other)).toBe(true);
    expect(calls.filter((c) => c.startsWith("signal"))).toEqual([]);
    expect(did).toEqual([`left pid ${String(other)} alone: it is no longer that run's Chrome (another program reused the pid)`]);
  });

  it("leaves a live pid alone that leads no process group, as a reused pid in another group does", async () => {
    const { sessionCwd, profileDir, writer } = deadRun();
    // Not detached: it joins the test's own group, so no group bears its pid.
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", `--user-data-dir=${profileDir}`], { stdio: "ignore" });
    const pid = child.pid ?? 0;
    try {
      writer.update({ chrome: { pid, executable: process.execPath, profileDir } });
      const calls: string[] = [];
      const did = await cleanUpDeadRun(writer.manifest, deps(homeWithTraces(sessionCwd), calls));
      expect(isRunning(pid)).toBe(true);
      expect(calls.filter((c) => c.startsWith("signal"))).toEqual([]);
      expect(did).toEqual([`left pid ${String(pid)} alone: it is no longer that run's Chrome (another program reused the pid)`]);
    } finally {
      child.kill("SIGKILL");
    }
  });

  it("does not take a program with that profile but another executable for its Chrome", async () => {
    const { sessionCwd, profileDir, writer } = deadRun();
    const other = fakeChrome(profileDir);
    writer.update({ chrome: { pid: other, executable: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", profileDir } });
    const calls: string[] = [];
    await cleanUpDeadRun(writer.manifest, deps(homeWithTraces(sessionCwd), calls));
    expect(isRunning(other)).toBe(true);
    expect(calls.filter((c) => c.startsWith("signal"))).toEqual([]);
  });

  it("kills, one by one, the helpers a gone Chrome leader left in its group, and only those with its profile", async () => {
    const { sessionCwd, profileDir, writer } = deadRun();
    // A leader that starts a helper in its own group, with the profile on its command line, then exits.
    const script = `const { spawn } = require("node:child_process"); const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", "--user-data-dir=${profileDir}"], { stdio: "ignore" }); console.log(c.pid); process.exit(0);`;
    const leaderChild = spawn(process.execPath, ["-e", script], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    const leader = track(leaderChild);
    const helper = await new Promise<number>((resolve) => {
      leaderChild.stdout.once("data", (d: Buffer) => {
        resolve(Number(d.toString().trim()));
      });
    });
    expect(await waitForExit(leader, EXIT_WAIT_MS)).toBe(true);
    expect(isRunning(helper)).toBe(true);
    writer.update({ chrome: { pid: leader, executable: process.execPath, profileDir } });
    const calls: string[] = [];
    const did = await cleanUpDeadRun(writer.manifest, deps(homeWithTraces(sessionCwd), calls));
    expect(calls).toEqual([`signal ${String(helper)} SIGKILL`]);
    expect(did[0]).toContain(`killed 1 of its helpers by pid (${String(helper)})`);
    expect(await waitForExit(helper, EXIT_WAIT_MS)).toBe(true);
  });

  it("says Chrome had already exited when nothing of it is left", async () => {
    const { sessionCwd, profileDir, writer } = deadRun();
    const gone = fakeChrome(profileDir);
    process.kill(-gone, "SIGKILL");
    await waitForExit(gone, 5000);
    writer.update({ chrome: { pid: gone, executable: process.execPath, profileDir } });
    expect(await cleanUpDeadRun(writer.manifest, deps(homeWithTraces(sessionCwd), []))).toEqual([`its Chrome (pid ${String(gone)}) had already exited`]);
  });

  it("does not purge while the dead run's session still runs, since it would write its entry again", async () => {
    const { sessionCwd, profileDir, writer } = deadRun();
    const session = fakeChrome(join(profileDir, "not-chrome"));
    writer.update({ session: { id: SESSION, pid: session } });
    const calls: string[] = [];
    const home = homeWithTraces(sessionCwd);
    const slow: CleanupDeps = { ...deps(home, calls), waitForExit: () => Promise.resolve(false) };
    const did = await cleanUpDeadRun(writer.manifest, slow);
    expect(calls).toEqual([]);
    expect(existsSync(join(home.dir, "session-env", SESSION))).toBe(true);
    expect(did).toEqual([`its scratch session (pid ${String(session)}) is still running`, expect.stringContaining(`did not purge ${sessionCwd}`) as unknown]);
  });

  it("reports a step that failed and still runs the rest", async () => {
    const { sessionCwd, writer } = deadRun();
    writer.update({ terminal: { name: "vox-e2e-11111111", id: null }, session: { id: SESSION, pid: null } });
    const calls: string[] = [];
    const home = homeWithTraces(sessionCwd);
    const failing: CleanupDeps = { ...deps(home, calls), hcKill: () => Promise.reject(new Error("hc is not running")) };
    const did = await cleanUpDeadRun(writer.manifest, failing);
    expect(did[0]).toBe("end its terminal: failed: hc is not running");
    expect(calls).toContain(`claude purge ${sessionCwd}`);
  });
});
