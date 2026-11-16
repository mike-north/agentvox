---
name: run-agentvox-locally
description: Build Agent Vox from this checkout and run it end to end against a Claude Code session - put `vox` on PATH, start the bridge and the call with Call (or /agentvox:vox) or `vox start`, open the companion page, read the bridge log, and pick up changes (reload the page vs restart the bridge vs reinstall the plugin). Use when asked to run, try, smoke-test or debug Agent Vox locally, or when a change needs checking in the real app.
metadata:
  internal: true
---

# Run Agent Vox locally

Read `.claude/rules/live-bridge.md` first: a bridge already on port 7331 may be carrying a call.

## 1. Build and put `vox` on PATH

```bash
pnpm install
pnpm build
```

`vox` must be on `PATH` (the plugin command cannot find the server relative to its cached copy).
Link the checkout's script; it follows the link back to this build:

```bash
ln -sfn "$PWD/packages/server/bin/vox" "$(dirname "$(which pnpm)")/vox"
```

Check with `vox --version`. The plugin and MCP server installs are in CONTRIBUTING.md's
setup; skip them if `claude plugin list` already shows `vox` and `claude mcp list` shows
`vox`.

## 2. Keys

The bridge reads `~/.agentvox/.env` (`OPENAI_API_KEY`, `OPENAI_PROJECT_ID`), never a `.env` in the repository. Check that
they are set without printing them (see `.claude/rules/secrets.md`). Without a key the bridge,
hooks and page still run, but no call can start.

## 3. Start or rebind

- **From the session to be voiced:** the user presses Call on the bar above the prompt, or runs
  `/agentvox:vox` (the same action, answered by the plugin's hooks module). It starts the bridge in
  the background if none is running, places the call from that session, and raises or opens the
  page, which starts the call. With a call up in another session it asks the user first. Agents
  cannot run it for the user (it is not model-invocable).
- **By hand, for a second bridge:** `vox start --port 7400 --no-open` binds to the single Claude
  Code session in the current directory (`--session <name|id|pid>` picks another). Open
  `http://127.0.0.1:7400/` yourself; `VOX_PORT=7400 vox say "…"` speaks through it.

Health and state:

```bash
curl --unix-socket "$HOME/.agentvox/run/7331.sock" -s http://127.0.0.1/api/health
```

```bash
curl --unix-socket "$HOME/.agentvox/run/7331.sock" -s 'http://127.0.0.1/api/surface/snapshot?host=cli&role=launcher&surfaceId=diagnostic'
```

## 4. Logs

A bridge started by Call or `/agentvox:vox` appends to `~/.agentvox/server.log`. Its first lines say which
`.env` was read, whether remote links are on, and which keys are missing.

```bash
tail -n 50 ~/.agentvox/server.log
```

## 5. Pick up a change

| Changed                 | Do                                                                                             |
| ----------------------- | ---------------------------------------------------------------------------------------------- |
| `src/web/` or `public/` | `pnpm build`, reload the page (ends the call; ask first).                                      |
| Other server `src/`     | `pnpm build`, then, **with the user's go-ahead**, stop the bridge (`vox stop`) and press Call. |
| `bin/vox`               | Nothing; the next run uses it.                                                                 |
| The plugin directory    | Reinstall the plugin from the local marketplace and start a new Claude Code session.           |

To stop a bridge (only once the user agreed): `vox stop`, with `VOX_PORT` set for a bridge on another
port. It refuses while a call is up; `vox stop --hang-up` ends the call first, which only the user
may decide.

Run `vox stop` before updating the server and plugin. A bridge from before private sockets cannot
be inspected or stopped by the updated `vox`; return to the terminal where it was started and ask
the person on the call before stopping it there.
