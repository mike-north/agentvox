/** The approved device line is small, initially private, and wired to the call's local media only. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const root = join(import.meta.dirname, "../..");
it("provides a hidden device line inside the call page with no picker", () => {
  const html = readFileSync(join(root, "public/index.html"), "utf8");
  expect(html).toMatch(/<p id="audio-devices" class="audio-devices" aria-label="Call audio devices" hidden><\/p>/);
  expect(html.indexOf('id="audio-devices"')).toBeGreaterThan(html.indexOf('id="call"'));
  expect(html.indexOf('id="audio-devices"')).toBeLessThan(html.indexOf('id="notice"'));
  expect(html).not.toMatch(/<select/);
  const css = readFileSync(join(root, "public/style.css"), "utf8");
  expect(css).toMatch(/\.audio-devices\s*\{[^}]*overflow-wrap:\s*anywhere/s);
});
it("feeds the display only from local media and call lifetime, including page departure", () => {
  const main = readFileSync(join(root, "src/web/main.ts"), "utf8");
  expect(main).toContain('audioDevices.setActive(state === "live" || state === "closing")');
  expect(main).toContain("audioDevices.attach(microphone)");
  expect(main).toMatch(/pagehide[^]*audioDevices\.setActive\(false\)/);
});
