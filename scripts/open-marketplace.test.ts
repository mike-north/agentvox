/**
 * The published Open Plugins registry identifies the user plugin and its release version, so
 * installers can discover it without guessing from unrelated directories in this software repo.
 * @see https://open-plugins.com/plugin-builders/marketplace.md
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");

/** Read a committed JSON artifact as untrusted data. */
function json(path: string): unknown {
  return JSON.parse(readFileSync(resolve(root, path), "utf8"));
}

describe("Open Plugins marketplace", () => {
  it("offers the released agentvox plugin at its repository path", () => {
    expect(json("marketplace.json")).toMatchObject({
      name: "agentvox",
      plugins: [{ name: "agentvox", source: "./agent-plugins/agentvox" }],
    });
    const version = (json("agent-plugins/agentvox/package.json") as { version: string }).version;
    expect(json("agent-plugins/agentvox/.plugin/plugin.json")).toMatchObject({
      name: "agentvox",
      version,
    });
    expect(json("agent-plugins/agentvox/.claude-plugin/plugin.json")).toMatchObject({
      name: "agentvox",
      version,
    });
    expect(json("agent-plugins/agentvox/.codex-plugin/plugin.json")).toMatchObject({
      name: "agentvox",
      version,
    });
    expect(json(".agents/plugins/marketplace.json")).toMatchObject({
      name: "agentvox",
      plugins: [{ name: "agentvox", source: { path: "./agent-plugins/agentvox" } }],
    });
  });
  it("passes Claude Code plugin validation with the published identity", () => {
    expect(() =>
      execFileSync("claude", ["plugin", "validate", resolve(root, "agent-plugins/agentvox")], {
        encoding: "utf8",
        stdio: "pipe",
      }),
    ).not.toThrow();
  });

  it("publishes vox as the command name without a voice command", () => {
    expect(existsSync(resolve(root, "agent-plugins/agentvox/commands/vox.md"))).toBe(true);
    expect(existsSync(resolve(root, "agent-plugins/agentvox/commands/voice.md"))).toBe(false);
  });
});
