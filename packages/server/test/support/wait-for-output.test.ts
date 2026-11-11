/**
 * Regression for the settings-trust flake: the test stopped waiting at the "remote links" line,
 * but the missing-key warning is a later `write` and can arrive in a later `data` chunk, so the
 * assertion saw output that ended before it.
 */
import { describe, expect, it } from "vitest";
import { waitForOutput } from "./wait-for-output.js";

describe("waitForOutput", () => {
  it("returns while a later line has not arrived, which is why a test must wait for the line it asserts (settings-trust flake)", async () => {
    let output = "";
    // First chunk ends at the line the old wait stopped on; the warning is the next chunk.
    output += "info cli bridge.remote-links remote links: off\n";
    setTimeout(() => {
      output += "warn cli bridge.config-missing OPENAI_API_KEY is not set\n";
    }, 50);

    await waitForOutput(() => output, "remote links");
    expect(output).not.toContain("OPENAI_API_KEY is not set"); // the old wait's view at assertion time

    await waitForOutput(() => output, "OPENAI_API_KEY is not set");
    expect(output).toContain("OPENAI_API_KEY is not set");
  });

  it("names the missing line and the output when it never arrives", async () => {
    await expect(waitForOutput(() => "only this\n", "never", { timeoutMs: 60, pollMs: 10 })).rejects.toThrow(
      /"never"[\s\S]*only this/,
    );
  });
});
