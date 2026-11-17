# Delivering spoken requests to an idle session

Status: implemented. Desktop behavior of the plugin submit is unverified (see Open questions).

## Problem

A spoken request did not reach an idle Claude Code session in the desktop app (the Code tab).
The bridge posted the request envelope to the session's inbox socket (`/tmp/cc-socks/<pid>.sock`)
and assumed it arrived. Nothing confirmed it. When it was dropped, the voice model kept waiting,
`activeDelegationId` stayed set, and the user heard nothing.

Goal: spoken requests reliably reach the bound session whether it is idle or busy, in the desktop
app and in the terminal CLI, and the bridge never silently loses one.

## Findings

All experiments ran against a separate bridge or a fake listener, never against the live bridge
on port 7331.

### The inbox post starts a turn everywhere except the desktop host

An idle inbox post started a turn, and fired UserPromptSubmit, in every engine we could run:

- Claude Code 2.1.316, headless and in the terminal CLI.
- The desktop app's bundled engine (2.1.309), launched by hand with the desktop's exact flags,
  including `--await-initialize` and its non-secret environment (`CLAUDE_CODE_ENTRYPOINT=claude-desktop`,
  `CLAUDE_CODE_SDK_READS_SESSION_STATE=1`, the permission and settings flags).

The engine also accepted a post with a wrong token, so authentication is not the cause.

### The real desktop session dropped every bridge post

The transcript of a real desktop session bound to the bridge showed:

| What was posted                           | Count | Entered the transcript |
| ----------------------------------------- | ----- | ---------------------- |
| Bridge delegations, any time              | 7     | 0                      |
| Bridge delegations posted mid-turn        | 2     | 0                      |
| The session's own `vox probe`, mid-turn   | 2     | 2                      |
| The session's own `vox probe`, while idle | 1     | 0                      |

The two in-shell probes that arrived did so as a queued message (`queue-operation` "remove"),
consumed at the next tool boundary. The filtering happens in the desktop app host, above the
engine, and cannot be reproduced headless. This contradicts the earlier belief that mid-turn
bridge posts reach the desktop app: none did.

### What a plugin can do instead

The Claude Code hooks module API offers `$.prompt.submit({ text, asUser: true })`:

- While the session is idle it starts a turn at once and resolves when the turn starts.
- Mid-turn it waits for the running turn to end. The previous turn's Stop arrives first, then the
  new prompt's UserPromptSubmit.
- A refused prompt resolves with `{ drop: <reason> }` rather than throwing.
- The prompt's origin is `{ kind: "plugin", name: "vox", asUser: true }`; the text reaches the
  model bare, as the user's words.

Verified headless and in the terminal CLI. Not yet verified inside the desktop app host.

UserPromptSubmit fires for inbox posts, plugin submits and typed prompts alike, with the prompt
text in its payload. For a mid-turn inbox post it fires only at the next tool boundary.

## Design

### One path per request

The bridge chooses one path for each request when the voice model delegates it:

- **Plugin pickup.** If the bound session's plugin has polled `/api/requests/claim` within the
  attach window (4 s), the bridge offers the request to it and does not post to the inbox.
- **Inbox post.** Otherwise the bridge posts the envelope to the inbox socket, as before.

A request is handed out at most once. Choosing one path is what prevents double delivery, so a
session running the plugin never sees the same request from both paths.

`RequestHandoff` (`claude/request-handoff.ts`) holds offered requests and records which session
last polled. Binding another session clears it.

### Routes

The plugin's routes are their own concern, so they live under `/api/requests/*`, not `/hooks/*`.
Each is a local-origin POST with a zod-validated body.

| Route                          | Body                               | Answer                              |
| ------------------------------ | ---------------------------------- | ----------------------------------- |
| `POST /api/requests/claim`     | `{ sessionId }`                    | `{ request: { id, text } \| null }` |
| `POST /api/requests/delivered` | `{ sessionId, requestId }`         | `{ ok: true }`, 409 if unbound      |
| `POST /api/requests/dropped`   | `{ sessionId, requestId, reason }` | `{ ok: true }`, 409 if unbound      |

A claim from a session other than the bound one gets `null` and does not mark it attached. The
dropped reason is at most 500 characters.

The new `POST /hooks/user-prompt-submit` receiver is a real hook. It reports `prompt_submitted`
with the delegation id from the envelope tag, or null for any other prompt.

### Confirmation

The delegation router opens the confirmation window as it starts the hand-over, not after it: the
inbox post resolves only when its reply window ends, and the session can take the request up and
report it before then. It then waits for one of these confirmations:

- UserPromptSubmit carrying the request's tag (either path).
- The plugin's `delivered` report.

