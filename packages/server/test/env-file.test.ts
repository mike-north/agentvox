/**
 * Tests for the bridge's settings file, `~/.agentvox/.env`: it is read, never merged into
 * `process.env`; only the settings the bridge needs are taken from it, so a variable such as
 * `OPENAI_BASE_URL`, `NODE_OPTIONS` or `AWS_ENDPOINT_URL` in the file changes nothing; the shell's
 * values win over the file's; the reader reports whether permissions are private, were narrowed,
 * or still allow access by others. A project's `.env` is only something `doctor` can point out.
 *
 * @see https://nodejs.org/api/util.html#utilparseenvcontent
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, fchmodSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import type * as fsModule from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { briefTerminalWorkFromEnv, standbyEnabledFromEnv } from "../src/config.js";
import {
  ENV_FILE_SETTINGS,
  ignoredProjectEnvFiles,
  readUserEnvFile,
  rereadVoiceSettings,
  resolveSettings,
  userEnvFilePath,
  userNameSetIn,
} from "../src/env-file.js";

// Use the real filesystem and allow individual tests to simulate permission failures or concurrent writes.
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof fsModule>();
  return { ...fs, fchmodSync: vi.fn(fs.fchmodSync), fstatSync: vi.fn(fs.fstatSync), lstatSync: vi.fn(fs.lstatSync) };
});

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "agentvox-env-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Writes a settings file owner-only and returns its path. */
function settingsFile(contents: string, mode = 0o600): string {
  const file = join(root, ".agentvox", ".env");
  mkdirSync(join(root, ".agentvox"), { recursive: true });
  writeFileSync(file, contents, { mode });
  chmodSync(file, mode);
  return file;
}

describe("userEnvFilePath", () => {
  it("is .agentvox/.env under the given home", () => {
    expect(userEnvFilePath("/home/ada")).toBe("/home/ada/.agentvox/.env");
  });
});

