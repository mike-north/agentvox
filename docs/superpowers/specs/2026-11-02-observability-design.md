# Agent Vox: observability design

## Why

Agent Vox is a small distributed system: a browser page holding the microphone, OpenAI GPT-Live
over WebRTC plus a sideband WebSocket, the bridge, a Claude Code inbox socket, Claude Code http
hooks, the `say` tool, the plugin's band, and optionally a phone reached through an S3 mailbox.
When a spoken request stalls, the person on the call sees only silence. Today the only durable
record is `~/.agentvox/server.log`, which says little, and the only live view is `/api/state`,
which is a snapshot with no history.

Mike's direction: keep using the system, report failures, and make sure every report carries all
the data needed to say exactly what happened and why. This document inventories what is
observable today, walks each hop of a spoken request through its failure modes, and proposes the
data, the paths that carry it, and a "report a problem" flow that bundles it into one file an
agent can read. It ends with a prioritized order of work.

### The test case

A recent real failure: spoken requests never reached the Claude session. The bridge logged
`delegation <id>: posted "…"`, but the bound session (running in the Claude desktop app) silently
dropped messages that arrived while it was idle. The router's `activeDelegationId` stayed set, the
band said "working on a request", and the voice model waited for commentary that never came. It
took manual probes (`vox probe`, reading `/api/state`, watching the log) to find.

The goal for every item below is measured against one question: **would this have made that
failure obvious from a single report?**

## 1. What is observable today

### Bridge log (`~/.agentvox/server.log`)

Written by `cli.ts`'s `log()`; `voice-start.sh` appends stdout and stderr to the file (`>>`), so
the file grows across restarts and is never rotated. Format: `HH:MM:SS level message`, UTC, with
**no date**, so two days of lines are indistinguishable. Every line that exists:

| Source  | Line                                                                                                                                                                                                                                                                                                                                                                                | Ids carried                  |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| cli     | `Agent Vox <version> listening at …`, `companion page: …`, `.env: read …`, `remote links: …`, `OPENAI_API_KEY is not set …`, `shutting down`                                                                                                                                                                                                                                        | none                         |
| server  | `bound to <label> (<socket>, interrupt=<kind>)`                                                                                                                                                                                                                                                                                                                                     | socket path                  |
| server  | `adopted session id <id> from first hook`                                                                                                                                                                                                                                                                                                                                           | session id                   |
| server  | `voice session <id> started`, `voice session ended (<reason>)`, `voice session ended from the terminal` / `by its page` / `by the voice agent`, `closing previous voice session`, `voice session moving to the phone`, `the page holding the call is gone; hanging up`, `ignoring a hang-up from a page that no longer holds the call`                                              | live session id (start only) |
| server  | `voice: <code>: <message>` (sideband error)                                                                                                                                                                                                                                                                                                                                         | none                         |
| server  | `event <kind> failed: …` (router threw)                                                                                                                                                                                                                                                                                                                                             | event kind                   |
| router  | `delegation <id>: posted "<80 chars>"`, `delegation <id>: post failed: …`                                                                                                                                                                                                                                                                                                           | delegation id                |
| router  | `resumed voice session briefed with the retained conversation`                                                                                                                                                                                                                                                                                                                      | none                         |
| router  | `permission <rid>: another request is pending; falling through`, `permission <rid>: <allow/deny> by voice`                                                                                                                                                                                                                                                                          | request id                   |
| router  | `voice agent said the hang-up phrase; ending the call in <n> ms`, `hang-up failed`, `interrupt failed`                                                                                                                                                                                                                                                                              | none                         |
| router  | `voice offline; dropped <kind>: <80 chars>`                                                                                                                                                                                                                                                                                                                                         | none                         |
| mailbox | `Mailbox <id> expired …`, `… publishing status to the phone failed`, `… ignoring the phone's controls`, `… reading the offer failed`, `… ignoring offer because <reason>`, `… moving the laptop's call to the phone`, `… answered busy`, `… uploading the answer failed`, `… answered offer from <clientId>`, `… answering the offer failed`, `… ending the unanswered call failed` | mailbox id, client id        |

