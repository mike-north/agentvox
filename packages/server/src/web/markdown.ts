/**
 * Markdown rendering for the whiteboard, built on `marked`.
 *
 * Board content comes from Claude, not the open web, but is still treated as untrusted markup:
 * raw HTML in the markdown is escaped (shown as text, never interpreted), and links and images
 * are limited to http(s)/mailto/in-page/relative targets so `javascript:` and `data:` URLs
 * degrade to plain text. DOM-free so the rules can be unit tested in Node.
 *
 * @see https://marked.js.org/using_pro#renderer
 */
import { Marked } from "marked";

const SAFE_URL = /^(https?:|mailto:|#|\/)/i;

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

const parser = new Marked({
  renderer: {
    html({ text }): string {
      return escapeHtml(text);
    },
    link({ href, tokens }): string | false {
      return SAFE_URL.test(href) ? false : this.parser.parseInline(tokens);
    },
    image({ href, text }): string | false {
      return SAFE_URL.test(href) ? false : escapeHtml(text);
    },
  },
});

/** Renders markdown to HTML that is safe to assign to `innerHTML` (see module comment). */
export function renderMarkdown(source: string): string {
  return parser.parse(source, { async: false });
}
