# Agent Vox: modular architecture and contracts

Agreed with Mike in conversation on 2026-11-02. Plan from `main` as it stands, which already has
confirmed delivery of spoken requests (`1a298cc`, `ca43d0e`). It frames the
[agent adapters design](2026-11-01-agent-adapters-design.md) and the
[observability design](2026-11-02-observability-design.md) as parts of one architecture; both stay
valid and are referenced here rather than repeated.

## Why

Agent Vox has grown into several concerns that talk to each other through ad-hoc paths: the
laptop page gets server-sent events and sends one-off POSTs, the Claude Code band polls
`/api/state`, the phone polls a sealed `MailboxStatus` and writes its own controls, and spoken
requests go into Claude Code's inbox socket with no confirmation that they were taken up. When
something fails, nothing says which hop failed. The idle-session bug (spoken requests silently
dropped by an idle desktop session while the bridge logged "posted") is the example: it took
manual probes to find.

Mike's direction: **well-defined contracts between all of these concerns, expressed as packages,
so each concern can be tested on its own.** Not a distributed system: one bridge process as today,
with explicit seams inside it and at its edges.

## Goals

- Each concern is a package with a documented contract, testable alone against fakes of its
  neighbours, and against the real neighbour in an integration test.
- One domain model per boundary. A transport carries it; it never reshapes it.
- Every surface renders from confirmed state. A user action is a command that the bridge
  acknowledges, and the acknowledged state is what the button shows. The one exception is mute
  on the device that holds the microphone, which acts at once and syncs to the bridge (see
  Decided).
- Every request that crosses a boundary is acknowledged or reported as failed. Nothing vanishes.
- A failure can be attributed to one hop from the bridge's event log.

## Non-goals

- More processes. A process boundary appears only where location forces one: the microphone is on
  a device, a control surface lives inside its host, hooks run inside the agent.
- A public protocol for third parties. The contracts are internal and versioned with the code
  (the project stays on 0.x).
- Changing any invariant in `AGENTS.md` (loopback only, secrets on the laptop, consent only from
  trigger phrases, only `say` text spoken, MCP/CLI parity, the bridge never blocks Claude Code).

## Anti-goals (a failure even if it works)

- A different message shape per transport, or per surface.
- A surface that keeps its own copy of state or decides anything (today's `MuteSync` guess about
  stale statuses is the pattern to remove). The mic holder's own mute is the deliberate exception
  (see Decided).
- A request that can be lost without the voice agent being told.

## The modules

```
surfaces, media endpoint ──surface contract──▶ bridge ◀──agent contract── agent adapters
                                                  ▲
                                           voice contract
                                                  │
                                   conversation engine (GPT-Live)

contracts: the shared types and schemas every package imports
```

### 1. Contracts

One package of domain types and their zod schemas, imported by every other package. Today this is
`core/contracts.ts` plus `mcp/tool-schemas.ts`. It holds the surface envelopes, the domain state,
the agent and voice contracts, and correlation ids. It has no runtime dependencies beyond zod.

### 2. Bridge

The single source of truth for a call, and what the rest of this document means by "the
bridge". Today the word also names the whole `vox start` process; that process stays, and hosts
the bridge together with the conversation engine and the agent adapters as separate packages. The
bridge holds: whether a call is live and where its
media is (laptop or phone), mute, the bound session and whether it is reachable, the request
ledger (each spoken request and its delivery state), the pending permission, and the remote link.
It is the only writer of that state. It applies commands from surfaces, events from the
conversation engine and events from the agent adapter, and the rules that connect them (today's
delegation router: a spoken request becomes a delivery to the agent; `say` becomes speech; a
permission request becomes a spoken question; a trigger phrase becomes a verdict).

Every state change gets the next revision. Every message in or out is written to the event log
(observability design §3.2) with its correlation ids. The bridge's HTTP server, Host guard and
transports sit at its edge; its core is transport-free and unit-testable with fake ports.

_My call:_ the delegation router's rules live in the bridge, not in the conversation engine, because
they connect all parties. The conversation engine only translates GPT-Live to and from domain
events. This revises what I said in conversation, where I put the router in the engine.

