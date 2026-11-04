/**
 * Tests for the bridge's `.env` loading: the file is read even when the OpenAI pair is already in
 * the shell (so the mailbox variables documented beside it still arrive), and it never overrides
 * a variable the shell set. Reading the voice settings again follows the same rule against the
 * file as it is now.
 *
 * @see https://nodejs.org/api/process.html#processloadenvfilepath
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dotEnvCandidates, loadDotEnv, rereadVoiceSettings } from "../src/env-file.js";

const VARS = ["OPENAI_API_KEY", "OPENAI_PROJECT_ID", "VOX_MAILBOX_BUCKET", "AWS_REGION"] as const;

let root: string;
let saved: Partial<Record<(typeof VARS)[number], string>>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "agentvox-env-"));
  saved = {};
  for (const name of VARS) {
    const value = process.env[name];
    if (value !== undefined) saved[name] = value;
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- restoring the real environment
    delete process.env[name];
  }
});

afterEach(() => {
  for (const name of VARS) {
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- restoring the real environment
    delete process.env[name];
    const value = saved[name];
    if (value !== undefined) process.env[name] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

/** A project directory with a `.env`, and a separate (empty) package root so no real file is found. */
function project(contents: string): { cwd: string; packageRoot: string } {
  const cwd = join(root, "project");
  const packageRoot = join(root, "pkg", "a", "b");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(packageRoot, { recursive: true });
  writeFileSync(join(cwd, ".env"), contents);
  return { cwd, packageRoot };
}

describe("loadDotEnv", () => {
  // Regression: loading stopped early when the OpenAI pair was already exported, so a mailbox
  // bucket set in `.env` (as the README says to) was silently ignored and remote links were off.
  it("reads the mailbox variables from .env when the OpenAI pair is already in the shell", () => {
    process.env["OPENAI_API_KEY"] = "sk-shell";
    process.env["OPENAI_PROJECT_ID"] = "proj-shell";
    const { cwd, packageRoot } = project(
      "OPENAI_API_KEY=sk-file\nOPENAI_PROJECT_ID=proj-file\nVOX_MAILBOX_BUCKET=my-bucket\nAWS_REGION=us-west-2\n",
    );
    expect(loadDotEnv(cwd, packageRoot)).toBe(join(cwd, ".env"));
    expect(process.env["VOX_MAILBOX_BUCKET"]).toBe("my-bucket");
    expect(process.env["AWS_REGION"]).toBe("us-west-2");
    // The shell's values win; the file only fills gaps.
    expect(process.env["OPENAI_API_KEY"]).toBe("sk-shell");
    expect(process.env["OPENAI_PROJECT_ID"]).toBe("proj-shell");
  });

  it("finds a .env in a parent of the working directory", () => {
    const { cwd, packageRoot } = project("AWS_REGION=eu-west-1\n");
    const nested = join(cwd, "sub", "dir");
    mkdirSync(nested, { recursive: true });
    expect(loadDotEnv(nested, packageRoot)).toBe(join(cwd, ".env"));
    expect(process.env["AWS_REGION"]).toBe("eu-west-1");
  });

  it("returns null when no candidate exists", () => {
    const empty = join(root, "empty", "x", "y", "z", "w", "v", "u");
    mkdirSync(empty, { recursive: true });
    expect(loadDotEnv(empty, join(root, "pkg", "a", "b"))).toBeNull();
  });
});

describe("dotEnvCandidates", () => {
  it("walks up from cwd, then tries the package root and the repository root", () => {
    expect(dotEnvCandidates("/a/b", "/repo/packages/server")).toEqual([
      "/a/b/.env",
      "/a/.env",
      "/.env",
      "/repo/packages/server/.env",
      "/repo/.env",
    ]);
  });
});

describe("rereadVoiceSettings", () => {
  it("reads the file as it is now, so a key added after start-up is found", () => {
    const { cwd, packageRoot } = project("OPENAI_PROJECT_ID=proj-file\n");
    expect(rereadVoiceSettings(cwd, packageRoot, {})).toEqual({ openaiApiKey: null, openaiProjectId: "proj-file" });
    writeFileSync(join(cwd, ".env"), "OPENAI_PROJECT_ID=proj-file\nOPENAI_API_KEY=sk-file\n");
    expect(rereadVoiceSettings(cwd, packageRoot, {})).toEqual({ openaiApiKey: "sk-file", openaiProjectId: "proj-file" });
  });

  it("keeps what the shell set over the file, as loading does", () => {
    const { cwd, packageRoot } = project("OPENAI_API_KEY=sk-file\nOPENAI_PROJECT_ID=proj-file\n");
    expect(rereadVoiceSettings(cwd, packageRoot, { OPENAI_API_KEY: "sk-shell" })).toEqual({
      openaiApiKey: "sk-shell",
      openaiProjectId: "proj-file",
    });
  });

  it("finds nothing when no .env exists, and leaves process.env alone", () => {
    const cwd = join(root, "empty");
    const packageRoot = join(root, "pkg", "a", "b");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(packageRoot, { recursive: true });
    expect(rereadVoiceSettings(cwd, packageRoot, {})).toEqual({ openaiApiKey: null, openaiProjectId: null });
    const { cwd: withFile } = project("OPENAI_API_KEY=sk-file\n");
    rereadVoiceSettings(withFile, packageRoot, {});
    expect(process.env["OPENAI_API_KEY"]).toBeUndefined();
  });
});
