# Codex app-server spike: driving an open Codex TUI from a script

Step 1 of the order of work in
[the agent adapters design](2026-11-01-agent-adapters-design.md). Scripts and run instructions
are in `spikes/codex-app-server/`. Everything below was observed on codex-cli 0.144.5 (macOS,
Node 24) against a TUI running in tmux in a throwaway git repository; nothing was taken from
docs. The protocol was read from `codex app-server generate-json-schema` and `generate-ts`.

## Summary

The bridge can drive a Codex TUI session the user already has open, with one condition: the TUI
must have been started with `--remote` against a shared app-server. A TUI started plainly runs
its app-server in-process and exposes no socket, so nothing can attach to it after the fact.
Given that, every capability the adapter needs works through JSON-RPC alone: posting as the
user, steering a running turn, streaming the reply, interrupting, and answering approvals, with
the TUI reflecting each one. app-server notifications also carry every hook event and tool
item, so Codex hooks are not needed for activity.

| #   | Question  | Result                                                                                             |
| --- | --------- | -------------------------------------------------------------------------------------------------- |
| 1   | Attach    | Partially: works only for a TUI started with `--remote`; no attach to a plain TUI.                 |
| 2   | Post      | Works: `turn/start` shows in the TUI as the user's own `›` prompt; `turn/steer` too.               |
| 3   | Stream    | Works: deltas, items, hook runs and `turn/completed`, for turns started by either side.            |
| 4   | Interrupt | Works: `turn/interrupt` ends the turn as `interrupted`; the TUI prints "Conversation interrupted". |
| 5   | Approvals | Works: the client gets the approval request alongside the TUI; either side's answer resolves both. |
| 6   | Hooks     | Not needed for activity; still useful only if the adapter must gate something hooks can gate.      |

## 1. Attach

**Partially works.** A client can reach a TUI session that is already open, but only if that
TUI was launched against a shared app-server.

What was tried:

- A plain `codex` TUI (with the user's `tui_app_server = true` feature on) runs its app-server
  inside the TUI process. `lsof -U` on that process showed no listening socket, only client
  connections to its MCP children. There is no flag to expose it later. A standalone app-server
  on the same machine saw that TUI's thread on disk (`thread/list` returned it with
  `status: notLoaded`) but could not join it: `thread/resume` by id would load a second copy
  from the rollout, which is a fork, not an attach.
- `codex --remote ws://127.0.0.1:7788` connects the TUI to an app-server started with
  `codex app-server --listen ws://127.0.0.1:7788`. A second client on the same server then sees
  the TUI's thread in `thread/loaded/list` immediately, before the user has typed anything.
  `--remote` also takes `unix://PATH` and `wss://`.
- `codex app-server daemon start` is the product's way to run that shared server (the TUI's
  bare `--remote unix://` dials its control socket at
  `~/.codex/app-server-control/app-server-control.sock`). On this machine it refused to start:
  it requires the standalone install at `~/.codex/packages/standalone/current/codex`, which the
  npm install does not provide. The spike ran `codex app-server --listen` directly instead; the
  daemon is only a supervisor for the same process.
- `codex app-server proxy --sock PATH` is a stdio relay to the daemon socket. It exited
  silently against the spike's `unix://` listener, so it was not used.

Transport: `--listen ws://` and `--listen unix://` are both WebSocket, one JSON-RPC object per
text frame (the unix listener answers an HTTP 101 upgrade and closes raw JSONL without reply).
Only stdio is JSONL. Node's global `WebSocket` cannot dial a unix socket, so the spike used the
loopback `ws://` listener. No auth is required on loopback; `--ws-auth` exists for non-loopback.

Discovery and selection:

```json
{"id":1,"method":"initialize","params":{"clientInfo":{"name":"vox-spike","title":"Agent Vox spike","version":"0.0.0"},"capabilities":{"experimentalApi":true,"requestAttestation":false}}}
{"method":"initialized","params":{}}
{"id":2,"method":"thread/loaded/list","params":{}}
→ {"data":["01a19d93-89b1-7a43-934f-046eb8b6c63b"],"nextCursor":null}
{"id":3,"method":"thread/list","params":{"limit":5,"cwd":"/path/to/repo"}}
→ {"data":[{"id":"…","cwd":"…","source":"cli","status":{"type":"notLoaded"},"preview":"…"}]}
{"id":4,"method":"thread/resume","params":{"threadId":"01a19d93-…"}}
→ {"thread":{…,"status":{"type":"idle"},"turns":[…]},"approvalPolicy":"on-request","approvalsReviewer":"auto_review","model":"gpt-5.6-sol","cwd":"…"}
```