### 3. Conversation engine

Everything specific to GPT-Live, server-side, holding the key: the SDP exchange
(`POST /v1/live/sessions`), the sideband WebSocket, the prompt and its trigger phrases, transcript
turn grouping, and trigger-phrase parsing. It emits domain events and accepts domain commands (the
voice contract below). Another voice model would be another implementation of the same contract.

### 4. Agent adapter

Request delivery into the agent, activity out of it, and the agent-facing tools. This is the
`AgentAdapter` seam of the agent adapters design, with one addition: delivery is acknowledged
(below). Implementations: Claude Code (inbox socket, http hooks, the `say` tool and `vox say`),
Codex (app-server), and whatever the idle-session fix adds for the desktop app.

### 5. Surfaces

Presentation and controls for a host: the companion page's call view, the Claude Code mod band, a
Herdr mod panel (the natural home for Codex, which has no mods), an MCP app in hosts that render
MCP UI, and later a native app. A surface is a pure view plus commands. It holds no state beyond
the last snapshot and its connection.

A host's packaging can carry more than a surface. The Claude Code plugin holds the band (a
surface) **and** the in-session leg of the Claude Code adapter: on `main` the mod claims spoken
requests from the bridge and submits them as the user's turn with `$.prompt.submit`, because only
code inside the session can wake an idle desktop session. The two roles keep separate contracts
(surface envelopes and agent-leg envelopes, both defined in `contracts`) even when one transport
carries both. The leg's code lives in the plugin directory because it must run in the mod; its
contract belongs to the Claude Code adapter.

### 6. Media endpoint

Microphone, speaker and the WebRTC connection to OpenAI, on whichever device holds the mic: the
laptop page today, the phone page through the mailbox, a native app later. It holds no secrets. It
is authoritative for its own microphone's mute: a press there mutes or unmutes the audio track at
once, in both directions, and syncs the new state to the bridge in the background, retrying until
it lands; the bridge records it and never rejects or reverts it. A mute set from another surface
(the band) goes through the bridge, and the media endpoint applies it from bridge state. Its audio
meter stays local (the voice meter is not sent anywhere). It is also a surface, since the same page
shows state and sends commands.

_My call:_ in this cut the media endpoint may read GPT-Live's data channel (captions, speaking)
because it is the device's own fast path, as the audio meter is. It turns what it reads into the
contract's domain events before the surface layer sees them, so the call view never parses GPT-Live
events, and only `web-media` changes for another voice model.

## The surface contract

The domain model and the data flow are the contract; the transport is chosen per surface.

### Envelopes

Surface to bridge:

- `hello { protocol, surface: { kind, id }, user? }`: first message on a connection. `kind` is one
  of `page`, `phone`, `band`, `cli` (a one-shot command-line caller such as the start script),
  `herdr`, `mcp-app`, `native`.
- `command { id, name, args }`: an intent. `id` is unique per surface; the bridge treats a repeated
  id as the same command (idempotent).

Bridge to surface:

- `snapshot { run, rev, state }`: the full state. Sent after `hello`, and again whenever the
  surface needs to resync.
- `changed { run, rev, state }`: the full state after a change. _My call:_ full state rather than
  patches; it is small, and a full state is idempotent and trivially correct after a gap.
- `ack { commandId, rev, result? }`: the command was applied; the state at `rev` reflects it.
  `result` carries what a command returns that state cannot (an SDP answer, a minted link, whether
  a page took focus). An ack goes only to the surface that sent the command; a `result` is never
  broadcast.
- `rejected { commandId, reason, message }`: not applied, with a machine reason (`unknown-command`,
  `invalid-args`, `not-allowed-now`, …) and a human message.
- `event { kind, … }`: things that happen but are not state: transcript captions, "call ended by
  terminal / by agent / moved to phone", toasts.

`run` identifies the bridge process run. `rev` increases by one per state change within a run. A
surface that sees a different `run` or a gap in `rev` asks for a snapshot. Heartbeats are a
transport concern, not an envelope.

### Domain state

