/**
 * Tests for the environment the bridge's child processes (`claude`, `ps`, `tmux`, `agtermctl`,
 * `osascript`) receive: only what they need to find and talk to the user's terminal, never a
 * loader hook such as `NODE_OPTIONS`, `LD_PRELOAD` or `DYLD_INSERT_LIBRARIES`, and never a secret.
 *
 * @see https://nodejs.org/api/cli.html#node_optionsoptions
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execRunCommand, scrubbedEnv } from "../../src/claude/run-command.js";

const DANGEROUS: Record<string, string> = {
  NODE_OPTIONS: "--max-old-space-size=100",
  LD_PRELOAD: "/nonexistent/inject.so",
  LD_LIBRARY_PATH: "/nonexistent",
  DYLD_INSERT_LIBRARIES: "/nonexistent/inject.dylib",
  DYLD_LIBRARY_PATH: "/nonexistent",
  OPENAI_API_KEY: "sk-fake-not-real",
  OPENAI_BASE_URL: "http://127.0.0.1:1/v1",
  AWS_SECRET_ACCESS_KEY: "fake-not-real",
  CLAUDE_CODE_MESSAGING_TOKEN: "tok-fake-not-real",
};

let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = {};
  for (const [name, value] of Object.entries(DANGEROUS)) {
    saved[name] = process.env[name];
    process.env[name] = value;
  }
});

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- restoring the real environment
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe("scrubbedEnv", () => {
  it("keeps what a terminal tool needs", () => {
    const env = scrubbedEnv({
      PATH: "/usr/bin",
      HOME: "/home/a",
      USER: "a",
      TERM: "xterm",
      TMUX: "/tmp/tmux-1/default,1,0",
      LANG: "en_US.UTF-8",
      LC_ALL: "C",
      AGTERM_SESSION_ID: "s1",
    });
    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/a",
      USER: "a",
      TERM: "xterm",
      TMUX: "/tmp/tmux-1/default,1,0",
      LANG: "en_US.UTF-8",
      LC_ALL: "C",
      AGTERM_SESSION_ID: "s1",
    });
  });

  // Regression: tmux outside a tmux session finds its socket through TMUX_TMPDIR, and xdg-open
  // detects the desktop and browser from these.
  it("keeps the tmux socket directory and the desktop and browser hints", () => {
    const env = {
      TMUX_TMPDIR: "/run/user/1000",
      XDG_CURRENT_DESKTOP: "GNOME",
      DESKTOP_SESSION: "gnome",
      XDG_DATA_DIRS: "/usr/share",
      XDG_CONFIG_DIRS: "/etc/xdg",
      XDG_SESSION_TYPE: "wayland",
      BROWSER: "firefox",
    };
    expect(scrubbedEnv(env)).toEqual(env);
  });

  it("drops loader hooks, endpoints and secrets", () => {
    const env = scrubbedEnv({ PATH: "/usr/bin", ...DANGEROUS });
    expect(env).toEqual({ PATH: "/usr/bin" });
  });

  it("drops undefined values", () => {
    expect(scrubbedEnv({ PATH: undefined, HOME: "/h" })).toEqual({ HOME: "/h" });
  });
});

describe("execRunCommand", () => {
  // Regression: children inherited the bridge's whole environment, including whatever a `.env`
  // had loaded into it.
  it("starts a child without loader hooks or secrets", async () => {
    const out = await execRunCommand("/usr/bin/env", []);
    // The test guard adds its own `--import` preload to every child's NODE_OPTIONS; whatever else
    // is left in it came from the code under test.
    const lines = out.split("\n").map((line) => line.replace(/^(NODE_OPTIONS=)(.*?)\s*--import \S*bridge-guard\/child-preload\.ts\s*$/, "$1$2"));
    const names = lines.filter((line) => line !== "NODE_OPTIONS=").map((line) => line.split("=")[0]);
    for (const name of Object.keys(DANGEROUS)) expect(names).not.toContain(name);
    expect(names).toContain("PATH");
  });
});
