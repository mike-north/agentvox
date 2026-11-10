# Agent Vox: agent adapters for Codex (and later others)

Revised on 2026-11-02 with the findings of the
[Codex app-server spike](2026-11-02-codex-app-server-spike.md) (codex-cli 0.144.5). Where the
spike changed the plan, the section says so.

## Why

Agent Vox puts a GPT-Live voice in front of a coding agent the user can see. Today that agent is
always Claude Code. Mike wants the same voice front door for other harnesses, Codex first, with
OpenCode as a likely later case. Codex desktop has its own voice chat, so the target is the
Codex CLI and similar environments that have none.

## What is tied to Claude Code today

Most of the system is agent-neutral already:

- the GPT-Live session, prompt, turn grouping and trigger phrases (`openai/`, `core/`);
- the delegation router, which reaches the agent only through injected functions
  (`DelegationRouterDeps.postToClaude`, `interruptClaude`) and hears from it only as
  `ClaudeEvent`s;
- the laptop page, the phone link and mailbox, and the status stream;
- the `say` tool, which is a plain MCP server (`vox mcp`) with a CLI twin (`vox say`).

Three edges are tied to Claude Code:

1. **Request in.** `claude/inbox.ts` writes to the session's inbox socket
   (`/tmp/cc-socks/<pid>.sock`); `claude/sessions.ts` finds sessions with `claude agents`.
   `claude/interrupt.ts` stops a turn by sending Escape to the terminal.
2. **Activity out.** `claude/hooks-receiver.ts` takes the plugin's hooks, which run `scripts/bridge-hook.sh` to post (Stop,
   PostToolUse, PermissionRequest, Notification) and turns them into `ClaudeEvent`s.
3. **Packaging.** The plugin's `/vox:voice` command, its `hooks.json`, and the band drawn above
   the prompt by the hooks module (a Claude Code mod).

Some names carry the assumption too: `BoundSession.socketPath`, `ClaudeEvent`, `postToClaude`,
the `[agentvox · request <id>]` envelope, and the voice prompt, which names Claude.

## Mike's direction

- **Codex request path: app-server.** `codex app-server` reaches Codex sessions that are already
  open, the way the inbox socket reaches a running Claude Code session. The bridge drives the
  session Mike already has open; it does not own a separate thread.
  _Spike: true only for a TUI started with `--remote` against a shared app-server. A plain
  `codex` runs its app-server in-process with no socket and cannot be attached to afterwards.
  See "Launching Codex" below._
- **A request is the user's turn, not a delegation.** Through the inbox socket a spoken request
  reads like an orchestrating agent calling a subagent (the `[agentvox · request …]` envelope).
  The adapter should use the most direct form each harness offers.
  _Spike: confirmed. `turn/start` and `turn/steer` render in the TUI exactly as typed prompts,
  with no envelope or sender label._
- **One hook command for every harness.** Ship a single hook entry point that every harness's
  hook config calls; it works out which harness invoked it and adapts the payload to the
  bridge's one event shape.
  _Spike: Codex needs no hooks at all, because app-server notifications carry every activity
  event (see below). The shared command stays the design for harnesses whose only activity
  source is hooks: Claude Code today, possibly OpenCode. **Open question for Mike:** keep the
  shared command for Claude Code alone, or drop it until a second hooks-only harness appears._
