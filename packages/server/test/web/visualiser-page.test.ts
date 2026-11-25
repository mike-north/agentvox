/**
 * Structure of the companion page's visualiser, read straight from `public/`: the layer order the design
 * asked for (model's rings at the back, then the thinking wheel, then the microphone's bars on
 * top), the thinking wheel's four inward-pointing triangles centred on its ring, and the fade that
 * dims the model's rings while it is silent but never the thinking wheel. The pipeline markup
 * also keeps the visual tooltip separate from each button's accessible name.
 *
 * @see https://www.w3.org/TR/accname-1.2/#computation-steps for descriptions from hidden references.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const PUBLIC = join(import.meta.dirname, "..", "..", "public");
const html = readFileSync(join(PUBLIC, "index.html"), "utf8");
const css = readFileSync(join(PUBLIC, "style.css"), "utf8");

/** The `#viz` element's markup. */
function vizMarkup(): string {
  const start = html.indexOf('<div id="viz"');
  const end = html.indexOf('<button id="start"', start);
  expect(start).toBeGreaterThan(-1);
  return html.slice(start, end);
}

/** The thinking wheel's `<svg>` markup. */
function wheelMarkup(): string {
  const viz = vizMarkup();
  const start = viz.indexOf('<svg id="wheel"');
  expect(start).toBeGreaterThan(-1);
  return viz.slice(start, viz.indexOf("</svg>", start));
}

