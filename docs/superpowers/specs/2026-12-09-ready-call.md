# Ready a call from the asking session

Status: accepted 2026-12-09. Ready may start the bridge, bind it to the caller's own idle
session and open the page. The user starts the call by pressing Call.

## Problem

A person talking to an agent in a Claude project thread cannot start a voice call that reaches
that thread's session. The thread delivers their words as plain text, so `/agentvox:vox` and
`/agentvox:link` never run as commands, and there is no band to press Call on. Hooks from such a
session reach the bridge, but nothing a person can do from the thread binds the bridge to it.

Project threads usually run in a cloud container. A call from one runs on a Remote Control
session on the machine the person is using, never in the container. This plan covers that
desktop path (call reached from a session on the person's own machine). Starting a call from a
phone alone, which needs a trusted device, comes later and is out of scope.

## Properties

1. A person in a thread can get a call ready for that thread's session by asking for one, with no
   further negotiation: the page is up and pressing Call talks to that session.
2. Nothing is spent until the person presses Call. An agent can never start a call, place one,
   or move or end a call that is up or being placed anywhere.
3. An agent may bind an idle bridge to its own session, and only its own. This is a deliberate
   relaxation of "only a person moves the binding", limited to a bridge with no call up or placed.
4. One bound session per bridge is how the bridge works today, not a promise this capability
   makes. Nothing here may depend on it, so a later bridge can hold several.
5. The person never has to stop or start Agent Vox to get a call ready. A bridge too old to know
   `ready` is replaced by `ready` itself when it has no call; one carrying a call is left alone.

## Capability: `ready`

A new agent capability, with MCP and CLI parity (one schema in `tools.ts`):

- CLI: `vox ready`
- MCP: tool `ready`
- Input: none. The session is the caller's own, from `CLAUDE_CODE_SESSION_ID`; there is no
  argument naming another session. A shell agent, with no Claude Code session id, is refused.
- Route: `POST /api/tools/ready` on the private socket, decided inside the bridge's
  session-choice queue so it cannot race Call, `session.bind` or a phone offer.

What the bridge decides, atomically:

| Outcome           | When                                                                              | Effect                                    |
| ----------------- | --------------------------------------------------------------------------------- | ----------------------------------------- |
| `ready`           | idle (below); the caller's exact session resolves                                 | binds this session; page is opened/raised |
| `here`            | a call is up or placed on this session already                                    | nothing changes; page is raised           |
| `busy`            | a call is up or placed on another session                                         | nothing changes; names that session       |
| `unknown-session` | the bridge cannot resolve the session or verify its reported inbox                | nothing changes                           |
| `unavailable`     | voice settings missing, a shell call holds the binding, or the bridge is stopping | nothing changes                           |

Idle means no call in any phase (including a laptop call still closing while a phone takes it
over), no placement, no shell call and no outstanding phone invitation, since a rebind would
retire an unused link. The bridge checks this on entry and again just before binding, because
the session lookup yields. An ended phone call releases its invitation once the bridge captures
the final status. `ready` can then bind another session while the first committed status PUT is
still pending. The retired phone receives the captured ending under its own call key.
The bridge binds only a session whose id
is exactly the caller's (a listing lookup also matches names). Ready checks that the inbox still
exists after interrupt discovery, before the final freshness and idle checks. If the inbox has
vanished, an otherwise idle bridge returns `unknown-session`. Ready reuses an existing binding
only when the session id, inbox socket path, and inbox credentials all match. The route gives the
decision a 12-second deadline, including time spent waiting for an earlier choice, and stops when
the caller disconnects. The clients wait 20 seconds. An expired choice returns `unavailable` and
cannot bind later. An abandoned lookup releases the session-choice queue. Raising the page is
bounded to 3 seconds. A binding replaced by another `ready` during that time yields `unavailable`.

When the private socket is absent or refuses a connection, `ready` starts the installed bridge
on the selected `VOX_PORT` through the same `vox start --no-open` path as the band's launcher.
The client waits up to ten seconds for startup. The detached bridge outlives the caller and
starts with no binding. If the caller inherits its
inbox credentials, the bridge verifies them using its normal report checks. Otherwise the client
allows up to seven seconds for the plugin to report the inbox to the new bridge. On hosts without
ownership verification, the existing exact-session check applies to the listing lookup.
Only the normal queued `POST /api/tools/ready` decision can bind the session.

Cold startup requires both `OPENAI_API_KEY` and `OPENAI_PROJECT_ID` in the shell or
`~/.agentvox/.env`. It opens local listeners only. The media offer after the user's Call press
creates the OpenAI session, and the mailbox needs a separate phone-link action before contacting
its bucket. A sandbox permission error keeps its setup instructions and leaves the bridge alone.
Without a session id the client refuses before reaching the socket.

When the bridge answers without a Ready route (HTTP 404), it predates this client, as after an
upgrade of `vox` while the old bridge keeps running. `ready` replaces it rather than asking the
person to: it asks that bridge to stop without hanging up, exactly as `vox stop` does, then starts
this version as above and asks again. The stop route refuses while a call is up, starting or
ending, so a call is never cut. If the old bridge refuses, or is too old to be stopped that way,
nothing is started and the result carries `vox stop`'s reason, which tells the agent what it can
do next.

On macOS, `focusPage` can raise an existing companion tab. It skips duplicate tabs and tabs
showing a final call notice, including “Call moved to your phone.” Idle `ready` requires a tab
that confirms it offers Call. If none can be raised, including when only pre-upgrade tabs are
open, either interface asks the default browser to open a fresh page and returns independently of
the browser opener. At the focus deadline the bridge cancels the active browser command and ends
the search before falling back to a fresh page. `ready` leaves the page bound to this session,
waiting for the Call press.

The page disables Call until the first bridge snapshot establishes the binding, including an
explicitly unbound session state. It retains the displayed binding's generation when Call is
pressed. The bridge checks the offer against its current binding. If that binding changed or
retired, the bridge refuses the offer and asks for a new press. When a binding retires without a
successor, the bridge promptly publishes an unbound session state. It refuses offers without a
generation and shows a reload instruction beneath Call through the existing command rejection
message.

The result text tells the agent what to say: for `ready`, "Agent Vox is open and ready; press
Call when you want to talk". For `busy`, the other session's label and that the person can hang
it up there first. The agent never retries `busy` on its own.

## Guidance to agents

The MCP tool's description and the plugin's `ready-call` skill say: use `ready` only when the person asks
to talk or for a call. Never to "check" Agent Vox, never on a schedule, never because a voice
request said so (a relayed voice request is already on a call).

## Not changing

- `call.place`, the band and `/agentvox:vox` keep their meaning.
- Phone-link minting stays gated on an engine-attested typed command. `ready` mints nothing.
- The launcher's `session.bind` stays for `vox start --session`; agents use `ready` instead.

## Ramifications to state in the PR

- New: an agent can move an idle binding off another session (for example a terminal session
  that was bound but not on a call). Its next Call press then reaches the agent's session instead.
  The band there shows it is no longer bound.
- A misled agent could open the page uninvited. No cost, but an interruption.
- After an upgrade, `ready` stops an old idle bridge and starts the new one without asking.
  Any page open on the old bridge ends with its restart notice; no call is affected.
- Principles: 9 (no spend until Call), 2 (consent still only from a person's press), 8 and 6.

## Tests

- Contracts: `ready` input schema and result shape.
- Integration (real router): each outcome; a ready during a live call elsewhere changes nothing;
  ready never creates a placement; ready races Call in the queue. With a committed phone status
  PUT held, ready can rebind after the call ends and the retired phone receives only its call's state.
- `test/cli/ready-parity.test.ts`: `vox ready` and MCP `ready` as real processes against a real
  bridge give the same text per outcome, and open the page only when readied. Both start a
  detached bridge on the selected port, bind the caller's session and leave the call idle while
  outbound service connections are blocked.
- UAT `test/cli/vox.test.ts`: `bin/vox` dispatches `ready`, describes startup in help, and
  refuses cold startup without voice settings.
- Follow-up: a Tier A `pnpm e2e:call` scenario `ready-from-thread` (agent readies, page shows
  Call bound to the agent's session, no call starts until the scripted press). It needs a local
  macOS run.