- **Harness detection from the environment**, using Mike's
  [is-agentic-tui](https://github.com/mike-north/is-agentic-tui) package. The Codex environment
  variables go into is-agentic-tui rather than into this project.
- **Status line instead of the band** where a harness has no mod system. Codex and OpenCode can
  show a status line; that replaces the band above the prompt.

## Proposed shape

### An `AgentAdapter` seam

Rename the Claude-specific types to agent-neutral ones and gather the three edges behind one
interface, with `ClaudeCodeAdapter` as the first implementation and `CodexAdapter` next:

- `post(text)`: deliver a spoken request. Claude: the inbox socket, inside the request envelope.
  Codex: `turn/start` when the thread is idle, `turn/steer` with `expectedTurnId` when a turn is
  running; plain text, no envelope.
- `interrupt()`: stop the current turn. Claude: Escape through tmux or agterm. Codex:
  `turn/interrupt { threadId, turnId }`, no terminal involved.
- `events`: a stream of `AgentEvent`s (turn started, tool progress, permission requested,
  permission withdrawn, turn finished with its final text, idle). Claude: from hooks. Codex: from
  app-server notifications only.
- `answerPermission(id, decision)`: Claude answers by releasing the held hook response; Codex
  replies to the approval request app-server sent.
- `describe()`: label, cwd, and capabilities (can interrupt, permissions by voice).

`DelegationRouterDeps` already matches most of this, so the router should barely change; the work
is renaming and moving `claude/*` behind the interface. The envelope moves out of `core/` into
`ClaudeCodeAdapter`, since only that adapter needs one.

Codex also reports turns the user types in the TUI, which the Claude Code path hears only through
hooks. `AgentEvent` should not assume every turn was started by the bridge.

### The shared hook command (Claude Code)

The hook command reads the event payload on stdin, maps it to an `AgentEvent`, and POSTs it to the
bridge's hook routes (or one neutral `/agent-events` route). It answers on stdout in the harness's
format, which matters for the permission hook. Detection uses is-agentic-tui (`CLAUDECODE=1` for
Claude Code). Claude Code can call the command instead of using `http` hooks, at the cost of one
process start per hook. Whether to build it now depends on the open question above.

### Launching Codex

Because a plain Codex TUI cannot be attached to, the Codex equivalent of `/vox:voice` is a
launcher, not an attach:

1. Ensure an app-server is listening. Prefer `codex app-server daemon start` (the TUI's bare
   `--remote unix://` dials its control socket). The daemon needs Codex's standalone install and
   refused to start under the npm install; the fallback is `codex app-server --listen
ws://127.0.0.1:<port>`, owned by the bridge.
2. Start the TUI in the user's terminal with `codex --remote <url>`.
3. Bind: list `thread/loaded/list`, match a thread to the bound repository with
   `thread/list { cwd }`, then `thread/resume { threadId }` to subscribe. A brand-new thread has
   no rollout until its first turn completes, so `thread/resume` fails with "no rollout"; retry
   after the first `turn/completed`.

An already-open plain `codex` session can only be offered a restart under `--remote`; that is the
known limitation of the Codex path.

### Codex specifics (observed in the spike)

- **Transport.** `--listen ws://` and `--listen unix://` are both WebSocket, one JSON-RPC object per
  text frame; only stdio is JSONL. The bridge uses `ws://127.0.0.1:<port>` and applies the same
  loopback discipline it applies to its own server. No auth is needed on loopback.
- **Never send overrides.** `turn/start` accepts `approvalPolicy`, `sandboxPolicy`, `model` and
  `cwd`, and they stick to the thread for the user's later turns. A spoken request inherits
  whatever the user set in the terminal.
- **Events.** `turn/started` → working; `item/started` of `commandExecution` or `fileChange` → tool
  progress; `thread/status/changed` with `activeFlags: ["waitingOnApproval"]` → blocked;
  `turn/completed` (status `completed`, `interrupted` or `failed`) → finished, with the final text
  from the last `agentMessage` item in phase `final_answer`; `serverRequest/resolved` → permission
  withdrawn.
- **Approvals.** Requests such as `item/commandExecution/requestApproval` go to every subscribed
  client and to the TUI at once. The first answer wins; the others see `serverRequest/resolved`
  and must ignore a late reply's error. Answer with `{ decision: "accept" | "decline" }`.
- **No Codex hooks.** Hooks only add pre-decision approval (a different product) and blocking the
  turn end, neither of which the bridge needs. In 0.144.5 hooks are `[[hooks.<Event>]]` tables in
  `~/.codex/config.toml`, not `hooks.json`.
- **Version risk.** The schema is marked unstable, and newer Codex versions already exist. The
  adapter pins types generated by `codex app-server generate-ts` for the version it was tested
  against, and the spike scripts (`spikes/codex-app-server/`) are rerun before upgrading.

## Order of work

1. ~~Spike: reach an open Codex session through app-server, post a request as the user's input,
   interrupt it, and answer an approval.~~ Done; see the spike report.
2. Introduce `AgentAdapter` and `AgentEvent`; move `claude/*` and the request envelope behind
   `ClaudeCodeAdapter` with no behaviour change (existing tests stay green).
3. `CodexAdapter` on app-server only, with pinned generated protocol types, and tests against
   recorded notification and request fixtures.
4. The Codex launcher: start or find the app-server, start `codex --remote`, bind by repository;
   a Codex `/voice` entry point; the status line.
5. Add Codex (and OpenCode) detection to is-agentic-tui.
6. Depending on the open question: the shared hook command for Claude Code.

## Not yet verified

- The daemon path (`codex app-server daemon` with a bare `--remote unix://` TUI), because the
  standalone install was missing.
- `item/fileChange/requestApproval` and `item/permissions/requestApproval`, which were not
  triggered; their types are in the generated schema.
- Interrupt latency.

## Sources

- [Codex app-server spike](2026-11-02-codex-app-server-spike.md) and `spikes/codex-app-server/`
- Codex hooks: https://learn.chatgpt.com/docs/hooks
- Codex app-server protocol: the README in `openai/codex` under `codex-rs/app-server`, and
  `codex app-server generate-json-schema` / `generate-ts` for the installed version
- is-agentic-tui: https://github.com/mike-north/is-agentic-tui
