/**
 * The shared Chrome launcher's guarantees. Chrome is never started here (a test must not open a
 * browser or make a sound); the command line the launcher would run is what is asserted.
 *
 * @see https://peter.sh/experiments/chromium-command-line-switches/#mute-audio
 */
import { describe, expect, it } from "vitest";
import { chromeArgs, MUTE_AUDIO } from "../../e2e/harness/headless-chrome.js";

describe("chromeArgs", () => {
  // Bug: headless Chrome played the page's audio out of the machine's speakers, so a check's
  // stand-in voice (a continuous tone) was heard on the person's laptop.
  it("regression: always mutes, with no caller input", () => {
    expect(chromeArgs({ profileDir: "/p" })).toContain("--mute-audio");
    expect(MUTE_AUDIO).toBe("--mute-audio");
  });

  it("mutes whatever extra flags and url a caller passes, and puts the launcher's flags after the caller's", () => {
    const args = chromeArgs({ profileDir: "/p", args: ["--use-file-for-fake-audio-capture=/r.wav", "--some-flag=1"], url: "http://127.0.0.1:1/" });
    expect(args).toContain("--mute-audio");
    expect(args.indexOf("--mute-audio")).toBeGreaterThan(args.indexOf("--some-flag=1"));
    expect(args.indexOf("--user-data-dir=/p")).toBeGreaterThan(args.indexOf("--some-flag=1"));
    expect(args.at(-1)).toBe("http://127.0.0.1:1/");
  });

  it.each(["--mute-audio", "--mute-audio=false", "--user-data-dir=/home/me/profile", "--remote-debugging-port=9222", "--headless=old"])(
    "refuses a caller trying to set the launcher-owned flag %s",
    (flag) => {
      expect(() => chromeArgs({ profileDir: "/p", args: [flag] })).toThrow(/belongs to the launcher/);
    },
  );

  // Bug: `--` ends Chrome's switch parsing, turning --mute-audio into a positional argument; and
  // single-dash forms are read as switches, so `-user-data-dir=/x` overrode the scratch profile.
  it.each(["--", "-user-data-dir=/x", "-mute-audio", "-headless", "-remote-debugging-port=9222", "--user-data-dir", "--mute-audio=0", "positional", "--bad name"])(
    "regression: refuses the caller arg %s that could defeat the mute or the profile",
    (arg) => {
      expect(() => chromeArgs({ profileDir: "/p", args: [arg] })).toThrow(/headless-chrome:/);
    },
  );

  it("refuses a url that could be read as a flag", () => {
    expect(() => chromeArgs({ profileDir: "/p", url: "-user-data-dir=/x" })).toThrow(/url/);
  });

  it("runs headless in the caller's scratch profile with fake media devices and no first-run prompts", () => {
    expect(chromeArgs({ profileDir: "/run/chrome" })).toEqual(
      expect.arrayContaining(["--headless=new", "--user-data-dir=/run/chrome", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--no-first-run", "about:blank"]),
    );
  });

  it("passes a caller's fake capture file through", () => {
    expect(chromeArgs({ profileDir: "/p", args: ["--use-file-for-fake-audio-capture=/run/request.wav"] })).toContain("--use-file-for-fake-audio-capture=/run/request.wav");
  });
});
