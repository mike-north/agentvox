/**
 * With the plugin enabled and no bridge running, Claude Code must not show a hook error for the
 * plugin's hooks. The engine reports any `http` hook whose request fails (connection refused,
 * which is what a down bridge looks like) as a non-blocking hook error and draws it under the
 * prompt, so a user who never uses voice sees a red line after every prompt. The bridge being
 * down is the band's to say, never the hook layer's.
 *
 * Runs the real `claude` CLI headlessly (see `testing/hook-harness.ts`: no credentials, no model
 * call, nothing beyond loopback) against a copy of the plugin whose hooks point at a port nothing
 * listens on, and reads the engine's own hook lifecycle events. The stream's `hook_response` with
 * `outcome: "error"` is the same result the interactive UI renders as "<event> hook error".
 *
 * @see https://code.claude.com/docs/en/hooks (a failed HTTP hook is a non-blocking error; a
 *   command hook that exits 0 is a success)
 */
import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";

import { firstPromptHookResponse, pluginCopyFor, unusedPort } from "./testing/hook-harness";

describe("plugin hooks with no bridge running", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("raise no hook error (bug: ECONNREFUSED shown after every prompt)", async () => {
    const copy = pluginCopyFor(await unusedPort());
    dirs.push(copy.root);

    const response = await firstPromptHookResponse(copy);

    expect(response.outcome).not.toBe("error");
    expect(response.output ?? "").not.toMatch(/ECONNREFUSED/);
    expect(response.stderr ?? "").toBe("");
  }, 90_000);
});
