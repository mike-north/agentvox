/**
 * Structure of the companion page's call state, read straight from `public/`: the visualiser's
 * attributes for standby and Claude's activity, the styles the design relies on (standby dims the
 * model's rings, the microphone's dots and a still reel, but never a turning one; a permission question colours
 * the core ring; the move to the phone animates only without reduced motion; the status tones
 * read in both themes), and the debug details toggle, collapsed by default.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const PUBLIC = join(import.meta.dirname, "..", "..", "public");
const html = readFileSync(join(PUBLIC, "index.html"), "utf8");
const css = readFileSync(join(PUBLIC, "style.css"), "utf8");

/** CSS with comments removed, so a selector mentioned in prose is never mistaken for a rule. */
const rules = css.replace(/\/\*[\s\S]*?\*\//g, "");

/** Every top-level rule as `[selector, body]`, media blocks flattened. */
function allRules(): [string, string][] {
  return [...rules.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => [(m[1] ?? "").trim(), m[2] ?? ""]);
}

/** The bodies of rules whose selector list contains `selector`. */
function bodiesFor(selector: string): string[] {
  return allRules()
    .filter(([sel]) => sel.split(",").map((s) => s.trim()).includes(selector))
    .map(([, body]) => body);
}

/** The text of the `prefers-reduced-motion: reduce` block. */
function reducedMotionBlock(): string {
  const start = rules.indexOf("@media (prefers-reduced-motion: reduce)");
  expect(start).toBeGreaterThan(-1);
  let depth = 0;
  for (let i = rules.indexOf("{", start); i < rules.length; i++) {
    if (rules[i] === "{") depth++;
    if (rules[i] === "}") depth--;
    if (depth === 0) return rules.slice(start, i);
  }
  throw new Error("unterminated reduced-motion block");
}

describe("call state on the visualiser", () => {
  it("starts the visualiser with no call state, so nothing reads as standby before a call", () => {
    const viz = html.slice(html.indexOf('<div id="viz"'), html.indexOf(">", html.indexOf('<div id="viz"')));
    expect(viz).toContain('data-inference="none"');
    expect(viz).toContain('data-activity="none"');
  });

  it("dims the model's rings and the microphone's dots in standby", () => {
    for (const selector of ['.viz[data-inference="standby"] .rings', '.viz[data-inference="standby"] .bars']) {
      expect(bodiesFor(selector).join(";")).toMatch(/opacity\s*:\s*0\.\d+/);
    }
  });

  it("dims Claude's reel in standby only while it is still, never while Claude works", () => {
    const standbySelectors = allRules().map(([sel]) => sel).filter((sel) => sel.includes('data-inference="standby"'));
    const reelSelectors = standbySelectors.filter((sel) => /\.wheel|\.reel/.test(sel));
    expect(reelSelectors).toEqual([
      '.viz[data-inference="standby"] .wheel[data-reel="still"] .ring-mid,\n.viz[data-inference="standby"] .wheel[data-reel="still"] .reel-mark',
    ]);
    expect(bodiesFor('.viz[data-inference="standby"] .wheel[data-reel="still"] .ring-mid').join(";")).toMatch(/opacity\s*:\s*0\.\d+/);
    expect(bodiesFor('.viz[data-inference="standby"] .wheel[data-reel="still"] .reel-mark').join(";")).toMatch(/opacity\s*:\s*0\.\d+/);
  });

  it("colours the core ring for a permission question and keeps the rings visible for it", () => {
    expect(bodiesFor('.viz[data-activity="permission"] .ring-core').join(";")).toContain("var(--danger)");
    expect(bodiesFor('.viz[data-activity="permission"] .rings').join(";")).toMatch(/opacity\s*:\s*1/);
  });

  it("animates the move to the phone, and stops that animation under reduced motion", () => {
    expect(bodiesFor('.viz[data-activity="moving"]::before').join(";")).toMatch(/animation\s*:/);
    expect(reducedMotionBlock()).toContain('.viz[data-activity="moving"]::before');
  });

  it("regression: the move animation goes from the live call's resting inset to a different one", () => {
    const keyframes = /@keyframes handover\s*\{\s*from\s*\{\s*inset:\s*([^;]+);\s*\}\s*to\s*\{\s*inset:\s*([^;]+);/.exec(rules);
    const resting = /inset:\s*([^;]+);/.exec(bodiesFor('.viz[data-mode="hearing"]::before').join(";"))?.[1];
    expect(resting).toBeDefined();
    expect(keyframes?.[1]).toBe(resting);
    expect(keyframes?.[2]).toBeDefined();
    expect(keyframes?.[2]).not.toBe(resting);
  });

  it("does not dim the rings that carry the model's voice while it speaks during a permission question", () => {
    for (const ring of [".ring-wave", ".ring-inner"]) {
      expect(bodiesFor(`.viz[data-activity="permission"] ${ring}`)).toEqual([]);
      expect(bodiesFor(`.viz[data-activity="permission"]:not([data-mode="replying"]) ${ring}`).join(";")).toMatch(/opacity\s*:\s*0\.\d+/);
    }
  });

  it("styles the standby and attention tones of the status line from theme variables only", () => {
    const standby = bodiesFor('.status[data-tone="standby"]').join(";");
    const attention = bodiesFor('.status[data-tone="attention"]').join(";");
    expect(standby).toContain("var(--ink-2)");
    expect(attention).toContain("var(--danger)");
    // A literal colour would not follow the dark theme.
    expect(`${standby};${attention}`).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });
});

describe("debug details", () => {
  it("is a disclosure, collapsed in the markup, with a 'details' toggle and an empty list", () => {
    const start = html.indexOf('<details id="call-details"');
    expect(start).toBeGreaterThan(-1);
    const markup = html.slice(start, html.indexOf("</details>", start));
    expect(markup).not.toMatch(/<details[^>]*\sopen\b/);
    expect(markup).toContain("<summary>details</summary>");
    expect(markup).toMatch(/<dl id="call-details-list"[^>]*><\/dl>/);
  });

  it("gives the toggle readable ink and a target at least 24px high", () => {
    expect(bodiesFor(".call-details").join(";")).toContain("color: var(--ink-2)");
    const height = /min-height:\s*(\d+)px/.exec(bodiesFor(".call-details > summary").join(";"))?.[1];
    expect(Number(height)).toBeGreaterThanOrEqual(24);
  });

  it("lets the page scroll instead of squeezing the stage over the pipeline when the list is open", () => {
    expect(bodiesFor("body:not(.sheet-open) .call:has(> .call-details[open])").join(";")).toMatch(/min-height\s*:\s*100dvh/);
    expect(bodiesFor("body:not(.sheet-open) .call:has(> .call-details[open]) .stage").join(";")).toMatch(/flex-shrink\s*:\s*0/);
  });

  it("sits inside the call view, so the ended and duplicate notices hide it with the call", () => {
    const call = html.slice(html.indexOf('<main id="call"'), html.indexOf("</main>"));
    expect(call).toContain('id="call-details"');
  });
});
