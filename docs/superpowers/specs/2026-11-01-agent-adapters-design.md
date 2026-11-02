# voice-claude: agent adapters for Codex (and later others)

## Why

voice-claude puts a GPT-Live voice in front of a coding agent the user can see. Today that agent
is always Claude Code. Mike wants the same voice front door for other harnesses, Codex first,
with OpenCode as a likely later case. Codex desktop has its own voice chat, so the target is
the Codex CLI and similar environments that have none.

## What is tied to Claude Code today

Most of the system is agent-neutral already:

- the GPT-Live session, prompt, turn grouping and trigger phrases (`openai/`, `core/`);
- the delegation router, which reaches the agent only through injected functions
  (`DelegationRouterDeps.postToClaude`, `interruptClaude`) and hears from it only as
  `ClaudeEvent`s;
- the laptop page, the phone link and mailbox, and the status stream;
- the `say` and `present` tools, which are a plain MCP server plus a shell fallback.

Three edges are tied to Claude Code:

1. **Request in.** `claude/inbox.ts` writes to the session's inbox socket
   (`/tmp/cc-socks/<pid>.sock`); `claude/sessions.ts` finds sessions with `claude agents`.
   `claude/interrupt.ts` stops a turn by sending Escape to the terminal.
2. **Activity out.** `claude/hooks-receiver.ts` takes Claude Code `http` hooks (Stop,
   PostToolUse, PermissionRequest, Notification) and turns them into `ClaudeEvent`s.
3. **Packaging.** The plugin's `/voice` command, `hooks.json`, and the band drawn above the
   prompt by the hooks module (a Claude Code mod).

Some names carry the assumption too: `BoundSession.socketPath`, `ClaudeEvent`, `postToClaude`,
and the voice prompt, which names Claude.

## Mike's direction

- **Codex request path: app-server.** Drive Codex through `codex app-server` rather than
  typing into a terminal.
- **One hook command for every harness.** Ship a single hook entry point (for example
  `voice-claude-hook <event>`) that both harnesses' hook configs call. It works out which
  harness invoked it and adapts that harness's payload to the bridge's one event shape. A
  thin per-harness hook config is fine; the command it runs is the same.
- **Harness detection from the environment**, using Mike's
  [is-agentic-tui](https://github.com/mike-north/is-agentic-tui) package.
- **Status line instead of the band** where a harness has no mod system. Codex and OpenCode
  can show a status line; that replaces the band above the prompt.

## Proposed shape

### An `AgentAdapter` seam

Rename the Claude-specific types to agent-neutral ones and gather the three edges behind one
interface, with `ClaudeCodeAdapter` as the first implementation and `CodexAdapter` next:

- `post(text)`: deliver a spoken request (Claude: inbox socket; Codex: `turn/start`, or a
  steer into the running turn if one is active).
- `interrupt()`: stop the current turn (Claude: Escape; Codex: `turn/interrupt`).
- `events`: a stream of `AgentEvent`s (turn finished, tool progress, permission requested,
  idle), fed by hooks, by the app-server's notifications, or both.
- `answerPermission(id, decision)`: Claude answers by releasing the held hook response; Codex
  app-server answers the approval request it sent the client.
- `describe()`: label, cwd, and what it can do (interrupt or not, permissions by voice or not).

`DelegationRouterDeps` already matches most of this, so the router should barely change; the
work is renaming and moving `claude/*` behind the interface.

### The shared hook command

The hook command reads the event payload on stdin, picks the harness, maps the payload to an
`AgentEvent`, and POSTs it to the bridge's existing hook routes (or one neutral `/agent-events`
route). It answers on stdout in that harness's format, which matters for the permission hook.

Detection, strongest signal first:

1. The payload itself. Codex marks `turn_id` and `model` as Codex-specific fields on its hook
   input; Claude Code's payloads carry neither.
2. The environment, via is-agentic-tui (`CLAUDECODE=1` for Claude Code).

The payload has to come first because the environment is ambiguous. Codex sets
`CLAUDE_PLUGIN_ROOT` and `CLAUDE_PLUGIN_DATA` in hook processes for compatibility with Claude
Code plugins, so a check on those would misread Codex as Claude. is-agentic-tui has no Codex or
OpenCode signal yet; adding one there is a small, separate change.

Claude Code can call the command instead of using `http` hooks, so both harnesses go through the
same path. This costs a process start per hook, which is negligible at hook rates.

### Codex specifics (from current docs; to verify in a spike)

- Hooks: Codex supports `PreToolUse`, `PermissionRequest`, `PostToolUse`, `Stop`, `SessionStart`
  and others in `~/.codex/hooks.json` or `<repo>/.codex/hooks.json`, as `command` handlers
  only (no `http`). Stop receives `last_assistant_message`. A PermissionRequest hook allows or
  denies through `hookSpecificOutput.decision.behavior`. Early versions fired tool hooks only
  for Bash.
- app-server: JSON-RPC over stdio JSONL (WebSocket is experimental). `thread/start` or
  `thread/resume`, then `turn/start` with input; `turn/interrupt` stops a turn; output streams
  as `item/agentMessage/delta`; approvals arrive as requests the client must answer. The schema
  is documented as unstable.

## The open question: a visible session

The original design rests on Mike watching and typing into the same session the voice drives.
With Claude Code that works because the inbox socket reaches an interactive session. With Codex,
the bridge would most likely own the thread through app-server, so the terminal Mike watches is
a different client, if there is one at all. The spike has to answer one of:

- the Codex TUI and an app-server client can share a thread live (attach to a running session);
- the bridge owns the thread and Mike watches it in a viewer we provide (the laptop page could
  show the turn stream);
- the bridge resumes Mike's TUI thread by id (`thread/resume`) between his turns, accepting that
  two clients do not see each other live.

Which of these is acceptable is Mike's call, and it decides how much of the "visible session"
promise carries over to Codex.

## Order of work

1. Spike: drive a Codex thread from a script with app-server (start, turn, interrupt, an
   approval), and check whether a running TUI sees the turns.
2. Introduce `AgentAdapter` and `AgentEvent`; move `claude/*` behind `ClaudeCodeAdapter` with no
   behaviour change (existing tests stay green).
3. The shared hook command with payload-first detection; switch Claude Code's `hooks.json` to it.
4. `CodexAdapter` on app-server plus Codex hooks; a `/voice` launcher for Codex; the status line.
5. Add Codex (and OpenCode) detection to is-agentic-tui.

## Sources

- Codex hooks: https://learn.chatgpt.com/docs/hooks
- Codex app-server protocol (third-party guide; the official README is in `openai/codex` under
  `codex-rs/app-server`): https://codex.danielvaughan.com/2026/04/15/codex-app-server-complete-guide/
- is-agentic-tui: https://github.com/mike-north/is-agentic-tui
