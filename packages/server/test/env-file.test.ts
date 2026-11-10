/**
 * Tests for the bridge's settings file, `~/.agentvox/.env`: it is read, never merged into
 * `process.env`; only the settings the bridge needs are taken from it, so a variable such as
 * `OPENAI_BASE_URL`, `NODE_OPTIONS` or `AWS_ENDPOINT_URL` in the file changes nothing; the shell's
 * values win over the file's; a file other users can read is narrowed to the owner; and a project's
 * `.env` is never a source, only something `doctor` can point out.
 *
 * @see https://nodejs.org/api/util.html#utilparseenvcontent
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ENV_FILE_SETTINGS,
  ignoredProjectEnvFiles,
  readUserEnvFile,
  rereadVoiceSettings,
  resolveSettings,
  userEnvFilePath,
} from "../src/env-file.js";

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
        "VOX_USER_NAME=Ada\nVOX_LOG_TRANSCRIPT=off\nVOX_EVENTS_DIR=/somewhere/events\n",
    );
    const read = readUserEnvFile(file);
    expect(read.file).toBe(file);
    expect(read.values).toEqual({
      OPENAI_API_KEY: "sk-file",
      OPENAI_PROJECT_ID: "proj-file",
      VOX_MAILBOX_BUCKET: "my-bucket",
      AWS_REGION: "us-west-2",
      VOX_USER_NAME: "Ada",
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
        "VOX_EVENTS_DIR",
        "VOX_LOG_TRANSCRIPT",
        "VOX_MAILBOX_BUCKET",
        "VOX_USER_NAME",
      ].sort(),
    );
  });

  it("reports no file, and no values, when there is none", () => {
    expect(readUserEnvFile(join(root, "missing", ".env"))).toEqual({
      file: null,
      values: {},
      tightened: false,
    });
  });

  // Regression: the file holds the OpenAI key but was created with the umask's default (0644).
  it("narrows a file other users can read to the owner and says it did", () => {
    const file = settingsFile("OPENAI_API_KEY=sk-file\n", 0o644);
    const read = readUserEnvFile(file);
    expect(read.tightened).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(read.values).toEqual({ OPENAI_API_KEY: "sk-file" });
  });

  it("leaves an owner-only file as it is", () => {
    const file = settingsFile("OPENAI_API_KEY=sk-file\n", 0o600);
    expect(readUserEnvFile(file).tightened).toBe(false);
    expect(statSync(file).mode & 0o777).toBe(0o600);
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
});
