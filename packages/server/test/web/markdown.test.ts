/**
 * Tests for the whiteboard markdown renderer's hardening.
 *
 * @see https://marked.js.org/using_pro#renderer
 * @see https://spec.commonmark.org/0.31.2/
 */
import { describe, expect, it } from "vitest";
import { renderMarkdown } from "../../src/web/markdown.js";

describe("renderMarkdown", () => {
  it("renders headings, emphasis and code per CommonMark", () => {
    const html = renderMarkdown("# Title\n\nSome *emphasis* and `code`.");

    expect(html).toContain("<h1>Title</h1>");
    expect(html).toContain("<em>emphasis</em>");
    expect(html).toContain("<code>code</code>");
  });

  it("renders GFM tables", () => {
    expect(renderMarkdown("| a | b |\n|---|---|\n| 1 | 2 |")).toContain("<table>");
  });

  it("escapes raw HTML instead of passing it through", () => {
    const html = renderMarkdown('<script>alert(1)</script>\n\n<img src=x onerror="alert(1)">');

    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;script&gt;");
  });

  it("keeps http links but strips javascript: link targets", () => {
    const safe = renderMarkdown("[docs](https://example.com/a)");
    const unsafe = renderMarkdown("[click](javascript:alert(1))");

    expect(safe).toContain('<a href="https://example.com/a">docs</a>');
    expect(unsafe).not.toContain("javascript:");
    expect(unsafe).toContain("click");
  });

  it("drops images with unsafe sources", () => {
    const html = renderMarkdown("![alt](data:text/html;base64,AAAA)");

    expect(html).not.toContain("<img");
    expect(html).not.toContain("data:");
  });
});