What is **not** logged at all: any hook arrival (`stop`, `post-tool-use`, `notification`,
`permission-request` receipt), any `say` receipt, the inbox post's timing or reply bytes, the
sideband's `session.started` latency, sideband close or disconnect reason, every ignored hook
from an unbound session, page event-stream clients connecting and leaving, and the voice
session's `session.closed` reason beyond the word.

### `/api/state` (`ServerStatus`)

`boundSession {label, cwd, sessionId}`, `voiceConnected`, `voiceMuted`, `activeDelegationId`,
`pendingPermission {requestId, toolName, description}`, `hooksSeen`, `mailbox {pending, remoteLive}`.
A snapshot only: no timestamps, no "since when", no history, no counters, no bridge version, pid
or start time, no live session id, no event-stream client count, no last hook time. The band
polls it every 3 s and the page receives it as a `status` event.

### The UI event stream (`/api/events`)

`status` (replayed to late subscribers), `caption` (user/assistant transcript deltas), `log`
(`say: …`, `notification …`, `voice: <error>`), `heartbeat` every 15 s, `call` (ended/moved).
Transient; nothing is kept on the bridge. The page prints non-info `log` events to the console.

### Page console

`console.warn` for voice client errors, failed end-conversation and remote-link requests, and
bridge `log` events. Lost on reload, never reaches the bridge. The pipeline nodes
(mic, voice, bridge, session) and the status line show derived state, not history.

### Phone (mailbox) page

Reads the bridge's sealed status from S3 every 3 s; has no path to send anything to the bridge
except its mute state. Its console is unreachable from the laptop.

### Band (plugin mod)

Polls `/api/state`; shows "working on a request" while `activeDelegationId` is set. Has no idea
whether the request was ever delivered.

### Lost on restart

Everything in memory: transcript assembler, delegation state, pending permission, mailbox state,
the latest status, the page's and band's view. The log file survives but has no date and no
structure.

## 2. The hops of a spoken request and their failure modes

A request travels: speech → GPT-Live transcript → delegation → envelope → inbox post → Claude
turn → hooks → `say` → commentary → spoken. For each hop: what can go wrong, and whether today's
data can tell the cases apart.

| #   | Hop                                   | Failure modes                                                                                                                                                                        | Distinguishable today?                                                                                                                                  |
| --- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Mic → page → WebRTC → GPT-Live        | mic denied; ICE never completes; peer `disconnected`/`failed`; audio output blocked by autoplay; data channel closes                                                                 | Page only: the pipeline node and `console.warn`. Nothing reaches the bridge or a report.                                                                |
| 2   | Bridge ⇄ GPT-Live (create + sideband) | `POST /v1/live/sessions` 403/5xx; `session.started` never arrives; sideband drops while WebRTC stays up (appends silently lost); `error` events for a bad append (`client_event_id`) | Create failures reach the page as HTTP 5xx; `started` latency and sideband disconnects are not logged; `error` is logged without the offending command. |
| 3   | Transcript → delegation text          | fragments late or out of order; empty request text (model delegated before speech landed); wrong turn boundary; delegation while another is active (supersede; now queued, see §3.3) | `thinking` append tells the voice to ask again, but the log says nothing; superseding is not logged.                                                    |
| 4   | Envelope → inbox socket               | socket missing (session exited); connect timeout; write error; **accepted and dropped** (idle desktop session); queued behind a running turn                                         | Only connect/write failures are logged. "Posted" means bytes were written, not delivered. The test-case failure lives here and is invisible.            |
| 5   | Claude turn                           | never starts; starts but takes minutes; stopped by Escape; ends without `say`; permission prompt held                                                                                | `stop` without `say` is turned into a thinking append but not logged; a turn that never starts looks the same as one that is still running.             |
| 6   | Hooks → bridge                        | plugin not installed; bridge port changed; hook from a different session (unbound id); `session_id` unknown and adopted from the wrong session; hook timeouts                        | `hooksSeen` only flips once. Ignored hooks are invisible, so "no hooks at all" and "hooks from the wrong session" look the same.                        |
| 7   | `say` → bridge → commentary           | bridge down (tool reports it, bridge sees nothing); voice offline (append dropped, logged); `say` from an unbound session id; append rejected by GPT-Live                            | Dropped appends are logged; a `say` that arrived is not.                                                                                                |
| 8   | Commentary → spoken → heard           | model does not speak it; page audio blocked; page gone (grace timer)                                                                                                                 | Nothing on the bridge side distinguishes "appended" from "heard". The output transcript is the only proxy, and it is not logged.                        |
| 9   | Permission by voice                   | hold expires; verdict phrase never detected; another request pending; terminal answered first (reported as `permission_withdrawn`)                                                   | Resolutions are logged; receipt and expiry are not.                                                                                                     |
| 10  | Phone via mailbox                     | link expired; offer never read; answer upload failed; status writes failing                                                                                                          | Mostly logged on the bridge; nothing from the phone side.                                                                                               |