`thread/loaded/list` is the attach primitive: it lists threads held in memory by this
app-server, which with one shared server means "sessions some TUI has open". `thread/list`
filters by `cwd` and `sourceKinds` (`cli`, `vscode`, `appServer`, `subAgent`…), so the bridge
can match a loaded id to the repository it is bound to. `thread/resume` on a loaded id rejoins
it (the type comment says so, and no fork was observed) and is what subscribes the connection
to that thread's notifications.

Surprises:

- A freshly opened TUI thread is loaded but has no rollout on disk until its first turn
  completes, and `thread/resume` rejects it with `no rollout found for thread id`. `turn/start`
  on the loaded id still works, but without the resume the client receives only
  `thread/status/changed` for that turn, not the item stream. The adapter should retry
  `thread/resume` after the first `turn/completed`.
- `thread/resume` reports `approvalsReviewer: auto_review` for the TUI thread while the user's
  config says `guardian_subagent`; the TUI maps it.

## 2. Post as the user

**Works.** `turn/start` with a text input appears in the TUI exactly as a typed prompt, on the
`›` line, followed by `• Working (1s • esc to interrupt)`. There is no envelope, no sender
label, and the thread history records it as a `userMessage` item.

```json
{"id":5,"method":"turn/start","params":{"threadId":"01a19d93-…","input":[{"type":"text","text":"Reply with exactly the single word: pong","text_elements":[]}]}}
→ {"turn":{"id":"01a19d97-2074-…","status":"inProgress","items":[],…}}
```

TUI after the call:

```
› Reply with exactly the single word: pong
• pong
```

`turn/steer` injects into a turn that is already running. With the TUI counting to 3000, the
steer landed at the next model boundary; the TUI showed it as another `›` prompt inside the same
turn, and the model stopped counting and answered `steered`. `thread/read` shows the turn's
items as `userMessage, agentMessage, userMessage, agentMessage`.

```json
{"id":6,"method":"turn/steer","params":{"threadId":"01a19d93-…","expectedTurnId":"01a19d9c-2011-…","input":[{"type":"text","text":"Stop counting right now and instead reply with exactly the word: steered","text_elements":[]}]}}
→ {"turnId":"01a19d9c-2011-…"}
```

Surprise: `turn/start` accepts `approvalPolicy`, `approvalsReviewer`, `sandboxPolicy`, `model`
and `cwd` overrides, and they **stick to the thread** (`thread/settings/updated` fires and the
TUI uses them for the user's own later turns). The adapter must send none of them; a spoken
request should inherit whatever the user set in the terminal.

`text_elements: []` is required by the schema even when empty. `clientUserMessageId` is
optional and would let the adapter correlate its own `userMessage` item.

## 3. Stream

**Works**, for turns the bridge starts and for turns the user types in the TUI, once the
connection has done `thread/resume`. Observed order for one spoken request with a shell command:

```
thread/status/changed      {"status":{"type":"active","activeFlags":[]}}
turn/started               {"turn":{"id":…,"status":"inProgress"}}
hook/started|completed     eventName userPromptSubmit
item/started|completed     userMessage
item/started               agentMessage phase "commentary"
item/agentMessage/delta    {"threadId","turnId","itemId","delta":"Running the exact command now."}
item/completed             agentMessage
hook/started|completed     preToolUse (one per configured hook)
thread/status/changed      {"status":{"type":"active","activeFlags":["waitingOnApproval"]}}   ← only when approval is needed
item/started               commandExecution {"command":"/bin/zsh -lc 'uname -a'","cwd":…}
item/completed             commandExecution
hook/started|completed     postToolUse
item/started               agentMessage phase "final_answer"
item/agentMessage/delta    …
item/completed             agentMessage {"text":"<full text>"}
thread/tokenUsage/updated, account/rateLimits/updated, turn/moderationMetadata
hook/started|completed     stop (one per configured hook)
thread/status/changed      {"status":{"type":"idle"}}
turn/completed             {"turn":{"id":…,"status":"completed"}}
```

A turn typed in the TUI while the spike's `watch` mode ran produced the same stream (799
deltas, `turn/started`, `turn/completed`), so the bridge hears the user's own terminal
activity too, which the Claude Code path gets only through hooks. `turn/completed` carries the
turn status (`completed`, `interrupted`, `failed`) and `items: []` with `itemsView:
"notLoaded"`; the final text is in the last `item/completed` of type `agentMessage`, phase
`final_answer`. `thread/status/changed` with `activeFlags: ["waitingOnApproval"]` is the cheap
"blocked on the user" signal.

