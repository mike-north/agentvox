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
(below). Implementations: Claude Code (inbox socket, command hooks that post to the bridge, the `say` tool and `vox say`),
Codex (app-server), and whatever the idle-session fix adds for the desktop app.

### 5. Surfaces

Presentation and controls for a host: the companion page's call view, the Claude Code mod band, a
Herdr mod panel (the natural home for Codex, which has no mods), an MCP app in hosts that render
MCP UI, and later a native app. A surface is a pure view plus commands. It holds no state beyond
the last state it received and its connection. What a surface may do depends on its role, not its
host (see Commands).

A host's packaging can carry more than a surface. The Claude Code plugin holds the band (a
surface) **and** the in-session leg of the Claude Code adapter: on `main` the mod claims spoken
requests from the bridge and submits them as the user's turn with `$.prompt.submit`, because only
code inside the session can wake an idle desktop session. The two roles keep separate contracts
(surface envelopes and agent-leg envelopes, both defined in `contracts`) even when one transport
carries both. The leg's code lives in the plugin directory because it must run in the mod; its
contract belongs to the Claude Code adapter. The claim is the only hand-out of a request: a stream
to the band may nudge it with a payload-free `request.offered` event, but never carries the
request itself (architecture review S4).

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

- `hello { protocol, surface: { host, role, id } }`: first message on a connection. `role` says
  what the surface is and is what the allow list and field visibility key on: `media` (holds the
  mic on this machine: the laptop page, later a native app), `control` (shows state and sends
  controls without a mic: the band, a Herdr panel, an MCP app), `remote-media` (holds the mic
  through the mailbox: the phone) and `launcher` (a one-shot command-line caller such as the start
  script or `vox link`, Mike's `cli` kind). `host` only names where it runs (`page`, `claude-code`, `phone`,
  `cli`, `herdr`, …), so a new host needs no contract change (architecture review S1). The user's
  name rides on `call.start`, not `hello`.
- `command { id, name, args }`: an intent. `id` is unique per surface; the bridge treats a repeated
  id as the same command (idempotent).

Bridge to surface:

- `state { run, rev, state }`: the full state, sent after `hello` and after every change, one
  shape for both. _My call:_ full state rather than patches; it is small, and a full state is
  idempotent and trivially correct after a gap.
- `ack { commandId, rev, result? }`: the command was applied; the state at `rev` reflects it.
  `result` carries what a command returns that state cannot (an SDP answer, a minted link, whether
  a page took focus). An ack goes only to the surface that sent the command; a `result` is never
  broadcast.
- `rejected { commandId, reason, message }`: not applied, with a machine reason (`unknown-command`,
  `invalid-args`, `not-allowed-now`, …) and a human message.
- `event { kind, … }`: things that happen but are not state: transcript captions, "call ended by
  terminal / by agent / moved to phone", toasts. State is the contract and events only enrich it:
  a surface must be able to render from state alone, since the polling transport carries no
  events.

`run` identifies the bridge process run. `rev` increases by one per state change within a run; a
surface uses it to match acks and to ignore an older state. A surface resyncs (sends `hello`
again) only on reconnect and when it sees a different `run`; a gap in `rev` needs nothing, since
every state is complete (architecture review S8). Heartbeats are a transport concern, not an
envelope.

### Domain state

