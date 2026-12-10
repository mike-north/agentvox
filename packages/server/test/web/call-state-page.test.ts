/**
 * Structural checks for the companion page's call activity and debug disclosure.
 * @see ../../../../docs/superpowers/specs/2026-11-01-companion-page-brief.md
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const html = readFileSync(new URL("../../public/index.html", import.meta.url), "utf8");
const css = readFileSync(new URL("../../public/style.css", import.meta.url), "utf8");

describe("call state on the companion page", () => {
  it("starts neutral, dims the paused model, and dims the reel only when still", () => {
    expect(/<div id="viz"[^>]*>/.exec(html)?.[0]).toMatch(/data-activity="none" data-standby="none"[^>]*aria-hidden="true"/);
    expect(css).toMatch(/\[data-standby="paused"\][^{}]*\.rings,[^{}]*\.bars,[^{}]*\[data-reel="still"\][^{}]*\{\s*opacity: 0\.12/);
  });

  it("uses theme colors for permission and retains a visible treatment in compact mode", () => {
    expect(css).toMatch(/\[data-activity="permission"\] \.ring-core\s*\{\s*stroke: var\(--danger\)/);
    expect(css).toMatch(/\[data-activity="permission"\]\.compact \.bars\s*\{[^}]*outline:[^}]*var\(--danger\)/);
    expect(css).toMatch(/\.status\[data-tone="attention"\]\s*\{\s*border-bottom-color: var\(--danger\)/);
  });

  it("marks handover with brackets and respects reduced motion", () => {
    expect(css).toMatch(/\[data-activity="moving"\]::before\s*\{\s*inset: 16px;\s*animation: handover/);
    const reducedMotion = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
    expect(reducedMotion).toMatch(/\[data-activity="moving"\]::before,[^{}]*\{\s*animation: none/);
  });

  it("places a closed native details disclosure inside the call view", () => {
    const call = html.slice(html.indexOf('<main id="call"'), html.indexOf("</main>"));
    expect(call).toMatch(/<details id="call-details" class="call-details">\s*<summary>details<\/summary>\s*<dl id="call-details-list"[^>]*><\/dl>/);
  });
});