Every notification carries `threadId`, so one connection can follow several TUIs.

## 4. Interrupt

**Works.**

```json
{"id":7,"method":"turn/interrupt","params":{"threadId":"01a19d93-…","turnId":"01a19d97-4b24-…"}}
→ {}
```

Deltas stopped, `thread/status/changed` went to `idle`, and `turn/completed` arrived with
`status: "interrupted"`. The TUI printed:

```
  144
■ Conversation interrupted - tell the model what to do differently. Something went wrong? Hit `/feedback` to report the issue.
```

The turn id is needed; the adapter has it from `turn/started` (also for turns the user
started in the TUI). No terminal keystroke is involved, unlike the Escape sent through tmux or
agterm for Claude Code.

## 5. Approvals

**Works**, both ways, and the TUI stays consistent.

Setup note: under `approvalPolicy: "untrusted"` the built-in trusted list (`uname`, `ls`,
`cat`…) runs with no request at all; the spike had to ask for a file write. Under the user's
`on-request` policy with `workspace-write` sandbox, approvals come up only when the model asks
or leaves the workspace.

The server sends a JSON-RPC **request** (it has an `id`) to every connection subscribed to the
thread, and the TUI renders its own prompt at the same moment:

```json
{"id":0,"method":"item/commandExecution/requestApproval","params":{"threadId":"…","turnId":"…","itemId":"exec-fadfae28-…","startedAtMs":1793645485739,"environmentId":"local","command":"/bin/zsh -lc \"printf 'vox-spike\\n' > approval-test.txt && cat approval-test.txt\"","cwd":"…","commandActions":[{"type":"unknown","command":"…"}],"proposedExecpolicyAmendment":["/bin/zsh","-lc","…"],"availableDecisions":["accept",{"acceptWithExecpolicyAmendment":{…}},"cancel"]}}
```

TUI while the request was pending:

```
  Would you like to run the following command?
  Environment: local
  $ printf 'vox-spike\n' > approval-test.txt && cat approval-test.txt
› 1. Yes, proceed (y)
  2. Yes, and don't ask again for commands that start with `printf …` (p)
  3. No, and tell Codex what to do differently (esc)
```

- **Allow** from the client: `{"id":0,"result":{"decision":"accept"}}`. The TUI prompt
  disappeared, `serverRequest/resolved {"threadId","requestId":0}` was broadcast, the command
  ran, and the TUI showed `• Ran printf … └ vox-spike`.
- **Deny** from the client: `{"result":{"decision":"decline"}}`. The TUI showed
  `• Ran … └ (no output)` and the model answered "Command rejected; no output."; the turn still
  completed normally. `decline` is accepted although `availableDecisions` listed only `accept`,
  `acceptWithExecpolicyAmendment` and `cancel`.
- **Answered in the TUI** (`y`) while the client held the request: the client received
  `serverRequest/resolved` for that request id, the TUI printed `✔ You approved codex to run …
this time`, and the client's late `decline` was ignored without an error. So the adapter must
  treat `serverRequest/resolved` as "withdraw this permission from the voice side" and may
  answer late safely.

Other server requests the adapter will see: `item/fileChange/requestApproval` (same shape,
decisions `accept | acceptForSession | decline | cancel`), `item/permissions/requestApproval`
(a `RequestPermissionProfile`), `item/tool/requestUserInput` and `mcpServer/elicitation/request`.
Only the first two map onto the bridge's allow/deny vocabulary.

## 6. Hooks

**Not needed for activity.** Everything the Claude Code adapter gets from hooks arrived as
app-server notifications: tool items (`commandExecution`, `fileChange`, `mcpToolCall` …), turn
end with the final message, and the permission request itself as a server request. The server
even reports each configured hook running (`hook/started`, `hook/completed` with `eventName`
`sessionStart | userPromptSubmit | preToolUse | postToolUse | permissionRequest | stop | …`),
and `hooks/list` returns the configured hooks with their commands.

What hooks still offer that the protocol does not:

