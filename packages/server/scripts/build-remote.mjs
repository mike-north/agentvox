// Builds `remote.html`: the companion page as one self-contained HTML object, which the bridge
// uploads for each remote link. A phone opening that link fetches nothing else (it cannot reach
// the laptop, and the presigned URL covers a single object), so the stylesheet and the bundled
// module are inlined into the page markup. It is also marked with REMOTE_PAGE_META, so a load
// without a link (a reload, once the page has stripped the fragment) knows it has no bridge to
// fall back to.
//
// Usage: node scripts/build-remote.mjs [publicDir]   (defaults to this package's `public/`)
// Reads index.html, style.css and main.js from publicDir; writes publicDir/remote.html.
// Plain Node ESM with no dependencies, so it runs straight after the esbuild step.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const STYLESHEET_TAG = '<link rel="stylesheet" href="/style.css" />';
const SCRIPT_TAG = '<script type="module" src="/main.js"></script>';
const HEAD_END = "</head>";
// Mirrors REMOTE_PAGE_META in src/web/main.ts.
const REMOTE_PAGE_META = '<meta name="voice-claude-page" content="remote" />';

const publicDir = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), "..", "public"));
const read = (name) => readFileSync(join(publicDir, name), "utf8");

/**
 * Makes JS safe inside an inline <script>: a `</script` would end the element early, and a
 * `<!--` could put the HTML parser into its escaped script states. Both only occur inside JS
 * strings, regexes or comments, where `<\/` and `\x3C` mean the same characters.
 */
function escapeInlineScript(js) {
  return js
    .replace(/<\/script/gi, (match) => `<\\/${match.slice(2)}`)
    .replace(/<!--/g, "\\x3C!--")
    // The source map is not uploaded next to the page, so do not point at it.
    .replace(/\n?\/\/# sourceMappingURL=\S+\s*$/, "\n");
}

/** Replaces the one occurrence of `tag` in `html`; fails if the page no longer has it. */
function replaceOnce(html, tag, replacement) {
  const at = html.indexOf(tag);
  if (at === -1 || html.indexOf(tag, at + tag.length) !== -1) {
    throw new Error(`build-remote: expected exactly one ${tag} in index.html`);
  }
  return html.slice(0, at) + replacement + html.slice(at + tag.length);
}

let html = read("index.html");
html = replaceOnce(html, HEAD_END, `  ${REMOTE_PAGE_META}\n  ${HEAD_END}`);
html = replaceOnce(html, STYLESHEET_TAG, `<style>\n${read("style.css")}</style>`);
html = replaceOnce(html, SCRIPT_TAG, `<script type="module">\n${escapeInlineScript(read("main.js"))}</script>`);
writeFileSync(join(publicDir, "remote.html"), html);