Roughly today's `ServerStatus`, reorganized by meaning: `call` (`idle | connecting | live |
ending`, media `laptop | phone | null`), `muted`, `session` (the bound agent platform, label, cwd,
id, whether it is reachable, and `activitySeen`: whether the adapter has heard from it since
binding, by whatever channel),
`agent` (every spoken request in flight, oldest first, each with its delivery state, and the last
one that ended), `permission` (pending question or
null), `speaking` (`user | agent | none`, coarse), `remoteLink` (laptop surfaces only), and
`features`, the optional capabilities this bridge has configured (`{ remoteLinks }` today), so a
surface offers only what can work. `features` is grouped so a later capability (voice configured,
say) has one home rather than a new top-level field; it holds no secret and goes to every role,
since a polling surface learns everything from state. The builder settles the exact fields; the
rule is one shape for every surface, with fields a surface may not see (the remote link on the
phone) left out by the bridge, not reshaped.

### Commands

At least: `call.start { sdpOffer, user? }` (the SDP answer in its ack's `result`; the user's name
belongs to the call, not to `hello`), `call.setMuted { muted }`, `call.hangUp`,
`conversation.end`, `session.bind`, `remoteLink.mint` (the link, whose fragment holds the key, only
in its ack's `result`; state carries just `{ id, expiresAt }`), `page.focus` (`{ focused }` in
its `result`), and `call.reportMicrophone { lost }` (the device holding the call's microphone
stating that it is lost or back, so the voice model can say it once per loss). New controls become
new commands, never new routes.

Each surface role has an allow list of commands; anything else is `rejected` with
`reason: "not-allowed"`. `media` may send every command. `remote-media` (the phone) may send
`call.setMuted`, `call.reportMicrophone`, `call.hangUp` and `conversation.end`, not `remoteLink.mint`, `page.focus` or
`session.bind` (it gains a way to express `conversation.end` in a fast follow after step 5).
`launcher` may send `session.bind`, `page.focus`, `call.hangUp` and `remoteLink.mint` (`vox link`,
the person at the terminal asking for a phone link; its answer comes back on the same request). `control` may send
`call.setMuted`, `call.hangUp`, `page.focus`, and `session.bind` only as the result of the user's
explicit "bind here" action in that band, never automatically: every band polls the bridge, and a
band rebinds the bridge only when the user asks it to there (Mike, Q3). Commands whose result
carries a secret (`call.start`, `remoteLink.mint`) are accepted only on transports that answer on
the sender's own connection, never on one that stores acks for a later pickup (polling, the
mailbox). The conformance suite covers a disallowed command.

### The cycle every surface follows

1. Connect, send `hello`, receive `state`.
2. On a click, send `command` and show the control as pending. (Mute on the device holding the
   mic is the exception: it acts on the mic at once and syncs in the background, see Decided.)
3. On `ack`, the matching `state` (same or earlier `rev`) is the truth; draw from it. On
   `rejected`, clear pending and show the message.
4. Render only from the latest confirmed state, except the mic holder's own mute, which shows the
   device's state with a syncing cue until the bridge has recorded it.

### Transports

| Surface                  | Transport                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Laptop page, native app  | WebSocket on the loopback bridge, one envelope per text frame.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Claude Code mod band     | Every band polls (below). The bound session's band also runs `vox watch`: a child the mod runs for the session's life, relaying the WebSocket as JSONL on stdout, one envelope per line. Commands go as `POST` with the same `command` envelope through `$.http.fetch`, unless `$.process.spawn` turns out to support a streaming stdin. Polling is the band's primary transport and comes first; `vox watch` is a later upgrade.                                                                                                                                     |
| Hosts that can only poll | `GET /api/surface/snapshot?since=rev` for the latest state, `POST /api/surface/commands` for commands; the sender's acks ride in its next poll response and are kept until a poll shows it has seen them.                                                                                                                                                                                                                                                                                                                                                             |
| Phone (remote link)      | The S3 mailbox: the bridge writes one sealed `{ run, rev, state, acks }` object, overwritten in place; the phone writes one sealed desired-state object `{ seq, muted, call, microphoneLost }`, overwritten in place, which the bridge turns into commands (the mailbox design's posture: the laptop never reads instructions from the bucket). `seq` is the phone's own counter and `acks` answer it. Offer and answer slots carry an `attempt` number. The first phone to use a link claims it (below). Encryption, the claim and latency stay inside this adapter. |
| Herdr panel, MCP app     | Whichever of the above the host offers.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

**Every band polls; only the bound band streams.** The band runs in every session where the
plugin is enabled, and each polls the bridge cheaply, since any of them may be where the user
binds the bridge (Mike, Q3). Only the bound session's band opens a stream. `$.process` is
documented as CLI only, so `vox watch` serves the bound band in terminal Claude Code; in the
desktop app it keeps polling. The mod finds `vox` the way the start script does (`$VOX_BIN`, then
`vox` on PATH), and falls back to polling when it cannot. Polling is the band's transport in every
host; the stream is an upgrade for the bound band only, so nothing on the band's critical path
waits for it. A band's surface id is its own, made when the band loads, not the session id:
`/clear` and resume change the session id under a running band, and the bridge needs the session
id only as data in the commands that name one (`session.bind`, the request claim). A band's poll
and its `vox watch` child share that one id.

**A phone link is claimed by its first phone.** The first phone whose offer the bridge accepts
claims the link and receives a reconnect credential, sealed in the answer to a key that phone sent
in its offer, so other holders of the link cannot read it; the phone keeps it in its own storage.
From then on the link is dead to every other holder, and the claimant may reconnect with later
attempts for as long as the link lives. The credential never appears in a URL, in the bucket in
the clear, or in a log. The concrete credential and lifetime design is in the plan's follow-up 5b.

Server-sent events stay only as long as a surface still needs them. The surface routes share one
prefix: the WebSocket upgrade at `/api/surface`, the `command` envelope's POST form at
`/api/surface/commands` (for one-shot callers such as the start script and `$.http.fetch`), and
the polling read at `/api/surface/snapshot`, which is also the diagnostic read that replaces
`/api/state`. Every transport is a thin
adapter over the same bridge port and must pass one shared conformance suite: the mute round trip (instant local effect, a background sync
that never reverts the mic, then ack and recorded state), a mute from another surface reaching the
mic holder, a
rejected command, a disallowed command, a repeated command id, a reconnect that resyncs, and a
bridge restart (new `run`).

## The agent contract

The agent adapters design defines the shape (`post`, `interrupt`, `events`, `answerPermission`,
`describe`). Its events are a pure-data `AgentEvent` union in `contracts`; a permission hold is
answered through `answerPermission(id, decision)`, never a callback carried on an event, which is
why today's `ClaudeEvent` stays inside the Claude Code adapter until then (architecture review B1).
This design adds delivery acknowledgment, the piece whose absence hid the idle bug.
`main` already implements most of it for Claude Code: the plugin claims and submits requests and
reports `delivered` or `dropped`, a `UserPromptSubmit` hook confirms arrival, and the router holds
the confirmation window. This section restates it as the contract.

A spoken request moves through `queued → delivered → taken-up → answered`, or ends `undelivered`:

- `delivered`: the transport accepted it (inbox socket write, `turn/start` reply).
- `taken-up`: the agent started working on it, evidenced by a signal that carries the request id
  (a turn-start hook whose prompt contains the envelope, a mod's claim, Codex `turn/started` for
  the turn the adapter started).
- `answered`: the agent finished the turn. A `say` alone does not answer a request, since Claude
  may speak mid-turn and keep working (Mike, 2026-11-03).
- `undelivered`: not taken up within 10 s of the session being idle (the window renews while the
  session is busy, so a request queued behind a running turn is not reported lost), or refused or
  lost on the way. The bridge tells the voice agent aloud and removes it from the requests in
  flight.
- `unfinished`: the agent had taken the request up, then its session went away before the turn
  ended. Surfaces say it may not have finished, as the voice agent does; it is never reported as
  not received (Mike, 2026-11-10).
- `stopped-following`: the bridge was re-bound to a session after the agent took the request up,
  or after the previous binding's adapter handed it over beyond recall (claimed by the plugin, or
  posted to the inbox), so the agent runs it after its current work. The agent has it and carries
  on with it in that session; the bridge no longer follows it, since the re-bind was the user's
  doing. A call that can still hear about it gets a silent note; a move to another session ends the
  call before the bind, so there is none. It is the bridge's own record, not a state any surface is
  shown, and it is never reported as `undelivered`, which means the agent did not receive the
  request (Mike, 2026-11-10).

At a re-bind the router ends the previous binding's requests through that binding's own adapter,
still open: a request it can take back (an offer no plugin claimed) is withdrawn and ends
`undelivered`; one it already handed over ends `stopped-following`. Only then does the previous
adapter close.

Every request ends `answered`, `undelivered`, `unfinished` or `stopped-following` explicitly; none is closed by
being forgotten (`stopped-following` is the bridge's own record; the others are delivery states
surfaces are shown). The last request a surface is shown as ended belongs to the current binding:
a newly bound session starts with none, and binding the same session again keeps its own. When a
move to another session leaves the previous session's last request not yet started there, the new
binding reports that once, by the previous session's label and with what the move did with it
(`agent.movedFrom`, `status`):

- `withdrawn`: the band and page warn that Claude did not receive it in that session.
- `handed-over`: the band and page say plainly, as no warning, that it is still with that session
  and Claude picks it up there after its current work.
  The first call that is ready shows it, and that call's voice agent is told silently, including
  that a handed-over request's result appears only in that session's terminal, never on this call.
  It clears when that call ends, when a request is made in the new session, or at the next bind; a
  call that ends before it is ready leaves it for the next (Mike, 2026-11-10).
  **Requests queue.** A request spoken while another is in flight is handed over too and waits its
  turn in the agent; it never replaces the earlier one. The bridge tracks every request in flight by
  id, each with its own confirmation window, and matches each delivery signal to its request by id.
  A `say` belongs to the request whose turn is running (the most recently taken-up one in the
  current turn), never to a request still waiting; a `say` in a turn with no spoken request belongs
  to none. The router on `main` keeps one in-flight request and forgets the earlier one's
  confirmation, so this is a behavior change, not a restatement.

The claim stays the only hand-out of a request. Where the bound band streams, the bridge sends it a
payload-free `request.offered` surface event and the band claims at once instead of waiting for
its one-second poll; the stream never carries the request (architecture review S4).

Each adapter passes a conformance suite against recorded harness fixtures: a request taken up, a
request never taken up (the idle case), an interrupt, a permission answered by voice, one answered
in the terminal first, an offer withdrawn before a late claim, and two requests in flight (the
second spoken before the first is confirmed: both reach a terminal state, and each `say` is
attributed to the request whose turn it was).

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

| Package             | Holds                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `contracts`         | Domain types, envelopes, zod schemas (today `core/contracts.ts`, `mcp/tool-schemas.ts`).                                                                                                                                                                                                                                                                                                                          |
| `bridge`            | State, rules (the router), revisions, event log, HTTP server and transports.                                                                                                                                                                                                                                                                                                                                      |
| `voice-gpt-live`    | The conversation engine.                                                                                                                                                                                                                                                                                                                                                                                          |
| `agent-claude-code` | Inbox, hooks receiver, session discovery, interrupt, delivery ack.                                                                                                                                                                                                                                                                                                                                                |
| `agent-codex`       | Later, per the agent adapters design.                                                                                                                                                                                                                                                                                                                                                                             |
| `web-media`         | WebRTC, audio meter, mute enforcement.                                                                                                                                                                                                                                                                                                                                                                            |
| `web-surface`       | The call view, transcript, controls; built with `web-media` into the page bundle.                                                                                                                                                                                                                                                                                                                                 |
| `agentvox`          | The composition root and the one published package: wires every package into the `vox start` process, and holds `vox` (`start`, `say`, `watch`, `doctor`) and `vox mcp`, keeping MCP/CLI parity for agent capabilities (today `say`); `start`, `probe`, `link` and `watch` are surface infrastructure with no MCP twin (`link` stays human-only, since a link Claude minted would put its key in the transcript). |

The plugin directory stays the Claude Code packaging (the band mod as a surface, hooks config, the
etiquette skill). npm `agentvox` remains the one published package and bundles the internal ones
for now. Publishing the surface-facing packages is expected once surfaces other than Claude Code
mods are in scope, so every package boundary stays publish-ready: one entry point and no deep
imports, `contracts` depends only on zod, and nothing assumes it ships inside `agentvox`.

The dependency rule (architecture review S7): `contracts` imports only zod; `bridge` imports only
`contracts` and exposes its ports (the router, the event sink, the state store, the dispatcher) as
types; the adapters and the conversation engine import `contracts` and those port types; the
`agentvox` package is the one composition root, the only package that imports everything. The
hooks receiver registers its routes on the bridge's router port as the root wires it, so the bridge
never imports an adapter. A workspace test checks these directions.

## Order of work

Each step leaves `pnpm build && pnpm check && pnpm test` green and changes no user-visible
behavior unless it says so.

1. **Extract `contracts`.** Move the shared types and schemas into the package; everything imports
   from it. No behavior change.
2. **Bridge commands, acks and revisions, over WebSocket, with the laptop page on it.** The mute
   round trip end to end. Retire the page's SSE stream and one-off POSTs once the page has moved.
   The conformance suite lands here.
3. **The band on the surface contract.** Every band polls `/api/surface/snapshot` instead of
   `/api/state`, and binds the bridge only on the user's "bind here" action; the bound band also
   streams through `vox watch`. Polling comes first and is the band's transport everywhere;
   `vox watch` follows as an upgrade for the bound band, off the critical path. Verify whether
   `$.process.spawn` can stream stdin; if not, commands go by `fetch`.
4. **Delivery acknowledgment as a contract.** The agent contract with a data-only `AgentEvent`,
   the request ledger, and the `request.offered` nudge to the bound band (the claim stays the only
   hand-out). Requests queue: the ledger tracks every request in flight by id, a deliberate
   behavior change.
5. **The phone on the mailbox transport.** Same envelopes; delete `MuteSync`. Two fast follows
   come right after it: the phone can end the conversation, and a dropped phone connection can
   reconnect on its claimed link (the credential and lifetime design goes to Mike first). Steps 3,
   4 and 5 depend only on step 2 and may run in parallel.
6. **Split the remaining packages** (`bridge`, `voice-gpt-live`, `agent-claude-code`, `web-*`)
   along the seams the previous steps made explicit, leaving `agentvox` as the composition root.
7. **Codex**, per the agent adapters design, as a second `agent-*` package and a Herdr surface.
8. **A library for agents hosted on an SDK**, so a program built on the Claude Agent SDK or Codex's
   can put Agent Vox in front of its agent. It comes after Codex (Mike), and needs its own design
   first.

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
  with its own sequence number, which the bridge turns into commands, never command envelopes read from the
  bucket (Mike). It survives "mute, then hang up" landing between two polls.
- Mute always takes effect on the device that holds the microphone (Mike, restated 2026-11-02).
  A press there mutes or unmutes the track at once, in both directions, and the button flips at
  once. The new state syncs to the bridge in the background, retried until it lands, and the
  button may show a syncing cue until then. The bridge records the device's state and never
  rejects or rolls it back; neither a slow or failed sync nor a rejection reverts the mic or the
  button. A mute from another surface (the band) goes through the bridge to the device, which
  applies it. This is the one deliberate exception to "surfaces decide nothing": the mic holder is
  authoritative for its own mic. Two consequences follow, both decided (Mike): the voice model's
  input follows the bridge's record of the mute, so after an unmute it hears the user only once
  that unmute has synced (up to one poll late on the phone); and a mute from another surface that
  arrives while the device's own press is still syncing is recorded but not applied, so the
  device's later press wins.
- npm `agentvox` bundles the internal packages for now; publishing the surface-facing ones is
  expected once surfaces other than Claude Code mods are in scope, so boundaries stay
  publish-ready (Mike, 2026-11-02).
- One-shot command-line callers such as the start script are a `cli` surface kind (the `launcher`
  role), allowed `session.bind` (Mike, 2026-11-02), and `remoteLink.mint` for `vox link` (Mike,
  2026-11-02: "Yes, add vox link"). Every band, in every session where the plugin
  is enabled, polls the bridge cheaply, and a band may also send `session.bind`, but only from the
  user's explicit "bind here" action in it; only the bound session's band opens a stream (Mike,
  Q3, 2026-11-02).
- MCP/CLI parity covers agent capabilities (today `say`), not surface infrastructure such as
  `vox start`, `vox probe` and `vox watch` (Mike, 2026-11-02).
- Spoken text goes in the local event log in full by default (`VOX_LOG_TRANSCRIPT=off` keeps only
  lengths); `vox report` includes it only with `--with-transcript` (Mike, 2026-11-02).
- The "log every hop" commit merges before step 1, without the approval codeword in its
  permission log line (Mike, 2026-11-02).
- The phone must be able to end the conversation, and a dropped phone connection must be able to
  reconnect. Both are fast follows after step 5; reconnecting is about how disposable links are,
  not about surviving a page reload (Mike, 2026-11-02).
- Polling is the band's primary transport in every host and is built first; `vox watch` is a
  later upgrade used only by the bound session's band (Mike, Q1, 2026-11-02).
- Spoken requests queue: every request is tracked by id with its own confirmation window and ends
  `answered` or `undelivered`; none is superseded or forgotten (Mike, Q2, 2026-11-02).
- A phone link is claimed by the first phone that uses it, which keeps a reconnect credential in
  its own storage; the link is then dead to every other holder, and the claimant may reconnect
  within the link's lifetime (Mike, Q4, 2026-11-02).

## My calls (check these)

- The router's rules live in the bridge; the conversation engine only translates GPT-Live.
- Full state on every change, not patches; `run` plus `rev` for resync.
- Delivery states, with the 10 s idle window that renews while the session is busy.
- `ack` results go only to the sender; the minted link never enters broadcast state.
- A per-surface-role command allow list (roles, not hosts: architecture review S1).
- The plugin carries two roles with two contracts; the desktop band polls.
- The media endpoint reads GPT-Live's data channel and emits domain events.
- Observability P0 is built inside steps 2 and 4.
- The package names and the split into `web-media` and `web-surface`.

## Left to the builder

Exact state fields and command names, the WebSocket route name (under `/api/`, per
`interface-semantics.md`), framing details, timeout values, and how acks batch on the polling and
mailbox transports.