/** Every CSS rule whose declarations set `opacity`, as `[selector, body]`. */
function opacityRules(): [string, string][] {
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter((m) => /(^|[;\s])opacity\s*:/.test(m[2] ?? ""))
    .map((m) => [(m[1] ?? "").replace(/\/\*[\s\S]*?\*\//g, "").trim(), m[2] ?? ""]);
}

describe("visualiser layers", () => {
  it("paints the model's rings, then the thinking wheel, then the microphone's bars on top", () => {
    const viz = vizMarkup();
    const rings = viz.indexOf('id="rings"');
    const wheel = viz.indexOf('id="wheel"');
    const bars = viz.indexOf('id="bars"');
    expect(rings).toBeGreaterThan(-1);
    // Later siblings in one grid cell paint over earlier ones.
    expect(wheel).toBeGreaterThan(rings);
    expect(bars).toBeGreaterThan(wheel);
  });

  it("keeps the thinking wheel out of the model's rings so it never shares their fade", () => {
    const viz = vizMarkup();
    const rings = viz.slice(viz.indexOf('<svg id="rings"'), viz.indexOf('<svg id="wheel"'));
    expect(rings).not.toContain('class="reel"');
    expect(rings).not.toContain("ring-mid");
    expect(wheelMarkup()).toContain('class="reel"');
  });

  it("fades the model's rings unless the model is speaking", () => {
    const selectors = opacityRules().map(([selector]) => selector);
    expect(selectors.some((s) => s.includes('.viz:not([data-mode="replying"]) .rings'))).toBe(true);
  });

  it("never fades the thinking wheel layer", () => {
    // A selector fades the layer itself when `.wheel` is in its last compound (`.x .wheel`), not
    // when it only scopes a descendant (`.wheel .ring-mid`, the wheel's own ring at rest).
    for (const [selector] of opacityRules()) {
      for (const part of selector.split(",")) {
        const last = part.trim().split(/\s+/).at(-1) ?? "";
        expect(last, part).not.toMatch(/\.wheel(?![-\w])/);
      }
    }
  });
});

describe("thinking wheel triangles", () => {
  const RING_RADIUS = 35;
  // The original triangles were 4.8 wide and 3.4 deep; the design asks for them 30% smaller.
  const WIDTH = 4.8 * 0.7;
  const DEPTH = 3.4 * 0.7;

  const marks = [...wheelMarkup().matchAll(/<path class="reel-mark" d="([^"]+)"(?: transform="rotate\((\d+)\)")?/g)];
  const points = (d: string): [number, number][] =>
    [...d.matchAll(/[ML]\s*(-?[\d.]+)\s+(-?[\d.]+)/g)].map((m) => [Number(m[1]), Number(m[2])]);

  it("has four, a quarter turn apart", () => {
    expect(marks.map((m) => Number(m[2] ?? 0))).toEqual([0, 90, 180, 270]);
  });

  it("sits on the ring at the triangle's centre", () => {
    expect(wheelMarkup()).toContain(`r="${String(RING_RADIUS)}"`);
    for (const [, d] of marks) {
      const ys = points(d ?? "").map(([, y]) => y);
      expect((Math.min(...ys) + Math.max(...ys)) / 2).toBeCloseTo(-RING_RADIUS, 2);
    }
  });

  it("points inward, towards the centre of the circle", () => {
    for (const [, d] of marks) {
      const pts = points(d ?? "");
      const apex = pts.find(([x]) => x === 0);
      const base = pts.filter(([x]) => x !== 0);
      expect(apex).toBeDefined();
      expect(base).toHaveLength(2);
      // Nearer the centre means a smaller distance from the origin.
      for (const [, y] of base) expect(Math.abs(apex?.[1] ?? 0)).toBeLessThan(Math.abs(y));
    }
  });

  it("is 30% smaller than the original triangles", () => {
    for (const [, d] of marks) {
      const pts = points(d ?? "");
      const xs = pts.map(([x]) => x);
      const ys = pts.map(([, y]) => y);
      expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(WIDTH, 2);
      expect(Math.max(...ys) - Math.min(...ys)).toBeCloseTo(DEPTH, 2);
    }
  });
});

describe("pipeline tooltip", () => {
  it("keeps the shared visual tooltip from describing buttons for other nodes", () => {
    const buttons = [...html.matchAll(/<button\b[^>]*\bdata-node="([^"]+)"[^>]*>/g)];
    expect(buttons.map(([, id]) => id)).toEqual(["mic", "voice", "bridge", "session"]);
    for (const [tag, id] of buttons) {
      const descriptions = /\saria-describedby\s*=\s*["']([^"']*)["']/.exec(tag)?.[1]?.split(/\s+/) ?? [];
      expect(descriptions, `Descriptions for ${id ?? "unknown node"}`).not.toContain("node-tip");
    }
    expect(html).toMatch(/<span\b[^>]*\bid="node-tip"[^>]*\brole="tooltip"[^>]*>/);
  });
});

describe("status line", () => {
  it("shows its text without a coloured dot beside it", () => {
    const start = html.indexOf('<p id="status"');
    const status = html.slice(start, html.indexOf("</p>", start));
    expect(start).toBeGreaterThan(-1);
    expect(status).not.toContain("status-dot");
    expect(css).not.toContain(".status-dot");
  });
});

describe("transcript", () => {
  /** The declarations of the first rule whose selector is exactly `selector`. */
  const rule = (selector: string): string =>
    [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find((m) => (m[1] ?? "").replace(/\/\*[\s\S]*?\*\//g, "").trim() === selector)?.[2] ?? "";

  it("puts the user's turns on the left", () => {
    expect(rule(".turns .user")).toMatch(/align-self:\s*flex-start/);
  });

  it("puts the voice model's turns on the right", () => {
    const assistant = rule(".turns .assistant");
    expect(assistant).toMatch(/align-self:\s*flex-end/);
    expect(assistant).toMatch(/text-align:\s*right/);
  });
});

describe("request delivery line", () => {
  /** The opening tag of the element with `id`. */
  const tagOf = (id: string): string => new RegExp(`<[a-z]+[^>]*\\bid="${id}"[^>]*>`).exec(html)?.[0] ?? "";

  it("is a polite live region, separate from the call status", () => {
    const tag = tagOf("request-status");
    expect(tag).toMatch(/aria-live="polite"/);
    expect(tag).toMatch(/\bhidden\b/);
    expect(tagOf("status")).not.toBe("");
  });

  it("styles pending, working and problem tones distinctly", () => {
    for (const tone of ["pending", "working", "problem"]) {
      expect(css).toContain(`.request-status[data-tone="${tone}"]`);
    }
  });

  it("keeps the mute control's selectors", () => {
    expect(css).toContain("#mute[data-syncing=\"true\"]");
  });
});
