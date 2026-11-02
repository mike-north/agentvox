#!/usr/bin/env bash
# Bring the already-open companion page to the front instead of opening another tab.
#
# Usage: focus-page.sh <url> [open-url]
#
# On macOS, each supported browser is asked (via AppleScript) for a tab whose URL starts with
# <url>; the first match is selected and its window raised. When no browser has the page, or off
# macOS, it opens <open-url> (default: <url>) in a fresh tab instead, so the caller can hand a
# variant with query parameters for a first load while matching tabs by the bare address.
set -euo pipefail

URL="${1:?usage: focus-page.sh <url> [open-url]}"
OPEN_URL="${2:-${URL}}"

if command -v osascript >/dev/null 2>&1; then
  # Chromium-family browsers share one scripting dictionary; Safari has its own.
  for app in "Google Chrome" "Arc" "Brave Browser" "Microsoft Edge" "Chromium"; do
    pgrep -xq "${app}" 2>/dev/null || continue
    if osascript - "${app}" "${URL}" <<'APPLESCRIPT' 2>/dev/null; then
on run argv
  set appName to item 1 of argv
  set target to item 2 of argv
  using terms from application "Google Chrome"
    tell application appName
      repeat with w in windows
        set i to 1
        repeat with t in tabs of w
          if (URL of t as string) starts with target then
            set active tab index of w to i
            set index of w to 1
            activate
            return
          end if
          set i to i + 1
        end repeat
      end repeat
    end tell
  end using terms from
  error "no tab"
end run
APPLESCRIPT
      exit 0
    fi
  done
  if pgrep -xq "Safari" 2>/dev/null; then
    if osascript - "${URL}" <<'APPLESCRIPT' 2>/dev/null; then
on run argv
  set target to item 1 of argv
  tell application "Safari"
    repeat with w in windows
      repeat with t in tabs of w
        if (URL of t as string) starts with target then
          set current tab of w to t
          set index of w to 1
          activate
          return
        end if
      end repeat
    end repeat
  end tell
  error "no tab"
end run
APPLESCRIPT
      exit 0
    fi
  fi
fi

if command -v open >/dev/null 2>&1; then
  exec open "${OPEN_URL}"
elif command -v xdg-open >/dev/null 2>&1; then
  exec xdg-open "${OPEN_URL}"
fi
echo "open ${OPEN_URL} in your browser" >&2
exit 1