Hop 4 is where the test case failed, and it is the one hop with no success signal at all.

## 3. Design

### 3.1 Correlation ids

Every event carries whichever of these apply, under fixed names:

| Id           | Source                                                             | Lifetime            |
| ------------ | ------------------------------------------------------------------ | ------------------- |
| `run`        | random short id minted when the bridge process starts              | one bridge process  |
| `session`    | Claude Code `session_id` (bound session; hooks and `say` carry it) | one Claude session  |
| `call`       | the GPT-Live session id (`live_…`)                                 | one voice call      |
| `client`     | the page's `clientId` (event-stream `client`, SDP offer)           | one page load       |
| `delegation` | GPT-Live delegation id (`item_…`), already in the envelope tag     | one spoken request  |
| `permission` | the bridge's speakable request id (`dqkrh`)                        | one permission hold |
| `mailbox`    | mailbox id                                                         | one remote link     |
| `event`      | sideband command `event_id` (`vc_<n>`), page data-channel `ui_<n>` | one command         |

Today only `delegation` reaches the log, and only on two lines. The rule for every new event:
attach every id in scope. Hook events get `delegation` from the router's active delegation at
receipt time; `say` events get it the same way (Claude need not pass it; the envelope's id is
reattached by the router).

### 3.2 Structured event log (JSONL, rotated)

A new module `src/observability/event-log.ts` owns one append-only JSONL file per day,
`~/.agentvox/events/bridge-YYYY-MM-DD.jsonl`, size-capped (rotate at 20 MB to `…-N.jsonl`),
pruned to the newest 14 days at start-up. One event per line:

```json
{
  "v": 1,
  "ts": "2026-11-02T19:06:13.412Z",
  "seq": 812,
  "run": "r_8f3a2c",
  "level": "info",
  "src": "router",
  "kind": "delegation.posted",
  "call": "live_u7_Efrd…",
  "delegation": "item_Efre8m…",
  "session": "db7b5d8f-…",
  "data": { "chars": 212, "postMs": 14, "replyBytes": 0 }
}
```

- `src` is one of `bridge`, `router`, `inbox`, `hooks`, `voice` (sideband), `tool` (`say`),
  `ui` (event stream), `mailbox`, `page` (shipped from the browser, §3.5), `cli`.
- `kind` is `<noun>.<verb>`; the catalogue is a TypeScript union in `observability/events.ts`
  so a misspelled kind does not compile. `data` is per-kind and typed.
- `durMs` is present on events that close a span (post, create, hold).
- The existing human log keeps working: `cli.ts`'s `log()` becomes one sink of the event log
  (rendering `kind` and ids on each line) and gains a full ISO timestamp. The launcher's
  `server.log` stays as the stdout capture for start-up crashes.