Roughly today's `ServerStatus`, reorganized by meaning: `call` (`idle | connecting | live |
ending`, media `laptop | phone | null`), `muted`, `session` (bound label/cwd/id, reachable),
`agent` (working, the active request id and its delivery state), `permission` (pending question or
null), `speaking` (`user | agent | none`, coarse), and `remoteLink` (laptop surfaces only). The
builder settles the exact fields; the rule is one shape for every surface, with fields a surface
may not see (the remote link on the phone) left out by the bridge, not reshaped.

### Commands

At least: `call.start { sdpOffer, user? }` (the SDP answer in its ack's `result`; the user's name
belongs to the call, not to `hello`), `call.setMuted { muted }`, `call.hangUp`,
`conversation.end`, `session.bind`, `remoteLink.mint` (the link, whose fragment holds the key, only
in its ack's `result`; state carries just `{ id, expiresAt }`), and `page.focus` (`{ focused }` in
its `result`). New controls become new commands, never new routes.

Each surface kind has an allow list of commands; anything else is `rejected` with
`reason: "not-allowed"`. The phone may send `call.setMuted`, `call.hangUp` and `conversation.end`,
not `remoteLink.mint`, `page.focus` or `session.bind` (it gains a way to express
`conversation.end` in a fast follow after step 5). The `cli` kind may send `session.bind`,
`page.focus` and `call.hangUp`; no other kind may send `session.bind`, so no session's band can
re-bind the bridge to itself. The conformance suite covers a disallowed command.

### The cycle every surface follows

1. Connect, send `hello`, receive `snapshot`.
2. On a click, send `command` and show the control as pending. (Mute on the device holding the
   mic is the exception: it acts on the mic at once and syncs in the background, see Decided.)
3. On `ack`, the matching `changed` (same or earlier `rev`) is the truth; draw from it. On
   `rejected`, clear pending and show the message.
4. Render only from the latest confirmed state, except the mic holder's own mute, which shows the
   device's state with a syncing cue until the bridge has recorded it.

### Transports

| Surface                  | Transport                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Laptop page, native app  | WebSocket on the loopback bridge, one envelope per text frame.                                                                                                                                                                                                                                                                                                                                      |
| Claude Code mod band     | `vox watch`: a child the mod runs for the session's life, relaying the WebSocket as JSONL on stdout, one envelope per line. Commands go as `POST` with the same `command` envelope through `$.http.fetch`, unless `$.process.spawn` turns out to support a streaming stdin.                                                                                                                         |
| Hosts that can only poll | `GET` of the latest `snapshot` (with `since=rev`), `POST` of commands; the sender's acks, results included, ride in its next poll response.                                                                                                                                                                                                                                                         |
| Phone (remote link)      | The S3 mailbox: the bridge writes one sealed `{ run, rev, state, acks }` object, overwritten in place; the phone writes one sealed desired-state object `{ rev, muted, call }`, overwritten in place, which the bridge turns into commands (the mailbox design's posture: the laptop never reads instructions from the bucket). Encryption, the one-shot link and latency stay inside this adapter. |
| Herdr panel, MCP app     | Whichever of the above the host offers.                                                                                                                                                                                                                                                                                                                                                             |

**The band in the desktop app polls.** `$.process` is documented as CLI only, so `vox watch`
serves the band in terminal Claude Code, and in the desktop app the band uses the polling
transport. The mod finds `vox` the way the start script does (`$VOX_BIN`, then `vox` on PATH),
and falls back to polling when it cannot.

Server-sent events stay only as long as a surface still needs them; the `command` envelope also
has a POST form under `/api/`, for one-shot callers such as the start script and `$.http.fetch`. Every transport is a thin
adapter over the same bridge port and must pass one shared conformance suite: the mute round trip (instant local effect, a background sync
that never reverts the mic, then ack and recorded state), a mute from another surface reaching the
mic holder, a
rejected command, a repeated command id, a reconnect that resyncs from a snapshot, a bridge restart
(new `run`), and a gap in `rev`.

## The agent contract

The agent adapters design defines the shape (`post`, `interrupt`, `events`, `answerPermission`,
`describe`). This design adds delivery acknowledgment, the piece whose absence hid the idle bug.
`main` already implements most of it for Claude Code: the plugin claims and submits requests and
reports `delivered` or `dropped`, a `UserPromptSubmit` hook confirms arrival, and the router holds
the confirmation window. This section restates it as the contract.

A spoken request moves through `queued → delivered → taken-up → answered`, or ends `undelivered`:

- `delivered`: the transport accepted it (inbox socket write, `turn/start` reply).
- `taken-up`: the agent started working on it, evidenced by a signal that carries the request id
  (a turn-start hook whose prompt contains the envelope, a mod's claim, Codex `turn/started` for
  the turn the adapter started).
- `answered`: the agent spoke (`say`) or finished the turn.
- `undelivered`: not taken up within 10 s of the session being idle (the window renews while the
  session is busy, so a request queued behind a running turn is not reported lost). The bridge tells
  the voice agent aloud and clears the active request.

Where the band runs `vox watch`, the bridge pushes requests to the mod's leg over that stream instead
of the leg's one-second claim poll; the claim poll stays as the leg's polling transport.

Each adapter passes a conformance suite against recorded harness fixtures: a request taken up, a
request never taken up (the idle case), an interrupt, a permission answered by voice and one
answered in the terminal first.

## The voice contract

Conversation engine to bridge: `request { id, text }`, `verdict { permissionId, approve | deny }`,
`stopRequested`, `hangUpRequested`, `transcript { role, text, final }`, `speaking { who }`,
`ended { reason }`. Bridge to conversation engine: `think { text, requestId? }`,
`speak { text, requestId? }`, `instruct { text, requestId? }`, `close`. The engine keeps the
500-token append limit and the trigger-phrase rules; the bridge never sees GPT-Live event names.
Tested against recorded GPT-Live event fixtures, as today.

## Observability

The bridge is the observability spine. Every envelope, domain event and command crossing a contract
is logged with its correlation ids (call id, request id, command id, surface id); the observability
design's event log, request ledger and per-hop timing (§3.1–3.3) are the implementation. With the
contracts in place, "Claude never answered" becomes a readable sequence: `request` → `delivered` →
no `taken-up` within 10 s → `undelivered`, spoken aloud.

## Packages

Today: `packages/server` (npm `agentvox`) holds everything above, and the plugin directory holds
the Claude Code packaging. Target:

| Package             | Holds                                                                                                                                                                                           |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `contracts`         | Domain types, envelopes, zod schemas (today `core/contracts.ts`, `mcp/tool-schemas.ts`).                                                                                                        |
| `bridge`            | State, rules (the router), revisions, event log, HTTP server and transports.                                                                                                                    |
| `voice-gpt-live`    | The conversation engine.                                                                                                                                                                        |
| `agent-claude-code` | Inbox, hooks receiver, session discovery, interrupt, delivery ack.                                                                                                                              |
| `agent-codex`       | Later, per the agent adapters design.                                                                                                                                                           |
| `web-media`         | WebRTC, audio meter, mute enforcement.                                                                                                                                                          |
| `web-surface`       | The call view, transcript, controls; built with `web-media` into the page bundle.                                                                                                               |
| `cli`               | `vox` (`start`, `say`, `watch`, `doctor`) and `vox mcp`, keeping MCP/CLI parity for agent capabilities (today `say`); `start`, `probe` and `watch` are surface infrastructure with no MCP twin. |

The plugin directory stays the Claude Code packaging (the band mod as a surface, hooks config, the
etiquette skill). npm `agentvox` remains the one published package and bundles the internal ones
for now. Publishing the surface-facing packages is expected once surfaces other than Claude Code
mods are in scope, so every package boundary stays publish-ready: one entry point and no deep
imports, `contracts` depends only on zod, and nothing assumes it ships inside `agentvox`.

## Order of work

Each step leaves `pnpm build && pnpm check && pnpm test` green and changes no user-visible
behavior unless it says so.

1. **Extract `contracts`.** Move the shared types and schemas into the package; everything imports
   from it. No behavior change.
2. **Bridge commands, acks and revisions, over WebSocket, with the laptop page on it.** The mute
   round trip end to end. Retire the page's SSE stream and one-off POSTs once the page has moved.
   The conformance suite lands here.
3. **`vox watch` and the band on it.** Replaces the 3-second poll of `/api/state`. Verify whether
   `$.process.spawn` can stream stdin; if not, commands go by `fetch`.
4. **Delivery acknowledgment as a contract.** Restate the merged delivery work in the agent
   contract, move the claim loop onto `vox watch` where it runs, and add the request ledger.
5. **The phone on the mailbox transport.** Same envelopes; delete `MuteSync`. Two fast follows
   come right after it: the phone can end the conversation, and a dropped phone connection can
   reconnect (how long a link lives, designed with Mike first).
6. **Split the remaining packages** (`bridge`, `voice-gpt-live`, `agent-claude-code`, `web-*`,
   `cli`) along the seams the previous steps made explicit.
7. **Codex**, per the agent adapters design, as a second `agent-*` package and a Herdr surface.

_My call:_ this plan implements the observability design's P0 where it touches these steps (the
event log and correlation ids in step 2, the request ledger in step 4), with that design as their
spec, rather than a second plan building them in parallel. The held "log every hop" commit merges
before step 1 (Decided).

## Decided

- Packages with explicit contracts, not separate services (Mike).
- One domain model and data flow per boundary; transports chosen per surface, carrying the same
  envelopes (Mike). JSONL over a child's stdout for the Claude Code mod (Mike).
- Surfaces render from acknowledged state; the mute click → command → ack → state cycle is the
  model (Mike).
- The phone moves onto the shared envelopes through the mailbox, after the laptop page and the
  band (agreed on my recommendation).
- The mailbox keeps its security posture: the phone's controls are a sealed desired-state object
  with a revision, which the bridge turns into commands, never command envelopes read from the
  bucket (Mike). It survives "mute, then hang up" landing between two polls.
- Mute always takes effect on the device that holds the microphone (Mike, restated 2026-11-02).
  A press there mutes or unmutes the track at once, in both directions, and the button flips at
  once. The new state syncs to the bridge in the background, retried until it lands, and the
  button may show a syncing cue until then. The bridge records the device's state and never
  rejects or rolls it back; neither a slow or failed sync nor a rejection reverts the mic or the
  button. A mute from another surface (the band) goes through the bridge to the device, which
  applies it. This is the one deliberate exception to "surfaces decide nothing": the mic holder is
  authoritative for its own mic.
- npm `agentvox` bundles the internal packages for now; publishing the surface-facing ones is
  expected once surfaces other than Claude Code mods are in scope, so boundaries stay
  publish-ready (Mike, 2026-11-02).
- One-shot command-line callers such as the start script are a `cli` surface kind, the only kind
  allowed `session.bind` (Mike, 2026-11-02).
- MCP/CLI parity covers agent capabilities (today `say`), not surface infrastructure such as
  `vox start`, `vox probe` and `vox watch` (Mike, 2026-11-02).
- Spoken text goes in the local event log in full by default (`VOX_LOG_TRANSCRIPT=off` keeps only
  lengths); `vox report` includes it only with `--with-transcript` (Mike, 2026-11-02).
- The "log every hop" commit merges before step 1, without the approval codeword in its
  permission log line (Mike, 2026-11-02).
- The phone must be able to end the conversation, and a dropped phone connection must be able to
  reconnect. Both are fast follows after step 5; reconnecting is about how disposable links are,
  not about surviving a page reload (Mike, 2026-11-02).

## My calls (check these)

- The router's rules live in the bridge; the conversation engine only translates GPT-Live.
- Full state on every change, not patches; `run` plus `rev` for resync.
- Delivery states, with the 10 s idle window that renews while the session is busy.
- `ack` results go only to the sender; the minted link never enters broadcast state.
- A per-surface-kind command allow list.
- The plugin carries two roles with two contracts; the desktop band polls.
- The media endpoint reads GPT-Live's data channel and emits domain events.
- Observability P0 is built inside steps 2 and 4.
- The package names and the split into `web-media` and `web-surface`.

## Left to the builder

Exact state fields and command names, the WebSocket route name (under `/api/`, per
`interface-semantics.md`), framing details, timeout values, and how acks batch on the polling and
mailbox transports.
