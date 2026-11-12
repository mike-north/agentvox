/**
 * Test harness for running the real `claude` CLI against a copy of the plugin whose hooks reach a
 * bridge on a port the test chooses, never the bridge's own port. Shared by the specs that
 * exercise the plugin's hooks through the engine.
 *
 * The CLI runs headlessly in a throwaway config directory with no sign-in, with every Anthropic
 * and Claude Code environment variable stripped and no nonessential network traffic, so a run
 * needs no credentials and makes no model call or network call beyond loopback: the prompt hook
 * answers before the turn would reach a model, and the run is stopped there.
 */
import { spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const pluginRoot = resolve(import.meta.dirname, "..", "..");
const BRIDGE_ORIGIN = "http://127.0.0.1:7331";

/** A loopback port nothing listens on: bound to learn a free number, then released. */
export function unusedPort(): Promise<number> {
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

/** A throwaway copy of the plugin whose bridge origin is `port`, inside a fresh temp directory. */
export function pluginCopyFor(port: number): { root: string; plugin: string; script: string } {
  const root = mkdtempSync(join(tmpdir(), "vox-hooks-"));
  const plugin = join(root, "vox");
  cpSync(pluginRoot, plugin, { recursive: true, filter: (src) => !src.includes("node_modules") });
  const script = join(plugin, "scripts", "bridge-hook.sh");
  const text = readFileSync(script, "utf8");
  if (!text.includes(BRIDGE_ORIGIN)) throw new Error("bridge-hook.sh no longer names the bridge origin");
  writeFileSync(script, text.replaceAll(BRIDGE_ORIGIN, `http://127.0.0.1:${String(port)}`).replaceAll('/7331.sock', `/${String(port)}.sock`));
  // The rewrite covers the script only. A hook that addressed the bridge any other way would post
  // to the real bridge and pass falsely, so the copied hook definitions must not name it.
  const definitions = readFileSync(join(plugin, "hooks", "hooks.json"), "utf8");
  if (definitions.includes("7331") || definitions.includes(BRIDGE_ORIGIN)) {
    throw new Error("hooks.json addresses the bridge directly; the harness only redirects bridge-hook.sh");
  }
  return { root, plugin, script };
}

/** What the engine recorded for one hook run. */
export interface HookResponse {
  readonly hook_event: string;
  readonly outcome: string;
  readonly output?: string;
  readonly stdout?: string;
  readonly stderr?: string;
}

/** The CLI's environment: the caller's minus Anthropic and Claude Code variables, with `configDir`. */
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

/** Runs one headless prompt in `copy` and returns the first prompt hook's response, then stops. */
export function firstPromptHookResponse(
  copy: { root: string; plugin: string },
  settings?: object,
  home: string = copy.root,
): Promise<HookResponse> {
  const configDir = join(copy.root, "config");
  mkdirSync(configDir);
  const settingsArgs: string[] = [];
  if (settings !== undefined) {
    const file = join(copy.root, "settings.json");
    writeFileSync(file, JSON.stringify(settings));
    settingsArgs.push("--settings", file);
  }
  return new Promise((resolveResponse, reject) => {
    const child = spawn(
      "claude",
      [
        "-p", "hi",
        "--setting-sources", "",
        ...settingsArgs,
        "--plugin-dir", copy.plugin,
        "--output-format", "stream-json",
        "--verbose",
        "--include-hook-events",
      ],
      { cwd: copy.root, env: { ...isolatedEnv(configDir), HOME: home }, stdio: ["ignore", "pipe", "ignore"] },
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
