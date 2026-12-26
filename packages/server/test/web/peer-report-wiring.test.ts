/**
 * The companion page's entry hands the peer-state reporter to the voice client. The reporter and
 * the client are tested on their own; this pins the join between them in `main.ts`, which cannot
 * be loaded outside a browser, by reading its source.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const main = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../src/web/main.ts"), "utf8");

describe("main.ts peer-state wiring", () => {
  it("passes peerTransitionReporter, built on the laptop page's bridge link, as the voice client's onPeerTransition", () => {
    expect(main).toMatch(/const reportPeer = peerTransitionReporter\(bridge\)/u);
    expect(main).toMatch(/onPeerTransition:\s*\(states\)\s*=>\s*\{\s*reportPeer\(states\)/u);
  });

  it("imports peerTransitionReporter from peer-report.js", () => {
    expect(main).toMatch(/import\s*\{[^}]*\bpeerTransitionReporter\b[^}]*\}\s*from\s*"\.\/peer-report\.js"/u);
  });
});
