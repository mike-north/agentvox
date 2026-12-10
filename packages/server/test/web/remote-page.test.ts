/**
 * `scripts/build-remote.mjs` turns the companion page into the one self-contained HTML object the
 * bridge uploads for a remote link: the stylesheet and the bundled module are inlined, because
 * the phone fetches nothing from the laptop and the presigned page URL covers only one object.
 *
 * The test runs the real script with `node` against a temporary public directory of tiny fixtures.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = join(import.meta.dirname, "..", "..", "scripts", "build-remote.mjs");

const INDEX = `<!doctype html>
<html>
  <head>
    <title>fixture</title>
    <link rel="stylesheet" href="/style.css" />
  </head>
  <body>
    <p id="x">hello</p>
    <script type="module" src="/main.js"></script>
  </body>
</html>
`;
const CSS = "body { color: rebeccapurple; }\n";
// A bundle that mentions a closing script tag must not end the inline script early, and one that
// mentions an HTML comment opener must not switch the parser into its escaped script states.
const JS = 'const tag = "</script>"; const c = "<!--"; document.getElementById("x").textContent = tag + c;\n//# sourceMappingURL=main.js.map\n';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "remote-page-"));
  writeFileSync(join(dir, "index.html"), INDEX);
  writeFileSync(join(dir, "style.css"), CSS);
  writeFileSync(join(dir, "main.js"), JS);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function build(): string {
  execFileSync(process.execPath, [SCRIPT, dir], { stdio: "pipe" });
  return readFileSync(join(dir, "remote.html"), "utf8");
}

describe("build-remote.mjs", () => {
  it("keeps a live status and an End call control available during reconnection", () => {
    const companion = readFileSync(join(import.meta.dirname, "../../public/index.html"), "utf8");
    expect(companion).toMatch(/<p id="status"[^>]+role="status"/u);
    expect(companion).toMatch(/<button id="end"[^>]*>[\s\S]*?<span>End call<\/span>\s*<\/button>/u);
  });

  it("references no external stylesheet or script", () => {
    const html = build();
    expect(html).not.toContain('<link rel="stylesheet"');
    expect(html).not.toContain('src="/main.js"');
  });

  it("inlines the stylesheet in a <style> element", () => {
    expect(build()).toContain(`<style>\n${CSS}</style>`);
  });

  it("inlines the bundle as a module script, escaping closing script tags", () => {
    const html = build();
    expect(html).toContain('<script type="module">\nconst tag = "<\\/script>";');
    expect(html.match(/<\/script>/g)).toHaveLength(1);
    expect(html).toContain('const c = "\\x3C!--";');
    expect(html).not.toContain("<!--");
  });

  it("drops the source map reference, which is not uploaded with the page", () => {
    expect(build()).not.toContain("sourceMappingURL");
  });

  it("marks the page as the remote page in its head", () => {
    const html = build();
    const meta = '<meta name="agentvox-page" content="remote" />';
    expect(html).toContain(meta);
    expect(html.indexOf(meta)).toBeLessThan(html.indexOf("</head>"));
    expect(html.indexOf(meta)).toBeGreaterThan(html.indexOf("<head>"));
  });

  it("keeps the rest of the page as it was", () => {
    const html = build();
    expect(html).toContain("<title>fixture</title>");
    expect(html).toContain('<p id="x">hello</p>');
  });

  it("fails loudly when the page no longer has the tags it inlines", () => {
    writeFileSync(join(dir, "index.html"), "<html><body></body></html>");
    expect(() => execFileSync(process.execPath, [SCRIPT, dir], { stdio: "pipe" })).toThrow();
  });
});