- The sink never blocks: writes are buffered and a write error is counted, not thrown.

**Redaction at the sink, not at the call sites.** A `redact()` pass strips anything matching the
OpenAI key shape (`sk-…`), the messaging token, AWS-style keys, presigned URL query strings
(`X-Amz-Signature=…`), mailbox link fragments (`#m=…`), and replaces SDP bodies with their byte
length. The page's `?user=` name is not a secret and stays. Keys and ids are tested with
obviously fake fixtures. This keeps the no-secrets invariant even when a future event is added
carelessly.

**Transcripts.** Spoken text is the single most useful thing for "what did it think I said".
Default: user turns and assistant sentences are logged in full to the local file (it is the
user's own laptop and their own speech). A `VOX_LOG_TRANSCRIPT=off` switch keeps only lengths.
The report bundle (§3.6) leaves transcripts out unless `--with-transcript` is passed (Mike,
2026-11-02: the log stays on the laptop, a report is made to be shared).

### 3.3 Delegation ledger and per-hop timing

> **Superseded.** The states below, the proposed 20-second `ACCEPT_TIMEOUT_MS` and the
> `superseded` outcome were replaced by the architecture plan's delivery ledger
> ([`docs/plans/2026-11-02-architecture-plan.md`](../../plans/2026-11-02-architecture-plan.md),
> Tasks 26 and 27). Each spoken request goes `queued → delivered → taken-up → answered`, or ends
> `undelivered` from any earlier state. Each request has its own 10-second idle confirmation
> window, renewed while a turn runs. A later request queues behind an earlier one and never
> supersedes it. Only the end of the turn that took a request up answers it. The events are
> `request.queued`, `request.delivered`, `request.taken-up`, `request.answered` and
> `request.undelivered`, each timed from the handover. The rest of this section is kept as the
> design history.

The router keeps a bounded ledger (last 50) of delegations, each a small state machine with a
timestamp per transition:

```
created → posted → accepted → working → finished ──┐
             │         │                           ├→ closed (spoken | silent)
             │         └→ stopped (Escape / queued stop)
             ├→ failed (post error)
             └→ stalled (no acceptance within ACCEPT_TIMEOUT)
superseded: a newer delegation arrived while this one was open
```

- `posted`: bytes written to the socket (today's "posted").
- `accepted`: the session has the message. Two signals, used together:
  1. **Transcript check.** Every hook payload carries `transcript_path`. The bridge records it
     for the bound session at the first hook and, after a post, tails the transcript JSONL for a
     user message containing `[agentvox · request <id>]`. This is authoritative and works for a
     session that never fires a hook for the message (the idle-desktop case: the envelope simply
     never appears). Needs no plugin change.
  2. **`UserPromptSubmit` hook** (spike): if Claude Code fires it for inbox-delivered messages,
     its `prompt` field contains the tag and gives acceptance within milliseconds. Add it to
     `hooks.json` as `POST /hooks/user-prompt-submit` only if the spike confirms it fires.
- `working`: first `tool_used` after acceptance. `finished`: the `stop` hook. `closed`: `say`
  seen this turn (`spoken`) or not (`silent`).
- `stalled`: no acceptance within `ACCEPT_TIMEOUT_MS` (proposed 20 s; Claude Code queues inbox
  messages until the next tool boundary, so a session mid-turn can legitimately take longer).
  The watchdog distinguishes the cases using what else it knows:
  - hooks from the bound session are still arriving without the envelope → `queued behind the
current turn` (keep waiting, say so);
  - no hooks at all since the post and `claude agents --json` reports the session `idle` →
    `not picked up` (the test case). The router logs `delegation.stalled {reason}`, tells the
    voice model (thinking append: "Claude has not picked the request up; it may need to be
    nudged in the terminal"), publishes it in status, and clears `activeDelegationId` so the
    band stops saying "working".
- Every transition is an event (`delegation.<state>`) with `durMs` since the previous state, so
  post latency, acceptance latency, turn length and time-to-`say` are all in the log.

`/api/state` gains `delegation: {id, state, since, postedAt, acceptedAt, stall?: reason}` for the
newest delegation plus `recentDelegations: [...]`, and the band shows "request not picked up" in
yellow with the reason.

### 3.4 More detail at the hops that are silent today

- **Inbox (hop 4).** `inbox.post.started {socket, bytes}`, `inbox.post.done {connectMs, totalMs,
replyBytes}`, `inbox.post.failed {error}`. Before the post, a liveness check (`kill -0` on the
  pid from the socket name) and, when cheap, the session's `status` from `claude agents --json`
  are recorded on the event. Bind records how the session is hosted (`host: tmux | agterm |
desktop-app | terminal | unknown` from the process ancestry) because the desktop app is the
  case that drops idle messages.
- **Hooks (hop 6).** `hooks.received {hook, session, bound: bool}` for every hook, including
  ignored ones, rate-limited per unbound session to one event per minute plus a counter, so "no
  hooks at all" and "hooks from the wrong session" are different pictures. `hooks.permission.held
{permission}` and `hooks.permission.expired` for the hold.
- **Sideband (hop 2).** `voice.create.done {durMs, call}`, `voice.started {sinceCreateMs}`,
  `voice.command.sent {event, kind, delegation, chars}`, `voice.error {code, clientEventId}`
  (joined to the command it rejected), `voice.disconnected`, `voice.closed {reason}`. Output
  transcript sentences are logged (`voice.said`) so "did it actually speak the commentary" has an
  answer; trigger detections (`voice.trigger {kind}`) too.
- **`say` (hop 7).** `tool.say.received {session, delegation, chars, bound: bool}`.
- **UI stream.** `ui.client.connected / gone {client}` with the subscriber count; `call.owner`
  changes.
- **Router decisions.** Supersede (since replaced by queueing, §3.3), empty-request, throttle
  drops, recap sent: each becomes a kind.

### 3.5 Page events shipped to the bridge

The local page already has an event stream _from_ the bridge; it gets a channel _to_ it:
`POST /api/page/events` (a page concern, under `/api/page/*`; loopback and local-origin guarded
like every other `/api` route). The page keeps a ring buffer of its own events (voice state
transitions, `getUserMedia` result, ICE gathering time, peer connection state changes, data
channel open/close, `session.started`/`closed`, data-channel `error`s, audio blocked/resumed,
stream health changes, SDP exchange timing) tagged with `client` and `call`, and flushes it in
batches (every 2 s while live, and with `navigator.sendBeacon` on `pagehide`). The bridge appends
them as `src: "page"` events into the same JSONL, so one file holds both sides of hop 1 and 2.

The phone page cannot reach the bridge. In this cut its ring buffer is surfaced by a "Copy
diagnostics" control on the page (also present on the laptop page), and a later cut can carry a
sealed `events` object through the mailbox next to `control`.

### 3.6 "Report a problem"

One command, one file, redacted, that Mike can hand to an agent:

```
vox report [--since 15m] [--out ~/.agentvox/reports/vox-report-<ts>.json] [--with-transcript]
```

The bundle (JSON, one file) contains:

1. `bridge`: version, pid, run id, start time, uptime, port, config presence flags (key set,
   project set, mailbox on), log file paths and sizes.
2. `state`: the live `/api/state` plus the delegation ledger.
3. `events`: every bridge and page event in the window, in order.
4. `environment`: Claude Code version, `claude agents --json` (interactive entries only, cwd
   and names), whether the bound socket exists and its pid is alive, how the session is hosted,
   plugin presence and version, hook config as installed, `vox` binary path and version, Node
   version, OS.
5. `checks`: the doctor results (§3.7).

The bridge serves the data at `GET /api/diagnostics` (checks and state) and `GET
/api/diagnostics/events?sinceMs=` (the window). When the bridge is down, `vox report` still
builds the bundle from the log files and the environment, marking the bridge section as
unavailable: a crashed bridge is exactly the case to report. The page gets a "Report a problem"
button that calls the same endpoint and downloads the file.

### 3.7 `vox doctor`

A fast read-only check list, each line pass/warn/fail with the fix:

- bridge reachable on the port, version matches this `vox`;
- a session is bound; its socket exists; its pid is alive; `claude agents` lists it; how it is
  hosted (warn on desktop-app: "idle desktop sessions have dropped inbox messages");
- hooks: the plugin is installed and its hook URLs point at this port; a hook from the bound
  session has been seen in the last N minutes;
- voice: key and project present (presence only); last call's create latency and end reason;
- the last delegation and its state, with the stall reason if any;
- page: an event-stream client is connected; last page event age;
- mailbox: configured, credentials resolvable, last mint/offer outcome;
- disk: log directory writable, event log size and rotation state.

`vox probe` stays as the active delivery test; `doctor` is passive and safe to run during a call.

### 3.8 MCP/CLI parity

`doctor` and `report` are capabilities an agent will use (the voiced session diagnosing itself,
or an agent reading a report), so both surfaces ship together: `vox doctor` / `vox report` and
MCP tools `doctor` / `report` in `vox mcp`, sharing one schema in `mcp/tool-schemas.ts` (`report`
takes `sinceMinutes`, `includeTranscript`, `out`) and one implementation in
`src/diagnostics/`. Both hit the same `/api/diagnostics*` routes and both degrade the same way
when the bridge is down. The onboarding choice between MCP and CLI orchestration is unchanged.

### 3.9 Invariants kept

- **Loopback only.** Every new route is under `/api/*` on `127.0.0.1` with the Host and Origin
  guards; the page-events route accepts only the local page. The phone gets nothing new.
- **No secrets.** Redaction at the sink; presence flags only; SDP as lengths; the report is
  built from redacted events and tested against fake key fixtures.
- **The bridge never blocks Claude Code.** Hook endpoints still acknowledge first and log
  after; the transcript check is a read of a local file off the hook path; `UserPromptSubmit`,
  if added, is acknowledged immediately.
- **Consent only from trigger phrases.** The transcript is logged, never parsed for intent.
- **Only `say` is spoken.** Diagnostics talk to the voice model only through thinking appends.
- **No hardcoded versions.** The report reads `package.json` through `package-version.ts`.

### 3.10 What the one report would have shown for the test case

```
delegation item_Efre8m…  posted 19:06:13.412 (postMs 14, replyBytes 0, host desktop-app,
                          session status idle)
                          accepted: never — transcript has no "[agentvox · request item_Efre8m…]"
                          stalled 19:06:33.4  reason "not picked up": no hooks from db7b… since
                          the post; claude agents reports idle
hooks.received            last from db7b… at 19:01:50 (stop); 0 since the post
voice.command.sent        thinking vc_12 "The request was handed to Claude Code…"
voice.said                "Sure, Claude's on it." (19:06:15)
band                      "request not picked up · desktop session idle"
```

Instead of "posted" followed by silence, the report names the hop (inbox delivery), the reason
(desktop session idle, envelope absent from the transcript), and the time it was known (20 s).

## 4. Order of work

Each step lands with tests at the layer the project's testing rule names (router: unit with the
harness; routes: integration on a listener; `vox`: the UAT), a changeset, and the human log
kept readable.

**P0: make the test case obvious**

1. Event log module with run id, ISO timestamps, rotation and sink redaction; route the
   existing `log()` lines through it so every current line becomes an event with ids. Add the
   silent hops' events (§3.4) at the inbox, hooks, `say`, sideband and UI stream.
2. Delegation ledger with the transcript-tail acceptance check and the stall watchdog;
   `/api/state` gains the ledger; the band shows the stall; the voice is told. Spike
   `UserPromptSubmit` in parallel and add the hook if it fires for inbox messages.
3. `GET /api/diagnostics*`, `vox doctor`, `vox report`, and their MCP twins.

**P1: both ends of the call in one file**

4. Page ring buffer and `POST /api/page/events`; "Report a problem" and "Copy diagnostics" on the
   page.
5. Session host detection at bind (`tmux | agterm | desktop-app | terminal | unknown`) and the
   doctor's desktop-app warning.

**P2: the rest**

6. Done: permission requests that arrive with no voice session now fall through at once instead of
   holding 60 s with nobody to answer.
7. Phone-side events through the mailbox; mailbox checks in the doctor.
8. Persist the last ledger and status across restarts so a report after a crash still has them.

## Spikes before P0.2

- **S1.** Does `UserPromptSubmit` fire for an inbox-delivered message, and does its `prompt`
  carry the envelope? Run a scratch session with an http `UserPromptSubmit` hook pointed at a
  second bridge port (never 7331) and post with `vox probe`.
- **S2.** Transcript JSONL shape for inbox-delivered user messages (confirm the envelope text
  appears verbatim and how a desktop-dropped message looks: absent, or present with a marker).
- **S3.** Process ancestry of a desktop-app session versus a terminal one, for the host detector.

## Early outcome word diagnostic

`voice.early-outcome-word` is a warning from `router`, with `data: {term}`. The fixed
vocabulary from [PR #15](https://github.com/mike-north/agentvox/pull/15) is `done`, `noted`,
`locked in`, `added`, `saved`, and `fixed`. This implements its authorized measurement question;
it does not change acknowledgements, prompts, routing, consent, permissions or completion.

Each event counts **one occurrence of one term for one eligible request**. `request` is context:
the voice output has no request or origin-of-word attribution, so the event does not establish
that the model was discussing that request, or independently invented the words. The existing
server sink attaches the current `call` and `session`, and the event log adds `run`, timestamp
and sequence. With multiple eligible requests, one occurrence produces an event for each.
Deduplicate occurrences across requests only with care: the event does not carry a speech id.

A request's window begins at the ledger's queued transition, before asynchronous delivery, and
ends at its first **attributed** agent `say`, answered/undelivered transition, or call/conversation
reset. Queued requests have independent windows. An earlier turn's unattributed `say` does not
close their windows. A `say` closes only the most recently taken-up request in the current turn,
matching existing router attribution; it does not answer that request. All terminal paths use
the ledger transition, including failed posting, refusal, timeout, rebind and session loss.
Call start/end and conversation reset discard windows and partial tokens; retained work from a
previous call is not measured in the next one.

Only `session.output_transcript.delta` feeds the observer. Neither raw user speech nor agent
text is searched. A match ignores case, requires whole tokens (Unicode letters, combining
marks, numbers and underscores are word constituents), and permits whitespace between `locked`
and `in`, but not punctuation. Tokens/phrases can span deltas. A token must begin and finish
inside its request's window. A delimiter confirms it immediately; an unterminated final token
is confirmed by the router's existing quiet flush. Quiet flush ends phrase continuity. A window
that closes before confirmation drops that partial candidate. The observer retains only a
bounded token prefix and request identities, uses no new timer or model call, and produces no
commands or status changes.

This is lexical measurement, **not a count of false success claims**. “Not done,” quoted words,
other topics, and model speech relaying an earlier agent result can match. Synonyms, result
numbers, and other unlisted outcomes are missed. Receipt order, including quiet confirmation,
is measured; delayed/reordered transcript delivery can differ from actual audio timing. No
playback is verified. Terms that arrive before a delegation are not retroactively measured.

The event's message is constant and its sole data value is the fixed matched term: no request
text, reply, transcript excerpt, arbitrary payload or credential is added, even when transcript
logging is enabled. Existing transcript events keep their existing policy; sink redaction still
applies to all events and ids. Extra warnings consume local log space and terminal attention,
scaling with occurrences and eligible requests. Aggregate by request for affected-request counts;
event totals count request/term occurrences rather than unique utterances or semantic failures.