- A `PermissionRequest` hook can decide **before** the user is asked, with no request reaching
  any client. That is a different product (auto-approval), not what the bridge does.
- A `Stop` hook can block the turn end. The bridge does not need that.
- Hooks run with no bridge connected. But a hook can only POST what the bridge would have seen
  on the socket anyway, and the bridge is useless without a connection.

Also observed: in 0.144.5 the user's hooks live in `~/.codex/config.toml` as
`[[hooks.SessionStart]]`-style tables with `command` handlers (the `hooks.json` path in the
design doc was not present), and the hooks trust state is hashed per entry. A hook that returns
malformed JSON is shown in the TUI as `Stop hook (failed)` on every turn; the bridge should not
add to that noise. So: **no Codex hooks in the CodexAdapter.** The shared hook command in the
design stays a Claude Code concern; the adapter's events come from the socket.

## Recommendation for `CodexAdapter`

1. **Codex runs on a shared app-server; the `/voice` launcher for Codex starts the TUI that way.**
   Plain `codex` cannot be attached to afterwards, so the Codex equivalent of `/agentvox:vox` is a
   launcher: ensure an app-server is listening (prefer `codex app-server daemon start` when the
   standalone install exists, otherwise `codex app-server --listen ws://127.0.0.1:<port>` owned
   by the bridge), then `codex --remote <url>` in the user's terminal. Binding a session means
   choosing a `thread/loaded/list` entry, matched to the repository by `thread/list --cwd`.
2. **One WebSocket connection per bound thread (or one for all, keyed by `threadId`).** Call
   `initialize`, `thread/resume { threadId }` (retry after the first `turn/completed` if it
   fails with "no rollout"), then keep the socket open; notifications only flow to resumed
   connections.
3. **`post(text)`:** `turn/start` when `thread/status` is `idle`; `turn/steer { expectedTurnId }`
   when a turn is in progress. Send no policy, model or cwd overrides. Both forms render as the
   user's own prompt, so the delegation envelope disappears for Codex.
4. **`interrupt()`:** `turn/interrupt { threadId, turnId }` with the current turn id from
   `turn/started`. No terminal emulation.
5. **`events`:** map `turn/started → working`, `item/agentMessage/delta → speaking text if
wanted`, `item/started commandExecution|fileChange → tool progress`,
   `thread/status/changed waitingOnApproval → blocked`, `turn/completed → turn finished with the
last final_answer text`, and `serverRequest/resolved → permission withdrawn`.
6. **`answerPermission(id, decision)`:** reply to the held JSON-RPC request with
   `{ decision: "accept" | "decline" }` (`acceptForSession` is available for file changes). Ignore
   a reply error after `serverRequest/resolved`.
7. **`describe()`:** `{ label: "Codex", cwd, canInterrupt: true, permissionsByVoice: true }`.

### Changes to the design doc

- "Request in" for Codex is `turn/start` **or** `turn/steer`, and the envelope goes away. Say
  which turn id the adapter steers into and that overrides are never sent.
- Replace "Codex hooks plus app-server" with **app-server only**; drop Codex from the shared
  hook command's scope (it stays for Claude Code, where hooks are the only activity source).
  The hooks section's `hooks.json` paths are wrong for 0.144.5; hooks are config.toml tables.
- Add the precondition that Codex is launched with `--remote`, and the launcher work this
  implies (step 4 of the order of work grows a "start or find the app-server" piece, with the
  daemon's standalone-install requirement as a known gap).
- Add the WebSocket transport fact: `unix://` and `ws://` are both WebSocket; stdio is JSONL and
  private. The bridge should use `ws://127.0.0.1` with a chosen port and the same loopback
  `Host` discipline it already applies.
- Record the approval semantics: requests fan out to every subscribed client and the TUI; the
  first answer wins; `serverRequest/resolved` tells the others.
- Note the version risk: the schema is marked unstable and 0.166.0 is already current; the
  adapter should pin the generated types for the version it was tested against and run the
  spike scripts against a new version before upgrading.

## Loose ends

- `codex app-server daemon` was not exercised (standalone install missing). Whether a TUI
  started with bare `--remote unix://` and the daemon behaves the same as the spike's `ws://`
  server is expected but unverified.
- `item/permissions/requestApproval` and `item/fileChange/requestApproval` were not triggered;
  their types are in the generated schema.
- Interrupt latency was not measured; the model streamed about 150 lines between the first
  delta and the interrupt landing, mostly spike-side delay.