A `say` is not a confirmation. Claude may speak in the turn the request is queued behind, and
that `say` says nothing about the request. The request's UserPromptSubmit always comes before
anything Claude says in the request's own turn, so a `say` that arrives while the request is
unconfirmed belongs to an earlier turn. It is spoken without the request's delegation id and does
not count as the request's spoken answer.

The window is 10 s of idle time (`DEFAULT_DELIVERY_CONFIRM_MS`). It renews while the session is
busy: any tool use or prompt counts as busy until the turn visibly ends. A Stop that arrives
before the request is confirmed belongs to the previous turn. It restarts the window instead of
ending the delegation.

Claude Code sends no Stop for a turn the user interrupts, so other signals also end busy:

- A voice stop whose Escape succeeded.
- A Notification of type `idle_prompt` (Claude Code is waiting for input).
- A re-bind (`/agentvox:vox`). It also withdraws a waiting request, ends the delegation with a
  spoken explanation, and releases a held permission to the terminal.
- The bound session becoming unreachable. A waiting request is then reported lost at once, and a
  running delegation ends.
- Ten minutes with no report from the session at all (`DEFAULT_BUSY_SILENCE_MS`, the longest a
  single Bash call may run). This bounds the renewal when a Stop was missed for any other reason.

When the window lapses, the router does the following:

- Withdraws the request if no one claimed it.
- Clears `activeDelegationId`.
- Tells the voice model the request did not reach Claude Code, so it can tell the user and offer
  to try again.

A voice stop also withdraws a request no one has claimed, so it cannot start after the user asked
Claude to stop. Ending the call and a newer delegation do not withdraw it: the user still wants
it, and hanging up leaves Claude working.

A delegation with no captured speech hands nothing over and does not become the active one.

A `dropped` report ends the delegation at once with the engine's reason.

### The plugin's claim loop

`agent-plugins/agentvox/hooks/register.tsx` claims once a second while its state poll says the bridge
is reachable and bound to this session. It submits each claimed request with
`$.prompt.submit({ text, asUser: true })`, then posts `delivered`, or `dropped` with the reason.
The submit is not awaited by the loop. A request waiting for a running turn must not stop the
polling, or the bridge would think the plugin detached.

### MCP and CLI parity

No capability was added for the agent. The new routes serve the plugin and the hooks, not Claude,
so the `say` tool and `vox say` are unchanged.

## Open questions and limitations

- **Plugin submit in the desktop host is unverified.** It works headless and in the terminal. If
  the desktop host also filters plugin prompts, the confirmation window still applies: the user
  hears that the request was not received, instead of silence.
- **The voice "stop" message still goes to the inbox.** Where an interrupt keystroke is not
  available, a voice "stop" queues a message on the inbox socket. In the desktop app that message
  may not arrive.
- **Without the plugin, an idle desktop session cannot be woken.** The inbox is the only path, and
  the desktop host drops idle posts. The confirmation window reports the loss.
- **A request spoken within a few seconds of binding** may arrive before the plugin's first state
  poll. It then goes to the inbox, and in the desktop app the timeout reports it.

### Claimed prompts awaiting a start

An interactive session that reports its identity owns a prompt once it claims it. Withdrawal can
remove an unclaimed offer, but cannot cancel input already queued in the host. The bridge follows
that input for ten minutes from the delivery attempt, even if other tools, turns or notifications
keep arriving. This uses the same allowance as a single long tool call. A turn ending can shorten
the next confirmation interval to the remaining allowance; it cannot extend the total wait.

A refusal report ends the wait immediately. Process/socket loss, settled against discovery, also
ends it; retirement during clear or resume alone does not prove loss, nor does failed discovery
prove that a retired conversation has no successor. A Stop, an idle notification or sending Escape
can end the preceding turn without proving queued input was discarded. Those cases continue to
be followed until a per-request report or the bound resolves them.

A returned claim explicitly marked unsubmitted can still be offered to the successor conversation.
That begins another delivery attempt and another ten-minute allowance. Once an outcome has been
told, the adapter discards the request's recovery eligibility, preventing a later mismatch report
from both reoffering it and leaving the caller told it failed.

If the allowance expires, the voice transport receives the existing commentary outcome saying the
request never started during observation and offering a retry. It also states that the host may
start it later. The ledger ends observation as `stopped-following`, so the page and band do not
mistake uncertainty for proven non-receipt. A subsequent start records `request.entered-late`;
replies still use the ordinary reply path, without an additional spoken announcement. The caller
may already have asked again.

The event catalogue in `src/observability/events.ts` describes `request.reoffered`, each
`request.confirm-extended`, and `request.stopped-following` with reason `start-timeout`. These
entries contain identifiers, timing and fixed reasons, never the request or reply text.
