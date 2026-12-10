/** The companion page puts the current destination beside Call and ties it to the control. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

it("puts a visible-text destination directly after the start button", () => {
  const html = readFileSync(join(import.meta.dirname, "../../public/index.html"), "utf8");
  const start = /<button id="start"[^>]*>[\s\S]*?<\/button>/.exec(html);

  // The ring hint also describes Call; the destination is named first.
  expect(start?.[0]).toContain('aria-describedby="call-destination start-hint"');
  const afterStart = start === null ? "" : html.slice(start.index + start[0].length);
  expect(afterStart).toMatch(/^\s*<p id="call-destination"[^>]*hidden><\/p>/);
});
