/**
 * Tests for the program that opens the companion page: it runs the platform's opener with the
 * page address, and with a scrubbed environment, so a loader hook or credential in the bridge's own
 * environment never reaches it.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openBrowser, type OpenerSpawn } from "../src/open-browser.js";

const POISON = { NODE_OPTIONS: "--max-old-space-size=100", OPENAI_API_KEY: "sk-fake-not-real", OPENAI_BASE_URL: "http://127.0.0.1:1/v1" };
let saved: Record<string, string | undefined>;
beforeEach(() => {
  saved = {};
  for (const [k, v] of Object.entries(POISON)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- restoring the real environment
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function recorder(): { calls: { file: string; args: readonly string[]; env: Record<string, string | undefined> }[]; spawn: OpenerSpawn } {
  const calls: { file: string; args: readonly string[]; env: Record<string, string | undefined> }[] = [];
  return {
    calls,
    spawn: (file, args, options) => {
      calls.push({ file, args, env: options.env });
      return true;
    },
  };
}

describe("openBrowser", () => {
  // Regression: the opener inherited the bridge's whole environment.
  it("starts the opener without loader hooks or credentials", () => {
    const { calls, spawn } = recorder();
    openBrowser("http://127.0.0.1:7331/", "darwin", spawn);
    expect(calls).toHaveLength(1);
    const env = calls[0]?.env ?? {};
    for (const name of Object.keys(POISON)) expect(env).not.toHaveProperty(name);
    expect(env["PATH"]).toBe(process.env["PATH"]);
  });

  it.each([
    ["darwin", "open", ["http://127.0.0.1:7331/"]],
    ["linux", "xdg-open", ["http://127.0.0.1:7331/"]],
    ["win32", "cmd", ["/c", "start", "", "http://127.0.0.1:7331/"]],
  ] as const)("uses the %s opener with the page address", (platform, file, args) => {
    const { calls, spawn } = recorder();
    openBrowser("http://127.0.0.1:7331/", platform, spawn);
    expect(calls[0]).toMatchObject({ file, args });
  });

  it("reports that the opener was started", () => {
    expect(openBrowser("http://127.0.0.1:47999/", "darwin", recorder().spawn)).toBe(true);
  });

  // The bug: a system that refuses to run the opener makes spawn throw at once (EPERM)
  // instead of emitting an error, which failed `vox ready` although opening is best effort.
  it("bug: an opener that cannot be started is reported, not thrown", () => {
    expect(openBrowser("http://127.0.0.1:47999/", "darwin", () => {
      throw Object.assign(new Error("spawn EPERM"), { code: "EPERM" });
    })).toBe(false);
  });

  // For these spawn does not throw: it returns a child without a pid and emits the error later.
  it.each(["missing", "not executable"])("bug: an opener that is %s is reported as not started", (state) => {
    const bin = mkdtempSync(join(tmpdir(), "opener-"));
    if (state === "not executable") writeFileSync(join(bin, "xdg-open"), "#!/bin/sh\n", { mode: 0o644 });
    const path = process.env["PATH"];
    process.env["PATH"] = bin;
    try {
      expect(openBrowser("http://127.0.0.1:47999/", "linux")).toBe(false);
    } finally {
      process.env["PATH"] = path;
    }
  });
});
