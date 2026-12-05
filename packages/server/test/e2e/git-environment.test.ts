/**
 * The call harness creates a repository owned by the run even when a caller such as
 * `git bisect run` exports GIT_DIR.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { SANDBOX_WRAPPER, scratchCommand } from "../../e2e/harness/scratch-session.js";
import { exec, scratchCommitArgs } from "../../e2e/harness/system.js";
import { removeScratchDirs, scratchDir } from "./scratch-dirs.js";

afterAll(removeScratchDirs);

it("regression: scratch git commands leave the repository named by inherited GIT_DIR untouched", async () => {
  const caller = scratchDir("caller-git-");
  const session = scratchDir("session-git-");
  const gitDir = join(caller, ".git");
  const author = "Test Author <test@example.invalid>";
  const fixtureEnv = {
    PATH: process.env["PATH"],
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_COMMITTER_NAME: "Test Committer",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  const callerGit = (...args: string[]): string => execFileSync("git", args, { cwd: caller, env: fixtureEnv, encoding: "utf8" }).trim();
  callerGit("init", "--quiet", "-b", "caller");
  callerGit(...scratchCommitArgs(author));
  const config = readFileSync(join(gitDir, "config"), "utf8");
  const head = callerGit("rev-parse", "HEAD");

  vi.stubEnv("GIT_DIR", gitDir);
  vi.stubEnv("GIT_CONFIG_GLOBAL", fixtureEnv.GIT_CONFIG_GLOBAL);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", fixtureEnv.GIT_CONFIG_NOSYSTEM);
  try {
    await exec("git", ["init", "--quiet", "-b", "session"], { cwd: session });
    expect(readFileSync(join(gitDir, "config"), "utf8")).toBe(config);

    await exec("git", scratchCommitArgs(author), { cwd: session, env: { ...process.env, ...fixtureEnv } });
    expect(readFileSync(join(gitDir, "config"), "utf8")).toBe(config);
    expect(readFileSync(join(gitDir, "HEAD"), "utf8")).toBe("ref: refs/heads/caller\n");
    expect(callerGit("rev-parse", "HEAD")).toBe(head);
    await expect(exec("git", ["branch", "--show-current"], { cwd: session })).resolves.toBe("session\n");
    await expect(exec("git", ["log", "-1", "--format=%an <%ae>"], { cwd: session })).resolves.toBe(`${author}\n`);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("clears Git repository variables from commands and from the scratch terminal's environment", async () => {
  const inherited = {
    GIT_DIR: "caller",
    GIT_WORK_TREE: "caller",
    GIT_INDEX_FILE: "caller",
    GIT_PREFIX: "caller",
    GIT_COMMON_DIR: "caller",
    GIT_OBJECT_DIRECTORY: "caller",
    GIT_ALTERNATE_OBJECT_DIRECTORIES: "caller",
    GIT_CEILING_DIRECTORIES: "caller",
    GIT_AUTHOR_NAME: "Test Author",
  };
  const env = { PATH: "/usr/bin:/bin", ...inherited };
  const probe = [process.execPath, "-e", `console.log(JSON.stringify(${JSON.stringify(Object.keys(inherited))}.filter((key) => Object.hasOwn(process.env, key))))`];
  const expected = '["GIT_AUTHOR_NAME"]\n';
  await expect(exec(process.execPath, probe.slice(1), { env })).resolves.toBe(expected);

  const launch = scratchCommand({ say: "cli", port: 47123, extraPorts: [], extraSocketDirs: [], claudeArgs: [], guardHome: "/tmp/synthetic-home" });
  // Use the terminal's real environment setup, with the probe in place of the guarded session.
  const shellArgs = launch.slice(1, launch.indexOf(SANDBOX_WRAPPER) - 1);
  expect(execFileSync("/bin/sh", [...shellArgs, ...probe], { env, encoding: "utf8" })).toBe(expected);
});
