/**
 * Structure of the companion page's mute button, read straight from `public/`: the button carries
 * a syncing cue while a press has not yet been recorded by the bridge, and the cue is its own
 * look, distinct from muted, so it never stands in for (or hides) what the button says. Mike's
 * mute decision: "the button can have a visual cue for that state synchronization, but it always
 * responds immediately".
 *
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Task 17)
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Decided": mute)
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const PUBLIC = join(import.meta.dirname, "..", "..", "public");
const html = readFileSync(join(PUBLIC, "index.html"), "utf8");
const css = readFileSync(join(PUBLIC, "style.css"), "utf8");

/** Every CSS rule as `[selector, declarations]`, comments stripped, whitespace normalised. */
function rules(): [string, string][] {
  return [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => [
    (m[1] ?? "").replace(/\s+/g, " ").trim(),
    (m[2] ?? "").replace(/\s+/g, " ").trim(),
  ]);
}

/** The declarations of the rules whose selector list includes `selector` exactly. */
function declarationsFor(selector: string): string[] {
  return rules()
    .filter(([selectors]) => selectors.split(",").map((s) => s.trim()).includes(selector))
    .map(([, body]) => body);
}

describe("the mute button's syncing cue", () => {
  it("starts not syncing in the markup", () => {
    expect(html).toMatch(/<button id="mute"[^>]*data-syncing="false"/);
  });

  it("has a style of its own while syncing", () => {
    expect(declarationsFor('#mute[data-syncing="true"]').join(" ")).not.toBe("");
  });

  it("looks different from the muted state, so the cue never reads as muted", () => {
    const syncing = declarationsFor('#mute[data-syncing="true"]').join(" ");
    const muted = declarationsFor('#mute[aria-pressed="true"]').join(" ");
    expect(muted).not.toBe("");
    expect(syncing).not.toBe(muted);
  });
});
