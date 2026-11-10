/**
 * The guard against `lsof -t` port selection that matches connected clients as well as the
 * listener: killing that output also ends every client connected to the port, which for the bridge
 * means every Claude Code session with the plugin enabled. It also pins that the documents telling
 * people how to stop the bridge name `vox stop`.
 *
 * @see https://man7.org/linux/man-pages/man8/lsof.8.html (`-t` terse output, `-s p:s` protocol state filter)
 */
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  findDocsWithoutVoxStop,
  findUnsafePortKills,
  scanTrackedFiles,
} from "./check-port-kill-guard.ts";

const ROOT = resolve(import.meta.dirname, "..");

describe("findUnsafePortKills", () => {
  it("flags a stop-by-port instruction with no state filter: lsof -ti tcp:7331", () => {
    const line = "To stop a bridge: `lsof -ti tcp:7331` gives its pid; `kill` that pid.";
    expect(findUnsafePortKills("SKILL.md", line)).toEqual([
      { file: "SKILL.md", line: 1, text: line },
    ]);
  });

  it.each([
    "kill $(lsof -ti tcp:7331)",
    "lsof -t -i tcp:7331",
    "lsof -t -iTCP:7331",
    "lsof -nti :7331 -i tcp:7331",
    "lsof -t -i :7331",
  ])("flags %s", (cmd) => {
    expect(findUnsafePortKills("x.sh", cmd)).toHaveLength(1);
  });

  it.each([
    "lsof -ti tcp:7331 -sTCP:LISTEN",
    "kill $(lsof -t -iTCP:7331 -sTCP:LISTEN)",
    "lsof -i tcp:7331", // not terse: prints a table, cannot feed kill
    "lsof -U", // no port
    "lsof -p 123 -t", // no port selection
    "pnpm test --timeout 5", // `-t` flags without lsof
  ])("accepts %s", (cmd) => {
    expect(findUnsafePortKills("x.sh", cmd)).toEqual([]);
  });

  it("reports the 1-based line of each offender", () => {
    const text = "ok\nlsof -ti tcp:1\nok\nlsof -ti tcp:2 -sTCP:LISTEN\nlsof -ti tcp:3";
    expect(findUnsafePortKills("a.md", text).map((v) => v.line)).toEqual([2, 5]);
  });
});

describe("tracked files", () => {
  it("contain no lsof port selection that matches more than the listener", async () => {
    execFileSync("git", ["rev-parse", "--git-dir"], { cwd: ROOT });
    expect(await scanTrackedFiles(ROOT)).toEqual([]);
  });
});

describe("stop guidance", () => {
  it("names vox stop in every document that tells people how to stop the bridge", async () => {
    expect(await findDocsWithoutVoxStop(ROOT)).toEqual([]);
  });
});