describe("readUserEnvFile", () => {
  it("returns the allowed settings and leaves process.env alone", () => {
    const before = { ...process.env };
    const file = settingsFile(
      "OPENAI_API_KEY=sk-file\nOPENAI_PROJECT_ID=proj-file\nVOX_MAILBOX_BUCKET=my-bucket\nAWS_REGION=us-west-2\n" +
        "VOX_MAILBOX_ENDPOINT=https://fake-storage.example\nVOX_MAILBOX_PROFILE=fake-profile\n" +
        "VOX_USER_NAME=Ada\nVOX_STANDBY=on\nVOX_BRIEF_TERMINAL_WORK=on\nVOX_LOG_TRANSCRIPT=off\nVOX_EVENTS_DIR=/somewhere/events\n",
    );
    const read = readUserEnvFile(file);
    expect(read.file).toBe(file);
    expect(read.values).toEqual({
      OPENAI_API_KEY: "sk-file",
      OPENAI_PROJECT_ID: "proj-file",
      VOX_MAILBOX_BUCKET: "my-bucket",
      VOX_MAILBOX_ENDPOINT: "https://fake-storage.example",
      VOX_MAILBOX_PROFILE: "fake-profile",
      AWS_REGION: "us-west-2",
      VOX_USER_NAME: "Ada",
      VOX_STANDBY: "on",
      VOX_BRIEF_TERMINAL_WORK: "on",
      VOX_LOG_TRANSCRIPT: "off",
      VOX_EVENTS_DIR: "/somewhere/events",
    });
    expect(process.env).toEqual(before);
  });

  // Regression: a `.env` was merged wholesale, so OPENAI_BASE_URL redirected the key and audio,
  // and NODE_OPTIONS / AWS_ENDPOINT_URL reached the bridge and its children.
  it("ignores every variable the bridge does not need", () => {
    const file = settingsFile(
      "OPENAI_BASE_URL=http://127.0.0.1:1/v1\nNODE_OPTIONS=--require /x.js\nAWS_ENDPOINT_URL=http://127.0.0.1:2\n" +
        "LD_PRELOAD=/x.so\nDYLD_INSERT_LIBRARIES=/x.dylib\nAWS_PROFILE=p\nVOX_PORT=1\nOPENAI_API_KEY=sk-file\n",
    );
    expect(readUserEnvFile(file).values).toEqual({ OPENAI_API_KEY: "sk-file" });
  });

  it("lists the settings it reads", () => {
    expect([...ENV_FILE_SETTINGS].sort()).toEqual(
      [
        "AWS_REGION",
        "OPENAI_API_KEY",
        "OPENAI_PROJECT_ID",
        "VOX_BRIEF_TERMINAL_WORK",
        "VOX_EVENTS_DIR",
        "VOX_LOG_TRANSCRIPT",
        "VOX_MAILBOX_BUCKET",
        "VOX_MAILBOX_ENDPOINT",
        "VOX_MAILBOX_PROFILE",
        "VOX_PHONE_REJOIN_MINUTES",
        "VOX_STANDBY",
        "VOX_USER_NAME",
      ].sort(),
    );
  });

  it("enables standby only for an explicit on and lets the shell override it", () => {
    const file = readUserEnvFile(settingsFile("VOX_STANDBY=on\n")).values;
    expect(standbyEnabledFromEnv(resolveSettings({}, file))).toBe(true);
    expect(standbyEnabledFromEnv(resolveSettings({ VOX_STANDBY: "off" }, file))).toBe(false);
    expect(standbyEnabledFromEnv(resolveSettings({ VOX_STANDBY: "unknown" }, file))).toBe(false);
    expect(standbyEnabledFromEnv({})).toBe(false);
  });

  it("briefs terminal work only for an explicit on and lets the shell override it", () => {
    const file = readUserEnvFile(settingsFile("VOX_BRIEF_TERMINAL_WORK=on\n")).values;
    expect(briefTerminalWorkFromEnv(resolveSettings({}, file))).toBe(true);
    for (const value of ["off", "ON", "true", "1", ""]) {
      expect(briefTerminalWorkFromEnv(resolveSettings({ VOX_BRIEF_TERMINAL_WORK: value }, file))).toBe(false);
    }
    expect(briefTerminalWorkFromEnv({})).toBe(false);
  });

  it("reports no file, and no values, when there is none", () => {
    expect(readUserEnvFile(join(root, "missing", ".env"))).toEqual({
      file: null,
      values: {},
      permissions: null,
    });
  });

  // Regression: the file holds the OpenAI key but was created with the umask's default (0644).
  it("narrows a file other users can read to the owner and says it did", () => {
    const file = settingsFile("OPENAI_API_KEY=sk-file\n", 0o644);
    const read = readUserEnvFile(file);
    expect(read.permissions).toBe("tightened");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(read.values).toEqual({ OPENAI_API_KEY: "sk-file" });
  });

  it("leaves an owner-only file as it is", () => {
    const file = settingsFile("OPENAI_API_KEY=sk-file\n", 0o600);
    expect(readUserEnvFile(file).permissions).toBe("private");
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it.each([
    { mode: 0o600, permissions: "private" },
    { mode: 0o644, permissions: "exposed" },
  ])("reads linked settings and reports the target as $permissions without changing its mode", ({ mode, permissions }) => {
    const target = settingsFile("OPENAI_API_KEY=sk-file\n", mode);
    const link = join(root, "linked.env");
    symlinkSync(target, link);

    expect(readUserEnvFile(link)).toEqual({ file: link, values: { OPENAI_API_KEY: "sk-file" }, permissions });
    expect(statSync(target).mode & 0o777).toBe(mode);
  });

  it("loads the same mailbox settings before and after narrowing a writable file", () => {
    const values = {
      VOX_MAILBOX_BUCKET: "file-bucket",
      VOX_MAILBOX_ENDPOINT: "https://file.example",
      VOX_MAILBOX_PROFILE: "file-profile",
    };
    const file = settingsFile(Object.entries(values).map(([name, value]) => `${name}=${value}`).join("\n"), 0o664);

    expect(readUserEnvFile(file, "diagnose")).toEqual({ file, values, permissions: null });
    expect(statSync(file).mode & 0o777).toBe(0o664);
    expect(readUserEnvFile(file)).toEqual({ file, values, permissions: "tightened" });
    expect(readUserEnvFile(file)).toEqual({ file, values, permissions: "private" });
  });

  it("reports settings as still exposed when the permission change fails", () => {
    const file = settingsFile("OPENAI_API_KEY=sk-file\n", 0o644);
    vi.mocked(fchmodSync).withImplementation(() => {
      throw new Error("read-only file system");
    }, () => {
      expect(readUserEnvFile(file)).toEqual({ file, values: { OPENAI_API_KEY: "sk-file" }, permissions: "exposed" });
    });
    expect(statSync(file).mode & 0o777).toBe(0o644);
  });
});

describe("resolveSettings", () => {
  it("takes the shell's value over the file's, and the file's where the shell set nothing", () => {
    expect(
      resolveSettings(
        { OPENAI_API_KEY: "sk-shell", PATH: "/bin" },
        { OPENAI_API_KEY: "sk-file", OPENAI_PROJECT_ID: "proj-file" },
      ),
    ).toEqual({ OPENAI_API_KEY: "sk-shell", OPENAI_PROJECT_ID: "proj-file" });
  });

  it("carries only the allowed settings from the shell", () => {
    expect(
      resolveSettings(
        { NODE_OPTIONS: "--x", OPENAI_BASE_URL: "http://x", AWS_REGION: "eu-west-1" },
        {},
      ),
    ).toEqual({
      AWS_REGION: "eu-west-1",
    });
  });
});

describe("rereadVoiceSettings", () => {
  it("reads the file as it is now, so a key added after start-up is found", () => {
    const file = settingsFile("OPENAI_PROJECT_ID=proj-file\n");
    expect(rereadVoiceSettings({}, file)).toEqual({
      openaiApiKey: null,
      openaiProjectId: "proj-file",
    });
    writeFileSync(file, "OPENAI_PROJECT_ID=proj-file\nOPENAI_API_KEY=sk-file\n");
    expect(rereadVoiceSettings({}, file)).toEqual({
      openaiApiKey: "sk-file",
      openaiProjectId: "proj-file",
    });
  });

  it("keeps what the shell set over the file", () => {
    const file = settingsFile("OPENAI_API_KEY=sk-file\nOPENAI_PROJECT_ID=proj-file\n");
    expect(rereadVoiceSettings({ OPENAI_API_KEY: "sk-shell" }, file)).toEqual({
      openaiApiKey: "sk-shell",
      openaiProjectId: "proj-file",
    });
  });

  it("finds nothing when there is no file, and leaves process.env alone", () => {
    expect(rereadVoiceSettings({}, join(root, "none", ".env"))).toEqual({
      openaiApiKey: null,
      openaiProjectId: null,
    });
    expect(process.env["OPENAI_API_KEY"]).toBeUndefined();
  });

  // Regression: opening a settings FIFO for a blocking read stopped both bridge startup and the
  // live settings reread. A child turns that hang into a bounded test failure.
  describe.each(["fifo", "symlink-to-fifo"])("when the settings path is a %s", (kind) => {
    it.each([
      { reader: "readUserEnvFile", args: "", expected: { file: null, values: {}, permissions: null } },
      { reader: "rereadVoiceSettings", args: "{}, ", expected: { openaiApiKey: null, openaiProjectId: null } },
    ])("$reader returns promptly", ({ reader, args, expected }) => {
      const fifo = join(root, "settings-pipe");
      execFileSync("mkfifo", [fifo]);
      const file = kind === "fifo" ? fifo : join(root, "settings-link.env");
      if (kind === "symlink-to-fifo") symlinkSync(fifo, file);
      const module = fileURLToPath(new URL("../src/env-file.ts", import.meta.url));
      const script =
        `import { ${reader} } from ${JSON.stringify(module)};\n` +
        `console.log(JSON.stringify(${reader}(${args}${JSON.stringify(file)})));`;
      const run = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        timeout: 8_000,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      expect(run.error).toBeUndefined();
      expect(run.status).toBe(0);
      expect(JSON.parse(run.stdout.trim())).toEqual(expected);
    }, 15_000);
  });
});

describe("ignoredProjectEnvFiles", () => {
  it("names a project .env that holds Agent Vox settings, by file and setting name only", () => {
    const project = join(root, "project");
    mkdirSync(project, { recursive: true });
    writeFileSync(
      join(project, ".env"),
      "OPENAI_API_KEY=sk-super-secret\nDATABASE_URL=postgres://x\nAWS_REGION=eu-west-1\n",
    );
    const found = ignoredProjectEnvFiles(project, join(root, ".agentvox", ".env"));
    expect(found).toEqual([
      { file: join(project, ".env"), names: ["OPENAI_API_KEY", "AWS_REGION"] },
    ]);
    expect(JSON.stringify(found)).not.toContain("sk-super-secret");
  });

  it("looks in parent directories too", () => {
    const project = join(root, "project");
    const nested = join(project, "a", "b");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(project, ".env"), "OPENAI_PROJECT_ID=proj\n");
    expect(ignoredProjectEnvFiles(nested, join(root, ".agentvox", ".env"))).toEqual([
      { file: join(project, ".env"), names: ["OPENAI_PROJECT_ID"] },
    ]);
  });

  it("says nothing about a .env with no Agent Vox settings, or none at all", () => {
    const project = join(root, "project");
    mkdirSync(project, { recursive: true });
    expect(ignoredProjectEnvFiles(project, join(root, ".agentvox", ".env"))).toEqual([]);
    writeFileSync(join(project, ".env"), "DATABASE_URL=postgres://x\n");
    expect(ignoredProjectEnvFiles(project, join(root, ".agentvox", ".env"))).toEqual([]);
  });

  it("does not count the user's own settings file as a project file", () => {
    const own = settingsFile("OPENAI_API_KEY=sk-file\n");
    expect(ignoredProjectEnvFiles(join(root, ".agentvox"), own)).toEqual([]);
  });

  it("matches names by line, so a commented or longer name is not a setting", () => {
    const project = join(root, "project");
    mkdirSync(project, { recursive: true });
    writeFileSync(
      join(project, ".env"),
      "# OPENAI_API_KEY=commented\nMY_OPENAI_API_KEY=other\nexport OPENAI_PROJECT_ID = proj\n  AWS_REGION=eu-west-1\n",
    );
    expect(ignoredProjectEnvFiles(project, join(root, ".agentvox", ".env"))).toEqual([
      { file: join(project, ".env"), names: ["OPENAI_PROJECT_ID", "AWS_REGION"] },
    ]);
  });

  // A `.env` that is a symlink is not followed: the scan is only a hint, and a link can name
  // anything on the machine.
  it("does not follow a symlinked .env", () => {
    const project = join(root, "project");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(root, "real.env"), "OPENAI_API_KEY=x\n");
    symlinkSync(join(root, "real.env"), join(project, ".env"));
    expect(ignoredProjectEnvFiles(project, join(root, ".agentvox", ".env"))).toEqual([]);
  });

  it("skips a .env larger than a settings file can be", () => {
    const project = join(root, "project");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, ".env"), `OPENAI_API_KEY=x\n${"A=b\n".repeat(40_000)}`);
    expect(ignoredProjectEnvFiles(project, join(root, ".agentvox", ".env"))).toEqual([]);
  });

  it("skips a project .env that grows past the scan limit after the size check", () => {
    const project = join(root, "project");
    mkdirSync(project);
    const file = join(project, ".env");
    writeFileSync(file, "OPENAI_API_KEY=fake\n");
    const before = statSync(file);
    const grow = () => {
      writeFileSync(file, `OPENAI_API_KEY=fake\n${"A=b\n".repeat(40_000)}`);
      return before;
    };
    vi.mocked(lstatSync).mockImplementationOnce(grow);
    vi.mocked(fstatSync).mockImplementationOnce(grow);
    try {
      expect(ignoredProjectEnvFiles(project, join(root, ".agentvox", ".env"))).toEqual([]);
      expect(statSync(file).size).toBeGreaterThan(before.size);
    } finally {
      vi.mocked(lstatSync).mockReset();
      vi.mocked(fstatSync).mockReset();
    }
  });

  // Regression: a repository can commit `.env` as a symlink to a pipe or device. Reading it
  // blocked the whole process (inside the MCP server, its protocol stream) until it was written to.
  // The scan runs in a child so a regression fails after the timeout instead of hanging the suite.
  it.each(["fifo", "symlink-to-fifo"])("returns promptly for a .env that is a %s", (kind) => {
    const project = join(root, "project");
    mkdirSync(project, { recursive: true });
    if (kind === "fifo") {
      execFileSync("mkfifo", [join(project, ".env")]);
    } else {
      execFileSync("mkfifo", [join(root, "pipe")]);
      symlinkSync(join(root, "pipe"), join(project, ".env"));
    }
    const module = fileURLToPath(new URL("../src/env-file.ts", import.meta.url));
    const script = `import { ignoredProjectEnvFiles } from ${JSON.stringify(module)};\nconsole.log(JSON.stringify(ignoredProjectEnvFiles(${JSON.stringify(project)}, "/none")));`;
    const run = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      timeout: 8_000,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(run.error).toBeUndefined();
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout.trim())).toEqual([]);
  }, 15_000);
});

