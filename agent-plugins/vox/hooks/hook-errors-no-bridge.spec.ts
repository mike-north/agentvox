/**
 * With the plugin enabled and no bridge running, Claude Code must not show a hook error for the
 * plugin's hooks. The engine reports any `http` hook whose request fails (connection refused,
 * which is what a down bridge looks like) as a non-blocking hook error and draws it under the
 * prompt, so a user who never uses voice sees a red line after every prompt. The bridge being
 * down is the band's to say, never the hook layer's.
 *
 * Runs the real `claude` CLI headlessly against a copy of the plugin whose hook URLs point at a
 * port nothing listens on (never the bridge's own port), and reads the engine's own hook
 * lifecycle events. It needs no credentials and makes no model call or network call beyond
 * loopback: the CLI runs in a throwaway config directory with no sign-in, the environment is
 * stripped of Anthropic and Claude Code settings, and the prompt hook answers before the turn
 * would reach a model (which, unsigned, it cannot). The headless stream's `hook_response` with `outcome: "error"` is the same
 * result the interactive UI renders as "<event> hook error". The run stops at the first prompt
 * hook's answer, before any model turn.
 *
 * @see https://code.claude.com/docs/en/hooks (HTTP hooks: a non-2xx response, connection failure
 *   or timeout is a non-blocking error)
 */
import { spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const pluginRoot = resolve(import.meta.dirname, "..");
const BRIDGE_PORT = "7331";

/** A loopback port nothing listens on: bound to learn a free number, then released. */
function unusedPort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close(() => resolvePort(port));
    });
  });
}

interface HookResponse {
  readonly hook_event: string;
  readonly outcome: string;
  readonly output?: string;
}

/**
 * The CLI's environment for the run: the caller's, minus every Anthropic and Claude Code
 * variable (keys, config directory, proxies to a model), plus an empty config directory so no
 * sign-in, user setting or other plugin is read, and no nonessential network traffic.
 */
function isolatedEnv(configDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!name.startsWith("ANTHROPIC_") && !name.startsWith("CLAUDE")) env[name] = value;
  }
  return {
    ...env,
    CLAUDE_CONFIG_DIR: configDir,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
  };
}

/** Runs one headless prompt and returns the first prompt hook's response, then stops the run. */
function firstPromptHookResponse(cwd: string, pluginDir: string, configDir: string): Promise<HookResponse> {
  return new Promise((resolveResponse, reject) => {
    const child = spawn(
      "claude",
      [
        "-p", "hi",
        "--setting-sources", "",
        "--plugin-dir", pluginDir,
        "--output-format", "stream-json",
        "--verbose",
        "--include-hook-events",
      ],
      { cwd, env: isolatedEnv(configDir), stdio: ["ignore", "pipe", "ignore"] },
    );
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("no UserPromptSubmit hook response within 60s"));
    }, 60_000);
    let buffer = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        let event: Record<string, unknown>;
        try {
          event = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (event["subtype"] === "hook_response" && event["hook_event"] === "UserPromptSubmit") {
          clearTimeout(timer);
          child.kill("SIGKILL");
          resolveResponse(event as unknown as HookResponse);
          return;
        }
      }
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

describe("plugin hooks with no bridge running", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("raise no hook error (bug: ECONNREFUSED shown after every prompt)", async () => {
    const root = mkdtempSync(join(tmpdir(), "vox-no-bridge-"));
    dirs.push(root);
    const copy = join(root, "vox");
    cpSync(pluginRoot, copy, { recursive: true, filter: (src) => !src.includes("node_modules") });
    const hooksPath = join(copy, "hooks", "hooks.json");
    const port = String(await unusedPort());
    writeFileSync(hooksPath, readFileSync(hooksPath, "utf8").replaceAll(`:${BRIDGE_PORT}/`, `:${port}/`));

    const configDir = join(root, "config");
    mkdirSync(configDir);
    const response = await firstPromptHookResponse(root, copy, configDir);

    expect(response.outcome).not.toBe("error");
    expect(response.output ?? "").not.toMatch(/ECONNREFUSED/);
  }, 90_000);
});
