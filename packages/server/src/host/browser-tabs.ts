/**
 * Raising the browser tab that already shows the companion page.
 *
 * The page is a per-call transport, so there should be exactly one tab of it. When the
 * terminal (or the start command) wants the page in front, the browser is asked to raise an
 * usable tab at the bridge origin with the companion path (`/` or `/index.html`). The URL may
 * carry a query or fragment. This uses AppleScript on macOS. On other platforms, or when no
 * matching tab can be raised, the result is `false` so the caller can open a fresh tab.
 */
import type { RunCommand } from "../claude/run-command.js";

/**
 * A tab that defers to another (the page's duplicate screen) titles itself with this so the
 * tab holding the call is the one raised; mirrors `web/main.ts`.
 */
const DUPLICATE_TITLE = "see other tab";
/** A tab on a final notice cannot take another call. Its title mirrors `web/main.ts`. */
const ENDED_TITLE = "call ended";
/** Only a page confirming that it offers Call is eligible for idle Ready. Mirrors `web/main.ts`. */
const CALLABLE_TITLE = "Agent Vox · ready to call";
/** A tab has read a current placement and understands the pickup contract. */
const PLACEMENT_TITLE = "Agent Vox · incoming call";

/** Browsers that share Chrome's scripting dictionary; the first running one holding the page wins. */
const CHROMIUM_APPS = ["Google Chrome", "Arc", "Brave Browser", "Microsoft Edge", "Chromium"] as const;

/** Both browser scripts apply the same companion address and tab eligibility rules. */
const COMPANION_TAB_MATCHER = `
on matchesPageURL(tabURL, pageURL)
  considering case
    return (tabURL is pageURL) or (tabURL starts with (pageURL & "?")) or (tabURL starts with (pageURL & "#"))
  end considering
end matchesPageURL

on isCompanionPage(tabURL, target)
  return (my matchesPageURL(tabURL, target)) or (my matchesPageURL(tabURL, target & "index.html"))
end isCompanionPage

on canRaiseTab(tabTitle, duplicateTitle, endedTitle, requiredTitle)
  return (tabTitle does not contain duplicateTitle) and (tabTitle does not contain endedTitle) and (requiredTitle is "" or tabTitle is requiredTitle)
end canRaiseTab
`;

/** Selects the first companion tab of `appName` and raises its window. */
const CHROMIUM_SCRIPT = `${COMPANION_TAB_MATCHER}
on run argv
  set appName to item 1 of argv
  set target to item 2 of argv
  set duplicateTitle to item 3 of argv
  set endedTitle to item 4 of argv
  set requiredTitle to item 5 of argv
  using terms from application "Google Chrome"
    tell application appName
      repeat with w in windows
        set i to 1
        repeat with t in tabs of w
          if my isCompanionPage((URL of t as string), target) and my canRaiseTab((title of t as string), duplicateTitle, endedTitle, requiredTitle) then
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

const SAFARI_SCRIPT = `${COMPANION_TAB_MATCHER}
on run argv
  set target to item 1 of argv
  set duplicateTitle to item 2 of argv
  set endedTitle to item 3 of argv
  set requiredTitle to item 4 of argv
  tell application "Safari"
    repeat with w in windows
      repeat with t in tabs of w
        if my isCompanionPage((URL of t as string), target) and my canRaiseTab((name of t as string), duplicateTitle, endedTitle, requiredTitle) then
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
 * Brings a usable companion tab for `bridgeOrigin` to the front. Resolves `true`
 * when a browser confirmed it raised such a tab, `false` when none is usable or the platform
 * cannot be asked. A browser refusing automation also yields `false` if no other browser succeeds.
 * With `callableOnly`, the tab must announce that it can start a call. Pre-upgrade pages cannot
 * make that promise, even if they show the ordinary title.
 * The caller owns the search's lifetime. Cancellation stops the active command and prevents
 * further browser commands.
 */
export async function focusPage(
  bridgeOrigin: string,
  run: RunCommand,
  platform: NodeJS.Platform = process.platform,
  callableOnly: boolean | "placement" = false,
  signal?: AbortSignal,
): Promise<boolean> {
  if (platform !== "darwin") return false;
  const pageUrl = `${bridgeOrigin}/`;
  const tabTitles = [DUPLICATE_TITLE, ENDED_TITLE, callableOnly === "placement" ? PLACEMENT_TITLE : callableOnly ? CALLABLE_TITLE : ""];
  for (const app of CHROMIUM_APPS) {
    if (signal?.aborted === true) return false;
    if (!(await isRunning(app, run, signal))) continue;
    if (await succeeds(run, ["-e", CHROMIUM_SCRIPT, app, pageUrl, ...tabTitles], signal)) return true;
  }
  if (await isRunning("Safari", run, signal)) {
    if (await succeeds(run, ["-e", SAFARI_SCRIPT, pageUrl, ...tabTitles], signal)) return true;
  }
  return false;
}

async function isRunning(app: string, run: RunCommand, signal?: AbortSignal): Promise<boolean> {
  try {
    signal?.throwIfAborted();
    await run("pgrep", ["-x", app], signal);
    return !signal?.aborted;
  } catch {
    return false;
  }
}

async function succeeds(run: RunCommand, args: readonly string[], signal?: AbortSignal): Promise<boolean> {
  try {
    signal?.throwIfAborted();
    const result = await run("osascript", args, signal);
    return !signal?.aborted && result.includes("focused");
  } catch {
    return false;
  }
}
