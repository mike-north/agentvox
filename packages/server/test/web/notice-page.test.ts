/**
 * Structure of the companion page's full-page notice (call ended, link used up, another tab holds
 * the call), read straight from `public/`. The rule: nothing on a notice screen may
 * look pressable unless it does something. The notice icon is decoration, so it carries no
 * button styling (no bordered circle, fill, pointer cursor, button role or hover state), while the
 * one real control a notice can hold ("Go to that tab") stays a button.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const PUBLIC = join(import.meta.dirname, "..", "..", "public");
const html = readFileSync(join(PUBLIC, "index.html"), "utf8");
const css = readFileSync(join(PUBLIC, "style.css"), "utf8");

/** Every CSS rule as `[selector list, declarations]`, comments stripped, whitespace normalised. */
function rules(): [string, string][] {
  return [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}@]+)\{([^{}]*)\}/g)].map((m) => [
    (m[1] ?? "").replace(/\s+/g, " ").trim(),
    (m[2] ?? "").replace(/\s+/g, " ").trim(),
  ]);
}

/** The notice section's markup. */
const noticeHtml = /<section id="notice"[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";

/** Rules that target the notice or its icon. */
function noticeRules(): [string, string][] {
  return rules().filter(([selector]) => /\.notice|#notice/.test(selector));
}

describe("the notice screen's icon is decoration", () => {
  const iconBodies = (): string[] =>
    noticeRules()
      .filter(([selector]) => selector.split(",").some((s) => /\.notice-icon\b/.test(s)))
      .map(([, body]) => body);

  it("is found in the markup, hidden from assistive tech, and is not a button", () => {
    expect(noticeHtml).toMatch(/<span class="notice-icon" aria-hidden="true">/);
    expect(noticeHtml.replace(/<button[\s\S]*?<\/button>/g, "")).not.toMatch(/role="button"|tabindex/);
  });

  it("has no border, outline, fill, shadow or filter that draws it as a control", () => {
    for (const body of iconBodies()) {
      expect(body).not.toMatch(/(^|[ ;])border(-[a-z]+)*:/);
      expect(body).not.toMatch(/(^|[ ;])outline(-[a-z]+)*:/);
      expect(body).not.toMatch(/background/);
      expect(body).not.toMatch(/box-shadow/);
      expect(body).not.toMatch(/(^|[ ;])(backdrop-)?filter:/);
    }
  });

  it("has no pointer cursor and no hover, active or focus state anywhere on the notice", () => {
    for (const [selector, body] of noticeRules()) {
      if (selector.includes("go-to-tab")) continue;
      expect(body, selector).not.toMatch(/cursor:\s*pointer/);
      expect(selector).not.toMatch(/:(hover|active|focus)/);
    }
  });

  it("keeps the one real control, Go to that tab, a button", () => {
    expect(noticeHtml).toMatch(/<button id="go-to-tab" type="button"/);
  });
});
