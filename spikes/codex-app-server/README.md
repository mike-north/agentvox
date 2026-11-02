# Codex app-server spike

Throwaway scripts behind `docs/superpowers/specs/2026-11-02-codex-app-server-spike.md`.
They prove that a script can drive a Codex TUI session the user already has open, through
`codex app-server`. Nothing here is product code; it has no tests and no build step.

Verified with codex-cli 0.144.5 and Node 24. Plain `.mjs`, no dependencies: the client uses
Node's global `WebSocket`.

## Setup

The TUI's own in-process app-server is not reachable from outside (see the findings doc). The
TUI has to be started against a shared app-server with `--remote`. Run everything from a scratch
git repository, never from this one:

```sh
SCRATCH=$(mktemp -d)/codex-scratch && git -C "$(dirname "$SCRATCH")" init -q "$SCRATCH"
tmux -L voxspike new-session -d -s codex -x 160 -y 45 -c "$SCRATCH" \
  "codex app-server --listen ws://127.0.0.1:7788"
tmux -L voxspike new-window -t codex -n tui -c "$SCRATCH" \
  "codex --remote ws://127.0.0.1:7788 -m gpt-5.6-sol -c 'projects.\"$SCRATCH\".trust_level=\"trusted\"'"
```

Answer the update and trust prompts in the TUI (`tmux -L voxspike attach -t codex`, or
`send-keys`). The model flag matters only because the account's default model needed a newer
Codex at the time.

## Scripts

All take `--url ws://127.0.0.1:7788` (default) and pick the first entry of `thread/loaded/list`
unless `--thread ID` is given. Notifications are echoed to stderr; TUI snapshots
(`tmux capture-pane`) go to stdout.

| Script                               | What it shows                                                                                                                                                  |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `probe.mjs`                          | Q1: `initialize`, `thread/loaded/list` (threads other clients hold open), `thread/list --cwd`, `model/list`.                                                   |
| `spike.mjs post`                     | Q2/Q3: `thread/resume`, `turn/start` as the user, `item/agentMessage/delta` stream, `turn/completed`.                                                          |
| `spike.mjs interrupt`                | Q4: a long turn, then `turn/interrupt` after the first delta.                                                                                                  |
| `spike.mjs approve allow\|deny\|tui` | Q5: a command that needs approval; answer `item/commandExecution/requestApproval` from the script, or press `y` in the TUI and watch `serverRequest/resolved`. |
| `spike.mjs steer "text"`             | `turn/steer` into a turn that is already running (start a long one in the TUI first).                                                                          |
| `spike.mjs watch [s]`                | Print every notification for a while; type in the TUI meanwhile.                                                                                               |
| `read-thread.mjs`                    | `thread/read` with turns and items, to check what the history holds after a steer or interrupt.                                                                |

```sh
node spikes/codex-app-server/probe.mjs
node spikes/codex-app-server/spike.mjs post "Reply with exactly the single word: pong"
node spikes/codex-app-server/spike.mjs interrupt
node spikes/codex-app-server/spike.mjs approve allow
node spikes/codex-app-server/spike.mjs approve deny
```

`spike.mjs approve` passes `approvalPolicy: "untrusted"` and `approvalsReviewer: "user"` on
`turn/start`. Those overrides stick to the thread (`thread/settings/updated`), so the TUI keeps
them for later turns; a real adapter must not do this.

## Protocol reference

`codex app-server generate-ts --out DIR` and `generate-json-schema --out DIR` write the real
protocol for the installed version. The method names used here were taken from
`ClientRequest.json`, `ServerRequest.json` and `ServerNotification.json`, not from docs.

## Cleanup

```sh
tmux -L voxspike kill-server
```

That ends the TUI and the app-server. Do not touch port 7331; that is the voice bridge.
