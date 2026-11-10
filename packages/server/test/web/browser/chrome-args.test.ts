/**
 * The device-follow check must never be heard: its stand-in for the voice model plays a
 * continuous tone, so the Chrome it starts runs with audio muted, and the runner starts Chrome
 * only with these arguments.
 *
 * @see https://peter.sh/experiments/chromium-command-line-switches/#mute-audio
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { deviceFollowChromeArgs } from "./chrome-args.js";

it("regression: the device-follow check's Chrome runs with its audio muted", () => {
  expect(deviceFollowChromeArgs("/profile")).toContain("--mute-audio");
});

it("keeps the check's Chrome on its own profile and fake devices", () => {
  const args = deviceFollowChromeArgs("/profile");
  expect(args).toContain("--user-data-dir=/profile");
  expect(args).toContain("--use-fake-device-for-media-stream");
  expect(args).toContain("--headless=new");
});

it("starts Chrome only with those arguments", () => {
  const runner = readFileSync(join(import.meta.dirname, "device-follow.mjs"), "utf8");
  expect(runner).toMatch(/spawn\(\s*CHROME,\s*deviceFollowChromeArgs\(profile\),/);
  expect(runner.match(/spawn\(/g)).toHaveLength(1);
  expect(runner).not.toContain('"--headless');
});
