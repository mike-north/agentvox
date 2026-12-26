---
name: preview-companion-page
description: Preview the Agent Vox companion page (packages/server/public) as a static page for visual and CSS work, without a bridge, microphone or OpenAI call, and force its states (listening, replying, muted, pipeline warnings, transcript open, dark theme) from JavaScript. Use when changing the page's markup, styles or visualiser, taking screenshots of it, or checking a layout at phone width.
metadata:
  internal: true
---

# Preview the companion page

The page is plain static files: `packages/server/public/index.html`, `style.css`, and the
bundled `main.js`. Without a bridge its `/api/*` calls fail, which leaves it in the "Not in a
call" state, a good base to force other states onto. Nothing here touches a live call.

## 1. Build and serve

```bash
pnpm --filter agentvox build:web
```

```bash
python3 -m http.server 7400 --bind 127.0.0.1 --directory packages/server/public
```

Open `http://127.0.0.1:7400/` in the browser pane. Use a port other than 7331, so you never
collide with a running bridge. After editing `src/web/`, rerun `build:web` and reload;
`style.css` and `index.html` edits need only a reload.

## 2. Force a state

Rendering sets data attributes from one derived view; with no bridge, nothing re-renders, so
attributes you set stay put. Run these in the page:

```js
// Visualiser: "quiet" | "hearing" | "replying"
document.getElementById("viz").dataset.mode = "replying";
// Voice model: "none" | "active" | "standby"
document.getElementById("viz").dataset.inference = "standby";
// What the call is doing: "none" | "listening" | "working" | "permission" | "moving"
document.getElementById("viz").dataset.activity = "permission";
// Status line: tone "pending" | "hearing" | "replying" | "muted" | "problem" | "standby" | "attention"
const status = document.getElementById("status");
status.dataset.tone = "hearing";
document.getElementById("status-text").textContent = "Listening";
// Claude working: the wheel's reel turns
document.getElementById("wheel").dataset.reel = "turning";
// Pipeline nodes mic | voice | bridge | session: "off" | "connecting" | "on" | "warning" | "unknown"
document.querySelector('[data-node="session"]').dataset.state = "warning";
// Transcript sheet open
document.getElementById("sheet").hidden = false;
document.body.classList.add("sheet-open");
// Theme: "light" | "dark"; delete the attribute to follow the system
document.documentElement.dataset.theme = "dark";
```

The full set of states and how they combine is in `src/web/call-view.ts` (`deriveCallView`);
prefer states that view can actually produce.

## 3. Check

- Phone width (375px) as well as desktop, and both themes.
- Structural page tests (`test/web/*-page.test.ts`) still pass: `pnpm test`.
- Real audio behavior (meters, speaking detection) needs a real call; use the
  `vox-dev:run-agentvox-locally` skill for that.