describe("userNameSetIn", () => {
  it("reads only VOX_USER_NAME, as loading the file would, the last setting winning", () => {
    const file = settingsFile('OPENAI_API_KEY=sk-fake\nexport VOX_USER_NAME="Ada [dev]"\n# VOX_USER_NAME=Old\nVOX_USER_NAME=\'Grace\'\n');
    expect(userNameSetIn(file)).toBe("Grace");
    expect(userNameSetIn(settingsFile('export VOX_USER_NAME="Ada [dev]"\n'))).toBe("Ada [dev]");
  });

  it("is undefined when the file sets no name, or does not exist", () => {
    expect(userNameSetIn(settingsFile("OPENAI_API_KEY=sk-fake\n# VOX_USER_NAME=Ada\n"))).toBeUndefined();
    expect(userNameSetIn(join(root, "absent.env"))).toBeUndefined();
  });

  it("leaves a file other users can read exactly as it was", () => {
    // readUserEnvFile narrows such a file; a diagnostic must not.
    const file = settingsFile("VOX_USER_NAME=Ada\n", 0o644);
    expect(userNameSetIn(file)).toBe("Ada");
    expect(statSync(file).mode & 0o777).toBe(0o644);
  });

  it("reads the name the way vox start does: whole-file parsing, through a symlinked settings file", () => {
    // Regression: doctor once matched VOX_USER_NAME lines alone and refused a symlink, so it could
    // stay silent about a name vox start read and refused (a dotfiles manager links this file).
    const target = join(root, "dotfiles.env");
    writeFileSync(target, 'VOX_USER_NAME="Ada [dev]"\n');
    const link = join(root, "link.env");
    symlinkSync(target, link);
    /** What doctor sees in `file` equals what loading it gives vox start, and is `name`. */
    const agrees = (file: string, name: string | undefined): void => {
      const seen = userNameSetIn(file);
      expect(seen).toBe(name);
      expect(seen).toBe(readUserEnvFile(file).values.VOX_USER_NAME);
    };
    agrees(link, "Ada [dev]");
    // A multi-line quoted value is the whole value, line break included.
    agrees(settingsFile('VOX_USER_NAME="Ada\n[dev]"\n'), "Ada\n[dev]");
    // A line inside another key's multi-line value sets nothing.
    agrees(settingsFile('NOTE="first line\nVOX_USER_NAME=Ada [dev]\nlast line"\n'), undefined);
  });

  it("never opens a pipe behind a link, and skips an oversized file", () => {
    const fifo = join(root, "pipe");
    execFileSync("mkfifo", [fifo]);
    const link = join(root, "pipe-link.env");
    symlinkSync(fifo, link);
    // A read that opened the pipe would block here with no writer.
    expect(userNameSetIn(link)).toBeUndefined();
    expect(userNameSetIn(fifo)).toBeUndefined();
    const big = join(root, "big.env");
    writeFileSync(big, `VOX_USER_NAME=Ada\n${"#".repeat(64 * 1024)}\n`);
    expect(userNameSetIn(big)).toBeUndefined();
  });
});
