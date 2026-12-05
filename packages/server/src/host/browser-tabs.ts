/**
 * Raising the browser tab that already shows the companion page.
 *
 * The page is a per-call transport, so there should be exactly one tab of it. When the
 * terminal (or the start command) wants the page in front, the browser is asked to raise an
 * existing tab at the bridge origin with the companion path (`/` or `/index.html`). The page URL
 * may carry a query or fragment. This uses AppleScript on macOS. On other platforms, or when
 * no browser holds the page, the result is `false` and the caller opens a fresh tab.
 */
import type { RunCommand } from "../claude/run-command.js";

/**
 * A tab that defers to another (the page's duplicate screen) titles itself with this so the
 * tab holding the call is the one raised; mirrors `web/main.ts`.
 */
const DUPLICATE_TITLE = "see other tab";

/** Browsers that share Chrome's scripting dictionary; the first running one holding the page wins. */
const CHROMIUM_APPS = ["Google Chrome", "Arc", "Brave Browser", "Microsoft Edge", "Chromium"] as const;

/** Both browser scripts accept the same addresses the HTTP server serves the companion at. */
const COMPANION_URL_MATCHER = `
on matchesPageURL(tabURL, pageURL)
  considering case
    return (tabURL is pageURL) or (tabURL starts with (pageURL & "?")) or (tabURL starts with (pageURL & "#"))
  end considering
end matchesPageURL

on isCompanionPage(tabURL, target)
  return (my matchesPageURL(tabURL, target)) or (my matchesPageURL(tabURL, target & "index.html"))
end isCompanionPage
`;

/** Selects the first companion tab of `appName` and raises its window. */
const CHROMIUM_SCRIPT = `${COMPANION_URL_MATCHER}
on run argv
  set appName to item 1 of argv
  set target to item 2 of argv
  set skipTitle to item 3 of argv
  using terms from application "Google Chrome"
    tell application appName
      repeat with w in windows
        set i to 1
        repeat with t in tabs of w
          if my isCompanionPage((URL of t as string), target) and (title of t as string) does not contain skipTitle then
            set active tab index of w to i
            set index of w to 1
            activate
            return "focused"
          end if
          set i to i + 1
        end repeat
      end repeat
    end tell
  end using terms from
  error "no tab"
end run`;

const SAFARI_SCRIPT = `${COMPANION_URL_MATCHER}
on run argv
  set target to item 1 of argv
  set skipTitle to item 2 of argv
  tell application "Safari"
    repeat with w in windows
      repeat with t in tabs of w
        if my isCompanionPage((URL of t as string), target) and (name of t as string) does not contain skipTitle then
          set current tab of w to t
          set index of w to 1
          activate
          return "focused"
        end if
      end repeat
    end repeat
  end tell
  error "no tab"
end run`;

/**
 * Brings the tab showing the companion page for `bridgeOrigin` to the front. Resolves `true`
 * when a browser confirmed it raised such a tab, `false` when none has the page or the platform
 * cannot be asked. A browser refusing automation also yields `false` if no other browser succeeds.
 */
export async function focusPage(
  bridgeOrigin: string,
  run: RunCommand,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (platform !== "darwin") return false;
  const pageUrl = `${bridgeOrigin}/`;
  for (const app of CHROMIUM_APPS) {
    if (!(await isRunning(app, run))) continue;
    if (await succeeds(run, ["-e", CHROMIUM_SCRIPT, app, pageUrl, DUPLICATE_TITLE])) return true;
  }
  if (await isRunning("Safari", run)) {
    if (await succeeds(run, ["-e", SAFARI_SCRIPT, pageUrl, DUPLICATE_TITLE])) return true;
  }
  return false;
}

async function isRunning(app: string, run: RunCommand): Promise<boolean> {
  try {
    await run("pgrep", ["-x", app]);
    return true;
  } catch {
    return false;
  }
}

async function succeeds(run: RunCommand, args: readonly string[]): Promise<boolean> {
  try {
    return (await run("osascript", args)).includes("focused");
  } catch {
    return false;
  }
}
