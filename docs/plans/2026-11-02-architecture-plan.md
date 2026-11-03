# Agent Vox modular architecture: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development
> (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use
> checkbox (`- [ ]`) syntax for tracking.

**Goal:** Carry out the architecture design's "Order of work": steps 1 and 2 task by task, steps 3
to 7 as scoped sections to be detailed when they come up.

**Architecture:** One bridge process as today, with explicit seams. Step 1 moves the shared types
and schemas into a private workspace package, `@agtvox/contracts`, which is bundled into the one
published package, `agentvox`. Step 2 gives the bridge a revisioned state store and a command
dispatcher, and carries both over a loopback WebSocket that the laptop page moves onto. It adds
the observability design's structured event log with correlation ids, and the shared transport
conformance suite.

**Tech stack:** TypeScript (strict), Node 24, pnpm workspaces, zod 4, `ws` 8 (already a
dependency) on the bridge, the browser's and Node 24's global `WebSocket` as clients, esbuild
(already a dev dependency), vitest, Changesets.

**Spec:** [`docs/superpowers/specs/2026-11-02-architecture-design.md`](../superpowers/specs/2026-11-02-architecture-design.md),
with [`2026-11-02-observability-design.md`](../superpowers/specs/2026-11-02-observability-design.md)
as the spec for the event log (its §3.1, §3.2, §3.4). Executors read both.

## Global constraints

- Every task leaves `pnpm build && pnpm check && pnpm test` green from the repository root.
- No task changes user-visible behavior unless its changeset line says so.
- Tests follow `.claude/rules/testing.md`: the layer its table names, values written by hand from
  the spec, no `toMatchSnapshot`, no captured `expected/` files, fixed clocks, `process.execPath`
  for subprocesses.
- TypeScript follows `.claude/rules/typescript.md`: no `any`, narrow and explained suppressions,
  `import type`, external payloads are `unknown` until a zod schema accepts them.
- Every new module opens with a doc comment stating its responsibility and invariants
  (`.claude/rules/durable-intent-comments.md`). No task status in comments.
- Changesets per `RELEASING.md`. The project stays on 0.x: a breaking change is `minor`, never
  `major`. A task with no user-visible change commits an empty changeset (`pnpm changeset --empty`).
- Never touch, restart or rebind the bridge on port 7331. Manual checks run a second bridge
  (`vox start --port 7444 --no-open`), per `.claude/rules/live-bridge.md`.
- Never print secrets. Fixtures use obviously fake values (`sk-test-not-real`).
- Commits: `git commit --author "Mike North <michael.l.north@gmail.com>"`, no AI attribution
  trailers, never push.
- `@agtvox/contracts` is consumed through its built `dist/`. Run
  `pnpm --filter @agtvox/contracts build` before running server tests on their own.
- Correlation id field names are `run`, `session`, `call`, `surface`, `request`, `permission`,
  `mailbox`, `command`. The observability design's `delegation` and `client` are spelled `request`
  and `surface` here (see "Where the plan cannot follow the design").

## Review focus

The inputs and conditions most likely to hurt a person using this, which the design implies but
does not test. Each line's test is added to the task named.

1. **A hostile web page opens a WebSocket to `127.0.0.1:7331`.** Browsers send no CORS preflight
   for WebSockets, so the upgrade must be refused unless `Origin` is a loopback origin (or absent).
   Test in Task 11.
2. **Secrets in surface traffic reach the event log.** `call.start` carries an SDP offer, and
   `remoteLink.mint`'s ack carries a link whose fragment is the key. Neither may appear in an
   event. Tests in Tasks 4 and 9.
3. **Rapid mute presses, a state that left the bridge before the press reached it, and a sync that
   fails.** A stale `state` must never unmute a mic the user just muted, and a slow, rejected or
   failed sync must never revert the mic or the button. Tests in Task 15.
4. **The bridge restarts while a command is pending.** The page must not resend an SDP offer to a
   new bridge, and must not unmute the mic. Test in Task 14.
5. **An oversized or malformed frame.** It closes that one connection with a defined code, and
   leaves every other surface's connection alone. Test in Task 12.

---

## Mike's answers (2026-11-02)

The plan is approved with these answers. They are folded into the tasks below and into the
architecture design.

| Decision                              | Answer                                                                                                                                                                                                                                                                                                                                                                          | Where                                                                     |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| The "log every hop" commit            | Merges before step 1, with the approval codeword removed from the permission log line.                                                                                                                                                                                                                                                                                          | "The 'log every hop' commit"; Tasks 5 and 6.                              |
| Bundling internal packages            | Bundle into `agentvox` now. Publishing the surface-facing packages is expected once surfaces other than Claude Code mods are in scope, so boundaries stay publish-ready.                                                                                                                                                                                                        | Task 1 (module doc, boundary test), step 6.                               |
| Spoken text in the event log          | Full text in the local log by default (`VOX_LOG_TRANSCRIPT=off` keeps lengths). `vox report` includes transcripts only with `--with-transcript`.                                                                                                                                                                                                                                | Task 6; whichever step builds `vox report`.                               |
| A surface kind for start scripts      | A `cli` kind, allowed `session.bind`, `page.focus` and `call.hangUp`. With the review's roles it is `{ host: "cli", role: "launcher" }`. Q3 (later the same day): every band polls, and a band may also send `session.bind`, only on the user's explicit "bind here" action in it. After step 2: `launcher` also sends `remoteLink.mint`, for `vox link` ("Yes, add vox link"). | Tasks 7 and 9, step 3.                                                    |
| Parity and `vox watch`                | Parity covers agent capabilities (today `say`), not surface infrastructure (`vox start`, `vox probe`, `vox watch`, and later `vox link`). AGENTS.md says so.                                                                                                                                                                                                                    | Task 1 (AGENTS.md), step 3.                                               |
| The phone ends the conversation       | Required, as a fast follow after step 5.                                                                                                                                                                                                                                                                                                                                        | Follow-up 5a.                                                             |
| Reconnecting a dropped phone          | Required, as a fast follow: re-establish a dropped phone connection. The problem is how disposable links are, not surviving a page reload.                                                                                                                                                                                                                                      | Step 5 (mailbox objects); follow-up 5b (design awaiting Mike's approval). |
| Mute                                  | The device holding the mic is authoritative for its own mic. A press acts at once in both directions and syncs in the background, retried until it lands; the button may show a syncing cue; the bridge records it and never rejects or rolls it back. Another surface's mute goes through the bridge to the device.                                                            | Tasks 10, 13, 14, 15, 16, 17; step 5.                                     |
| Mute conflicts (decided, "keep both") | (1) An unmute opens the mic on the device at once, and the voice model hears the user only once the bridge has recorded it (up to one poll late on the phone): the bridge keeps mirroring its record of the mute to GPT-Live. (2) A band mute that races a device press whose sync is outstanding is recorded but not applied; the device's later press wins.                   | Task 15 (`MuteControl`, `#mirrorMute`), step 5.                           |
| Q1: step 3's order                    | Polling is the band's primary transport in every host and is built first. `vox watch` is a later upgrade, used only by the bound session's band, off the critical path.                                                                                                                                                                                                         | Step 3 (3a, 3b); "Dependencies".                                          |
| Q2: two spoken requests in flight     | Queue them. Every request is tracked by id with its own confirmation window and ends `answered` or `undelivered`; none is superseded or forgotten. A deliberate behavior change (`minor`).                                                                                                                                                                                      | Task 3 (five delivery states), Tasks 5, 7, 10, 16; step 4.                |
| Q4: reconnecting a dropped phone      | The first phone to use a link claims it and keeps a reconnect credential in its own storage (for example `localStorage`). The link is then dead to every other holder; the claimant may reconnect within the link's lifetime.                                                                                                                                                   | Step 5 (mailbox objects); follow-up 5b.                                   |

## The architecture review (2026-11-02)

An independent review of the design and this plan found the architecture sound and asked for
changes before the tasks they touch. Folded in:

| Finding                                                                                      | Where                                                    |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| B1: only data enters `contracts`; `ClaudeEvent` stays in `claude/`.                          | Task 3; step 4 (`AgentEvent`, `answerPermission`).       |
| S1: allow list and field visibility keyed by role, `{ host, role, id }`.                     | Tasks 7, 9, 10, 12, 13, 17; steps 3, 5, 7.               |
| S2: `hooksSeen` becomes `activitySeen`; `session.agent`.                                     | Tasks 7, 10, 16.                                         |
| S4: the claim is the only hand-out; the stream nudges with `request.offered`.                | Step 4.                                                  |
| S5: a DOM-free `page-session.ts`, unit-tested; a new run while live.                         | Tasks 14, 16, 17.                                        |
| S6 (structure only): the phone's `seq`; `attempt` on offer and answer slots.                 | Step 5, follow-ups 5a and 5b.                            |
| S7: one composition root and the dependency rule, checked by a test.                         | Task 1 (module doc, `scripts/boundary.test.ts`), step 6. |
| S8: no rev-gap resync, `beforeSend` or `loseNextChange`.                                     | Tasks 12, 13, 14.                                        |
| C1: surface routes under `/api/surface`.                                                     | Tasks 10, 17; step 3.                                    |
| C2 (rule only): state is the contract, events enrich it.                                     | Task 7.                                                  |
| C3: `call.setMuted` with no call is a no-op ack.                                             | Task 10.                                                 |
| C4: one `state` envelope for snapshot and change.                                            | Tasks 7, 12, 13, 14.                                     |
| C5: ack retention; secret-result commands only on connection transports.                     | Task 9; steps 3 and 5.                                   |
| C6: one bounded idempotency map for all surfaces.                                            | Task 9.                                                  |
| C7: `call.hangUp` while connecting cancels the set-up.                                       | Task 10.                                                 |
| C8: `emit` optional, so the event log is off the critical path.                              | Tasks 9, 10, 12; "Dependencies".                         |
| C9, decided after Q1: steps 3a, 4 and 5 run in parallel after step 2.                        | "Dependencies".                                          |
| C10: the packed-install test is parameterised by packaging mode.                             | Task 1.                                                  |
| C11: `/api/surface/snapshot` is the diagnostic read; `/api/state` retires.                   | Step 3.                                                  |
| C12, reversed by Mike's answer to Q2: no request ends `superseded`, so the state is dropped. | Task 3, step 4.                                          |

All four of the review's questions are answered (see "Mike's answers"): Q1 orders step 3 (polling
first, `vox watch` later), Q2 makes step 4's ledger a queue, Q3 lets every band poll and bind only
on the user's action, and Q4 shapes the reconnect (step 5's mailbox objects, follow-up 5b). C9 is
decided under "Dependencies".

---

## The design's decisions and where the plan honors them

| Decided in the design                                                                                                                                                                                                                                                                       | Implemented or preserved by                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Packages with explicit contracts, not separate services.                                                                                                                                                                                                                                    | Tasks 1 to 3 (`@agtvox/contracts`, bundled into `agentvox`, no new process). Step 6 splits the rest the same way.                                                                                                                                                                 |
| One domain model and data flow per boundary; transports carry the same envelopes; JSONL over a child's stdout for the mod.                                                                                                                                                                  | Task 7 (one schema for every transport), Tasks 12 and 13 (the WebSocket carries envelopes unchanged), step 3 (JSONL relay), step 5 (mailbox).                                                                                                                                     |
| Surfaces render from acknowledged state; the mute click, command, ack, state cycle is the model.                                                                                                                                                                                            | Tasks 9 (ack after apply), 12 (ack to the sender), 14 (client follows confirmed state). The mic holder's own mute is the exception (Tasks 15 and 17).                                                                                                                             |
| The phone moves onto the shared envelopes through the mailbox, after the laptop page and the band.                                                                                                                                                                                          | Order of steps: 5 after 2 and 3. Task 16 keeps the phone on its mailbox status through a read-side adapter that step 5 deletes.                                                                                                                                                   |
| The mailbox keeps its posture: the phone writes a sealed desired-state object; the bridge never reads commands from it.                                                                                                                                                                     | Preserved in step 2: no task changes the mailbox's write or read format. Step 5 implements the `{ rev, muted, call }` object and its translation into commands.                                                                                                                   |
| The device holding the mic is authoritative for its mute: it acts at once both ways and syncs in the background, retried until it lands, with an optional syncing cue; the bridge records it and never rejects or reverts it; another surface's mute reaches the device through the bridge. | Task 10 (the holder's `call.setMuted` is never refused while its call is up, including while it connects), Task 15 (`MuteControl`), Task 16 (`CallView.muteSyncing`), Task 17 (the page's syncing cue), Task 13 (round trip and a mute from another surface), step 5 (the phone). |
| Bundle the internal packages into `agentvox` for now; keep their boundaries publish-ready.                                                                                                                                                                                                  | Task 1 (module doc, `exports` with only `"."`, contracts import only zod), step 6.                                                                                                                                                                                                |
| A `cli` surface kind for one-shot callers such as the start script (the `launcher` role).                                                                                                                                                                                                   | Task 7 (`SurfaceRole`), Task 9 (allow list), step 3 (`session.bind`, also for `control` on the user's action).                                                                                                                                                                    |
| MCP/CLI parity covers agent capabilities, not surface infrastructure.                                                                                                                                                                                                                       | Task 1 (AGENTS.md), step 3 (`vox watch` has no MCP twin).                                                                                                                                                                                                                         |
| The phone can end the conversation; a dropped phone connection can reconnect.                                                                                                                                                                                                               | Follow-ups 5a and 5b, right after step 5.                                                                                                                                                                                                                                         |

The design's "my calls", as this plan carries them:

| Call                                                                               | Where                                                                                                                                                                                             |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The router's rules live in the bridge; the engine only translates GPT-Live.        | Task 10 puts command handling in the bridge. Step 6 removes the router's GPT-Live types.                                                                                                          |
| Full state on every change; `run` plus `rev` for resync.                           | Tasks 7, 8, 12, 14.                                                                                                                                                                               |
| Delivery states with the 10 s idle window that renews while busy.                  | Already on `main` (`DEFAULT_DELIVERY_CONFIRM_MS`); Task 3 names the five states; step 4's ledger tracks every request in flight by id, each with its own window (Mike's answer to Q2; review B2). |
| `ack` results go only to the sender; the minted link never enters broadcast state. | Task 7 (state has no `link` field), Task 9 (results never logged), Task 12 (test), Task 18 (`/api/state` too).                                                                                    |
| A per-surface-kind allow list.                                                     | Task 9.                                                                                                                                                                                           |
| The plugin carries two roles with two contracts; the desktop band polls.           | Steps 3 and 4.                                                                                                                                                                                    |
| The media endpoint reads GPT-Live's data channel and emits domain events.          | Unchanged in step 2 (the page still reads it); step 6 isolates it in `web-media`.                                                                                                                 |
| Observability P0 inside steps 2 and 4.                                             | Tasks 4 to 6 (event log, correlation ids, silent hops); step 4 (request ledger).                                                                                                                  |
| Package names, and `web-media` / `web-surface`.                                    | Task 1 names the first package; step 6 the rest.                                                                                                                                                  |

## Invariants from `AGENTS.md`

| Invariant                                               | How this plan keeps it                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Loopback only.                                          | The WebSocket shares the loopback listener; the upgrade passes the same `Host` guard plus an `Origin` check (Task 11). `POST /api/surface/commands` uses `registerLocalPost` (Task 10).                                                                                                                                               |
| Secrets stay on the laptop.                             | The event log redacts at the sink (Task 4); command arguments and ack results are never logged (Task 9); the state schema has no field for a link or key (Task 7); `/api/state` drops the link (Task 18).                                                                                                                             |
| The bridge never blocks Claude Code.                    | Hook endpoints keep acknowledging first; the event log buffers and counts write errors, never throws (Task 4); hook events are emitted after the reply (Task 6).                                                                                                                                                                      |
| Consent only from trigger phrases.                      | No task parses user speech. Surface commands cover the call (mute, hang up, start), never a permission verdict.                                                                                                                                                                                                                       |
| Only `say` text is spoken.                              | Unchanged. Surface events carry captions to screens, never to the voice model.                                                                                                                                                                                                                                                        |
| MCP and CLI have parity.                                | The `say` schema moves to `@agtvox/contracts` and both surfaces keep importing the one schema (Task 1). Step 2 adds no agent capability: surface commands are for surfaces, not agent tools. Parity covers agent capabilities, not surface infrastructure (`vox start`, `vox probe`, `vox watch`); Task 1 writes that into AGENTS.md. |
| Setup lets the user choose MCP or CLI.                  | Unchanged by steps 1 and 2.                                                                                                                                                                                                                                                                                                           |
| Hooks run in every session where the plugin is enabled. | Unchanged. Task 6 logs hooks from unbound sessions too, rate-limited, without acting on them. Step 3's band polls from every such session and binds only on the user's action.                                                                                                                                                        |
| The project stays on 0.x.                               | Every changeset below is `patch`, `minor` or empty.                                                                                                                                                                                                                                                                                   |
| No hardcoded versions.                                  | Task 1 keeps `readPackageVersion` reading `package.json` from bundled output, with a packed-install test.                                                                                                                                                                                                                             |

## Where the plan cannot follow the design

1. **`core/contracts.ts` is not all contract.** The design says the contracts package is "today
   `core/contracts.ts` plus `mcp/tool-schemas.ts`" with no runtime dependency beyond zod. But
   `core/contracts.ts` also holds Claude Code adapter internals (`BoundSession`, with the inbox
   socket path and the messaging token, and `InterruptCapability`), the envelope wording
   (`renderDelegationEnvelope`, which imports `addressee` from `core/user-name.ts`), and
   `ClaudeEvent`, whose permission variant carries a live callback (architecture review B1). Task
   3 moves those to the server's `claude/` modules, not into contracts; step 4 replaces
   `ClaudeEvent` with a data-only `AgentEvent`. The router then visibly imports the
   envelope from `claude/`, a leak step 6 removes.
2. **`hello` carries no user.** The envelope list gives `hello { protocol, surface, user? }`, but
   the commands section says "the user's name belongs to the call, not to `hello`". The plan drops
   `user` from `hello` and carries it on `call.start` and `remoteLink.mint`, as the page does today.
   The design's envelope list now says the same, since it was rewritten for surface roles.
3. **Rejection reasons.** The design names `not-allowed-now` and, for the allow list,
   `not-allowed`. The plan keeps both with distinct meanings (never allowed for this surface kind;
   not allowed in the current state) and adds `unavailable` (voice or remote links not configured)
   and `failed` (the bridge tried and an upstream failed), which today's 503 and 502 answers need.
4. **The page's one-off POSTs are partly shared.** `/api/voice/mute`, `/api/voice/end` and
   `/api/page/focus` are also called by the band and the start script, and `/api/bind` and
   `/api/state` by the start script and the band. Step 2 retires only the page-only routes
   (`/api/events`, `/api/session`, `/api/conversation/end`, `/api/mailbox/link`); the shared ones
   retire in step 3 when their callers move.
5. **`speaking` is not in step 2's state.** The bridge has no source for who is speaking (the page
   judges it from audio levels). The voice contract's `speaking { who }` event (step 6) supplies
   it; the field is added then. `session.bind` is likewise defined in step 3, when its first
   surface caller moves.
6. **The two designs name correlation ids differently.** Observability says `delegation` and
   `client`; the architecture says request id and surface id. The newer architecture wins:
   `request` and `surface`. For the page, `surface` equals today's `clientId`.
7. **The observability design's ledger is superseded.** Its states (`posted`, `accepted`,
   `stalled`), 20 s timeout and transcript-tail check predate the delivery work merged on `main`.
   Step 4 uses the architecture's `queued → delivered → taken-up → answered | undelivered`, the
   merged 10 s window, and the UserPromptSubmit hook and plugin claim as the "taken up" signals.
8. **The desired-state object cannot express "end the conversation".** The phone's allow list
   includes `conversation.end`, but its mailbox object is `{ seq, muted, call }`. Decided: step 5
   ships without it, and follow-up 5a adds it right after.

## The "log every hop" commit

The observability branch's "log every hop" work turns the human log's stamp into a full ISO
instant and logs most silent hops as text: inbox post duration and accepted bytes, appends sent to
the voice model, tools used and how a turn ended, permission holds and expiry, superseded and
orphaned delegations, voice start-up timing, the first hook from the bound session, page streams
opening and closing, and the plugin's offer, claim and confirmation timings. It touches `cli.ts`,
`server.ts`, `core/delegation-router.ts` and adds `test/server-log.test.ts`.

Decided (Mike, 2026-11-02): it merges to `main` before step 1, with the approval codeword removed
from the permission log line (logs get pasted into bug reports, and the permission id is enough to
debug with). So:

- Task 5 converts its text lines into typed events (same call sites, same facts) and rewrites
  `test/server-log.test.ts` to assert events; the ISO stamp is already there. Its changeset
  `.changeset/log-every-hop.md` ships as merged; Task 5's changeset says only what the event log
  adds.
- Task 6 adds only the hops that commit does not cover (hooks from unbound sessions, `say`
  receipt, sideband errors joined to their command, sideband close reason).

## Dependencies and parallel worktrees

Step 1 is sequential (each task rewrites imports across `src/`). Step 2 starts once step 1 is
merged.

```
step 1:  T1 → T2 → T3
step 2:  T4 ─┬─ T5 ── T6          (T5 and T6 rebase over T10 and T12, or they over them)
             └────────┬── T9 ── T10 ── T12 ── T13
         T7 ─┬─ T8 ───┘                │       │
             ├─ T14 ───────────────────┼───────┼── T17 ── T18
             ├─ T15 ───────────────────┼───────┤   (T13 also needs T15)
             └─ T16 ───────────────────┼───────┘
         T11 ──────────────────────────┘ (T12 needs T11)
```

| Wave | Tasks that can run at once in separate worktrees   | Files they share                                                                                          |
| ---- | -------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| A    | T4, T7, T11                                        | T4 and T7 each add one export line to `packages/contracts/src/index.ts` (trivial rebase).                 |
| B    | T5 (after T4), T8, T14, T15, T16 (after T7)        | None. T5 is server-side (`cli.ts`, `server.ts`, router, mailbox); the others are new files or `src/web/`. |
| C    | T6 (after T5), T9 (after T4 and T8)                | None.                                                                                                     |
| D    | T10 (after T9)                                     | T10, T5 and T6 all edit `server.ts`; whichever lands later rebases. The dispatcher's `emit` is optional.  |
| E    | T12 (after T10 and T11), then T13 (also after T15) | T13 only adds test files; it drives Task 15's `MuteControl`.                                              |
| F    | T17 (after T12, T14, T15, T16), then T18           | T17 and T18 both edit `src/web/main.ts`, `src/web/transport.ts`, `server.ts`: sequential.                 |

The critical path is T7 → T8 → T9 → T10 → T12 → T17 → T18: the event log (T4 to T6) is off it,
because the dispatcher and socket take `emit` as optional (review C8) and the conflicts with T5 and
T6 are in `server.ts` only, not in what they depend on.

### After step 2 (review C9, decided)

With step 3 ordered polling-first (Mike's answer to Q1), steps 3a, 4 and 5 depend only on step 2
and run in parallel worktrees, which shortens how long the phone keeps `ServerStatus` and
`legacy-status.ts`. The real dependencies:

```
step 2 ─┬─ 3a (polling, band, launcher) ──┬─ 3b (vox watch) ──┐
        │                                 │                   ├─ 4c (request.offered nudge)
        ├─ 4 (ledger, AgentEvent) ────────┼───────────────────┤
        │                                 └─ 4b (band shows delivery state)
        └─ 5 (phone on the mailbox) ─┬─ 5a (phone ends the conversation)
                                     └─ 5b (reconnect; after Mike approves its design)
3a, 3b, 4, 4b, 4c, 5, 5a, 5b ── step 6 ── step 7
```

| Piece | Needs                                                | Why                                                                                                                         |
| ----- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 3a    | Step 2 (Tasks 7 to 10)                               | The polling read and `POST /api/surface/commands` sit on the dispatcher and the state store.                                |
| 3b    | 3a, Task 12                                          | `vox watch` relays the WebSocket; the band already renders from state on polling.                                           |
| 4     | Step 1 (`DeliveryState`), step 2 (Tasks 4, 5, 7, 10) | `BridgeState.agent.requests` and `requestsInFlight()` exist from step 2, so the ledger changes no schema any surface reads. |
| 4b    | 3a, 4                                                | The band renders the delivery state only once it renders from surface state.                                                |
| 4c    | 3b, 4                                                | The nudge goes only to a streaming bound band; until then the band claims on its one-second poll.                           |
| 5     | Step 2 (Tasks 9, 15, 16)                             | The mailbox transport reuses the dispatcher, `MuteControl` and the follower; it does not touch the band or the router.      |
| 5a/5b | 5                                                    | Both change the objects step 5 defines. 5b also waits for Mike's approval of its design.                                    |
| 6     | 3a, 3b, 4, 4b, 4c, 5, 5a, 5b                         | Step 6 moves the files those pieces edit; splitting packages under in-flight work forces every one of them to rebase.       |

Files the parallel pieces share: `server.ts` (3a, 4, 5: each adds wiring; whichever lands later
rebases), the plugin's hooks module (3a, 3b, 4b, 4c: sequential, in that order), and
`src/web/main.ts` (step 4's page display and step 5's phone page: whichever lands later rebases).
5a and 5b share `mailbox/mailbox.ts`, so whichever lands second rebases.

---

## Step 1: extract `contracts`

Exit criteria: `@agtvox/contracts` holds every type and schema that crosses a boundary today;
nothing imports `core/contracts.ts`, `mcp/tool-schemas.ts` or `web/ui-events.ts` (all three are
gone); the packed `agentvox` tarball runs with only its declared dependencies; no behavior change.

### Task 1: The `@agtvox/contracts` package, bundled into `agentvox`, holding the `say` schema

The package exists and the published CLI still works without it installed. The `say` schema is
the first contract moved, because both MCP and CLI parity depend on it and it proves the bundling
on both Node entry points.

**Files:**

- Create: `packages/contracts/package.json`, `packages/contracts/tsconfig.json`,
  `packages/contracts/tsconfig.build.json`, `packages/contracts/vitest.config.ts`,
  `packages/contracts/CHANGELOG.md` (title line `# @agtvox/contracts` only),
  `packages/contracts/src/index.ts`, `packages/contracts/src/tools.ts`,
  `packages/contracts/test/tools.test.ts`, `scripts/boundary.test.ts` (workspace-wide, so it can
  check every package's imports; `pnpm test` already runs `scripts/`'s tests)
- Create: `packages/server/scripts/build-server.mjs`, `packages/server/test/package/packed.test.ts`,
  `packages/server/test/package-version.test.ts`
- Modify: `packages/server/package.json` (`build:server`, devDependency
  `"@agtvox/contracts": "workspace:*"`), `packages/server/src/package-version.ts`, and every
  importer of `mcp/tool-schemas.ts`: `src/http/api.ts`, `src/mcp/voice-tools.ts`, `src/server.ts`,
  `test/http/api.test.ts`, `test/cli/vox.test.ts`, `test/mcp/voice-tools.test.ts`, and the comment
  in `bin/vox` that names where `SAY_RESULT_TEXT` lives (its UAT pins the strings to it)
- Delete: `packages/server/src/mcp/tool-schemas.ts`, `packages/server/tsconfig.build.json`
- Modify docs: `AGENTS.md` (project map gains the contracts package; the parity invariant names
  `@agtvox/contracts` `tools.ts` instead of `mcp/tool-schemas.ts`, and says parity covers the
  capabilities the agent uses, today `say`, not surface infrastructure such as `vox start`,
  `vox probe` and `vox watch`, which have no MCP twin), `.claude/rules/interface-semantics.md`
  rule 5

**Interfaces:**

- Produces: package `@agtvox/contracts`, `"private": true`, `"version": "0.0.0"`,
  `"type": "module"`, `"dependencies": { "zod": "^4.1.0" }`, `exports`
  `{ ".": { "types": "./dist/index.d.ts", "default": "./dist/index.js" } }`, scripts `build`
  (`tsc -p tsconfig.build.json`), `check` (`tsc -p tsconfig.json --noEmit` and `eslint .`), `test`
  (`vitest run`), `clean`.
- `src/index.ts` opens with the package's durable intent: it holds the types and schemas every
  boundary shares; it is bundled into `agentvox` today; publishing the surface-facing packages is
  expected once surfaces other than Claude Code mods are in scope, so it stays publish-ready (one
  entry point, no runtime dependency but zod, nothing that assumes it ships inside `agentvox`).
  Beside that intent it states the workspace's dependency rule: `contracts` imports only zod; the
  `bridge` imports only `contracts`; the adapters and the conversation engine import `contracts`
  and the bridge's port types (type-only); the one composition root, the published `agentvox`
  package (`packages/server` today), is the only package that imports everything and wires them
  together. Until step 6 splits the server, the root and everything but `contracts` are one
  package, so the rule binds only `contracts` and the server's use of it.
- Produces: `SAY_MAX_CHARS = 400`, `sayShape`, `sayInputSchema`, `SAY_OUTCOMES`
  (`["sent", "not-bound-session"]`), `SayOutcome`, `sayResultSchema` and `SAY_RESULT_TEXT`
  exported from `@agtvox/contracts`, same definitions as today's `mcp/tool-schemas.ts`.
- Produces: `versionFromNearestPackage(startDir: string, name: string): string | null` in
  `package-version.ts`; `readPackageVersion()` keeps its signature and calls it with `"agentvox"`.

- [ ] **Step 1: Write the failing tests**

`packages/contracts/test/tools.test.ts` (cite `@see` the MCP tool input schema docs):

```ts
it("accepts one short sentence and trims it", () => {
  expect(sayInputSchema.parse({ text: "  Tests pass.  " })).toEqual({ text: "Tests pass." });
});
it("rejects blank text", () => {
  expect(sayInputSchema.safeParse({ text: "   " }).success).toBe(false);
});
it("rejects text longer than 400 characters", () => {
  expect(sayInputSchema.safeParse({ text: "a".repeat(401) }).success).toBe(false);
  expect(sayInputSchema.safeParse({ text: "a".repeat(400) }).success).toBe(true);
});
it("accepts each say outcome and nothing else", () => {
  expect(sayResultSchema.parse({ ok: true, outcome: "not-bound-session" }).outcome).toBe(
    "not-bound-session",
  );
  expect(sayResultSchema.safeParse({ ok: true, outcome: "spoken" }).success).toBe(false);
});
it("gives every outcome its one-line result", () => {
  expect(Object.keys(SAY_RESULT_TEXT).sort()).toEqual([...SAY_OUTCOMES].sort());
  expect(SAY_RESULT_TEXT.sent).toBe("Sent to the voice agent.");
});
```

`scripts/boundary.test.ts` (the publish-ready boundary and the dependency rule), driven by one
table, `PACKAGE_RULES: Record<string, { mayImport: readonly string[] }>`, that starts with
`"@agtvox/contracts": { mayImport: ["zod"] }` and `"agentvox": { mayImport: ["*"] }` (the root);
step 6 adds a row per package. For each workspace package it reads every `src/` file and asserts
each bare `import … from "<spec>"` (and `import("<spec>")`) names a package its row allows, or is
relative; it asserts no file anywhere imports a workspace package by a subpath
(`@agtvox/contracts/…`); and, for contracts, that `Object.keys(pkg.dependencies)` equals `["zod"]`
and `Object.keys(pkg.exports)` equals `["."]` (no deep import can resolve).

`packages/server/test/package-version.test.ts`: in a temp dir create
`a/package.json` (`{ "name": "agentvox", "version": "0.7.1" }`) and `a/dist/mcp/`; assert
`versionFromNearestPackage(join(tmp, "a/dist/mcp"), "agentvox")` is `"0.7.1"`, and that a tree
whose nearest `package.json` has another name yields `null`.

`packages/server/test/package/packed.test.ts` (UAT of the published artifact; cite `@see`
<https://pnpm.io/cli/pack>): run `pnpm pack --pack-destination <tmp>` in `packages/server`
(resolve pnpm from `process.env.npm_execpath` with `process.execPath`, else `pnpm`), extract the
tarball, and assert:

The test is parameterised by packaging mode, `describePackedInstall({ mode: "bundled" })`, so
the day the surface-facing packages are published (Mike's answer 3) the `"published"` mode is one
more call with its own assertion on `dependencies`. In `bundled` mode:

- the packed `package.json` has no `@agtvox/*` key in `dependencies`;
- no file under `package/dist/` contains the string `@agtvox/contracts`;
- with `package/node_modules/<dep>` symlinked to `packages/server/node_modules/<dep>` for each key
  of the packed `dependencies` only, `node package/dist/cli.js --version` prints the packed
  version, and an MCP client over stdio to `node package/dist/mcp/voice-tools.js` lists exactly
  `["say"]` and reports `{ name: "vox", version: <packed version> }`;
- the CLI's lazy loading survives bundling: with only `zod` linked into `package/node_modules`,
  `node package/dist/cli.js --help` and `--version` exit 0 (the bridge, the AWS and OpenAI SDKs
  load only for the command that runs them, as `cli.ts` documents).

- [ ] **Step 2: Run them to verify they fail**

Run: `pnpm --filter agentvox exec vitest run test/package-version.test.ts test/package/packed.test.ts`
and `pnpm test:scripts`
Expected: FAIL (`versionFromNearestPackage` is not exported; the contracts package does not
exist, so `pnpm --filter @agtvox/contracts exec vitest run` reports no such project, and the
boundary test finds no `@agtvox/contracts`).

- [ ] **Step 3: Implement**

Scaffold the package as listed. `tsconfig.json` extends `../../tsconfig.base.json` with
`rootDir: "."`, `noEmit: true`, `types: []`, including `src` and `test`; `tsconfig.build.json`
emits `src` to `dist` with declarations. Move `tool-schemas.ts` to `src/tools.ts` with its doc
comment updated to say both the MCP server and `/api/tools/say` import it from here.

`build-server.mjs` bundles `src/cli.ts` to `dist/cli.js` and `src/mcp/voice-tools.ts` to
`dist/mcp/voice-tools.js` with esbuild (`platform: "node"`, `format: "esm"`, `target: "node24"`,
`bundle: true`, `sourcemap: true`, `splitting: true`, `outdir: "dist"`, `outbase: "src"`,
`chunkNames: "chunks/[name]-[hash]"`), marking every key of `package.json` `dependencies` and its
subpaths (`name`, `name/*`) external so only workspace packages are inlined, then `chmod +x` both
entry outputs. Splitting keeps `cli.ts`'s dynamic `import()`s of the server, sessions, inbox and
S3 store as separate chunks, so `--help` stays cheap; without it esbuild would inline them. `build:server` becomes `node scripts/build-server.mjs`. Typechecking stays in `check`.

`versionFromNearestPackage` walks up at most four directories from `startDir` and returns the
`version` of the first `package.json` whose `name` matches. This keeps `readPackageVersion` right
from `src/`, `dist/` and `dist/mcp/` once the MCP entry is bundled (a fixed `..` would read
`dist/package.json`).

- [ ] **Step 4: Run to verify they pass**

Run: `pnpm build && pnpm --filter @agtvox/contracts test && pnpm --filter agentvox test && pnpm test:scripts`
Expected: PASS, including the existing `test/cli/vox.test.ts` and `test/mcp/voice-tools.test.ts`.

- [ ] **Step 5: Full gate and changeset**

Run: `pnpm build && pnpm check && pnpm test`, then `pnpm changeset --empty` (no user-visible
change: same commands, same output).

- [ ] **Step 6: Commit**

```bash
git add packages/contracts packages/server scripts AGENTS.md .claude/rules/interface-semantics.md .changeset pnpm-lock.yaml
git commit --author "Mike North <michael.l.north@gmail.com>" -m "Add the contracts package with the say schema, bundled into agentvox"
```

### Task 2: The surface contract as it stands (status and UI events)

**Files:**

- Create: `packages/contracts/src/status.ts`, `packages/contracts/src/ui-event.ts`,
  `packages/contracts/test/status.test.ts`
- Move: `packages/server/test/web/events.test.ts` to `packages/contracts/test/ui-event.test.ts`
- Delete: `packages/server/src/web/ui-events.ts`
- Modify every importer of `ServerStatus`, `MailboxStatus` or `UiEvent` (the `rg` list:
  `src/http/api.ts`, `src/http/ui-stream.ts`, `src/server.ts`, `src/mailbox/mailbox.ts`,
  `src/web/{call-view,transport-types,main,mailbox-status}.ts`, `src/core/delegation-router.ts`,
  and the tests that import them)

**Interfaces:**

- Produces from `@agtvox/contracts`: `ServerStatus` (its `boundSession` written out as
  `{ label: string; cwd: string | null; sessionId: string | null } | null` instead of a `Pick` of
  `BoundSession`), `MailboxStatus`, `UiEvent`, `serverStatusSchema`, `uiEventSchema`,
  `parseUiEvent(data: string): UiEvent | null`. Definitions unchanged.

- [ ] **Step 1: Write the failing test**

`status.test.ts` asserts the schema and the type agree in both directions
(`expectTypeOf<z.output<typeof serverStatusSchema>>().toMatchTypeOf<ServerStatus>()` and the
reverse), that a status with every field accepts, and that one missing `sessionReachable` rejects.
The moved `ui-event.test.ts` imports `parseUiEvent` from `../src/index.js`.

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm --filter @agtvox/contracts exec vitest run`
Expected: FAIL, `parseUiEvent` and `serverStatusSchema` are not exported.

- [ ] **Step 3: Move the types and schemas, and repoint every importer**

Server and page import from `@agtvox/contracts`; nothing else changes.

- [ ] **Step 4: Verify**

Run: `pnpm build && pnpm check && pnpm test`
Expected: PASS. `rg -n "web/ui-events" packages` prints nothing.

- [ ] **Step 5: Changeset and commit**

`pnpm changeset --empty`, then commit as "Move the bridge status and UI event contracts into
contracts".

### Task 3: Agent and voice data contracts; retire `core/contracts.ts`

Only data crosses into `contracts`: types with zod schemas that could cross a wire. `ClaudeEvent`
is not data: its `permission_request` variant carries `resolve`, a live callback that releases a
held hook response, and its name is the Claude-specific one the agent adapters design retires. It
stays in the server's `claude/` modules until step 4 defines a pure-data `AgentEvent` in
`contracts`, with the permission hold answered through the adapter's
`answerPermission(id, decision)` instead of a callback on the event.

**Files:**

- Create: `packages/contracts/src/agent.ts` (`PermissionDecision`, `SpokenRequest`, and the
  delivery-state names), `packages/contracts/test/agent.test.ts`,
  `packages/contracts/src/voice.ts` (`VoiceCommand`),
  `packages/contracts/src/call.ts` (`VoiceCallRequest`, `userNameSchema`, `parseUserName`,
  `MAX_USER_NAME_CHARS`, `USER_NAME_PARAM`), `packages/contracts/test/call.test.ts`
- Create: `packages/server/src/claude/bound-session.ts` (`BoundSession`, `InterruptCapability`),
  `packages/server/src/claude/envelope.ts` (`renderDelegationEnvelope`, `delegationIdOfPrompt`),
  `packages/server/src/claude/events.ts` (`ClaudeEvent`, unchanged, including the
  `permission_withdrawn` variant `main` added)
- Move: `packages/server/test/core/contracts.test.ts` to `packages/server/test/claude/envelope.test.ts`
- Modify: `packages/server/src/core/user-name.ts` (keeps `addressee`, `Addressee`,
  `userNameFromSearch`; imports `parseUserName` from contracts), every importer of the moved names
- Delete: `packages/server/src/core/contracts.ts`
- Modify docs: `AGENTS.md` (`src/core/` row no longer lists `contracts.ts`; `src/claude/` row
  lists the envelope), `.claude/rules/interface-semantics.md` rule 5 ("the page and bridge share
  `@agtvox/contracts`")

**Interfaces:**

- Produces from `@agtvox/contracts`: `PermissionDecision`, `SpokenRequest`, `VoiceCommand`,
  `VoiceCallRequest` and the user-name names, definitions unchanged, each with a zod schema
  (`permissionDecisionSchema`, `spokenRequestSchema`, `voiceCommandSchema`,
  `voiceCallRequestSchema`) whose output type matches it; and
  `DELIVERY_STATES = ["queued", "delivered", "taken-up", "answered", "undelivered"] as const`,
  `type DeliveryState`, `deliveryStateSchema`. The names come from the design's agent contract.
  Every request ends `answered` or `undelivered`; there is no `superseded`, because a second
  request queues behind the first rather than replacing it (Mike's answer to Q2, which reverses
  review C12). Task 7's `BridgeState.agent` uses them; step 4's ledger drives them.
- Produces in the server: `claude/bound-session.ts`, `claude/envelope.ts` and `claude/events.ts`
  with today's signatures. `core/delegation-router.ts` imports `renderDelegationEnvelope` from
  `../claude/envelope.js` and `ClaudeEvent` from `../claude/events.js`; `http/api.ts`'s `SayCall`
  stays `Extract<ClaudeEvent, { kind: "say" }>`.

- [ ] **Step 1: Write the failing tests**

The moved `envelope.test.ts` imports from `../../src/claude/envelope.js` and keeps its assertions.
`call.test.ts` pins the user-name contract from the companion-page brief: a 41-character name is
rejected and a 40-character one accepted (`MAX_USER_NAME_CHARS = 40`), and `parseUserName("  ")` is
`null`. `agent.test.ts` asserts `deliveryStateSchema` accepts each of the five names and rejects
`"posted"` and `"stalled"` (the observability design's superseded states, "cannot follow" item 7) and `"superseded"` (no request ends that way, Mike's answer to Q2), and that a `SpokenRequest` fixture round-trips through `spokenRequestSchema`. The boundary test
from Task 1 now also covers the new files, and gains one assertion: no export of
`@agtvox/contracts` is named `ClaudeEvent` (it is not a contract).

- [ ] **Step 2: Run to verify they fail**

Run: `pnpm --filter agentvox exec vitest run test/claude/envelope.test.ts` and
`pnpm --filter @agtvox/contracts exec vitest run`
Expected: FAIL, module not found and names not exported.

- [ ] **Step 3: Move, repoint, delete `core/contracts.ts`**

- [ ] **Step 4: Verify**

Run: `pnpm build && pnpm check && pnpm test`
Expected: PASS.
Run: `rg -n "core/contracts|tool-schemas" --glob '!docs/**' --glob '!**/CHANGELOG.md' .`
Expected: no output (design docs and plans are history and keep their wording).

- [ ] **Step 5: Changeset and commit**

`pnpm changeset --empty`, then commit as "Move the agent, voice and call data contracts into
contracts and keep Claude Code internals, ClaudeEvent included, in the adapter".

---

## Step 2: commands, acks and revisions over WebSocket, the page on it, and the event log

Exit criteria: the laptop page holds one WebSocket to the bridge for state, events and commands;
the mute round trip works end to end with the instant local effect and the syncing cue; the
conformance suite passes on the WebSocket; the page's SSE stream and page-only POST routes are
gone; every log line is a typed event in `~/.agentvox/events/` with correlation ids, and surface
traffic is logged with `surface` and `command` ids.

### Task 4: The structured event log and correlation ids

**Files:**

- Create: `packages/contracts/src/correlation.ts`, `packages/server/src/observability/event-log.ts`,
  `packages/server/src/observability/events.ts`, `packages/server/src/observability/redact.ts`
- Test: `packages/server/test/observability/event-log.test.ts`,
  `packages/server/test/observability/redact.test.ts`

**Interfaces:**

- Produces (contracts): `interface CorrelationIds { readonly run?: string; readonly session?:
string; readonly call?: string; readonly surface?: string; readonly request?: string; readonly
permission?: string; readonly mailbox?: string; readonly command?: string }`.
- Produces (`events.ts`): `type EventSource = "bridge" | "router" | "inbox" | "hooks" | "voice" |
"tool" | "surface" | "mailbox" | "cli"` (observability §3.2 with `ui` renamed `surface`; `page`
  arrives with P1); `interface EventCatalogue` mapping each `kind` (`<noun>.<verb>`) to its `data`
  type, starting with `"bridge.started": { version: string; port: number; pid: number }` and
  `"bridge.stopped": Record<string, never>`; `type EventKind = keyof EventCatalogue`;
  `interface EmitInput<K extends EventKind> { level: "info" | "warn" | "error"; src: EventSource;
kind: K; msg: string; ids?: CorrelationIds; data: EventCatalogue[K]; durMs?: number }`;
  `type EventSink = <K extends EventKind>(event: EmitInput<K>) => void`;
  `interface LoggedEvent` = `EmitInput` plus `v: 1`, `ts` (ISO), `seq`, `run`, with ids flattened
  to top-level keys as in observability §3.2.
- Produces (`event-log.ts`): `newRunId(): string` (`r_` plus 6 hex characters);
  `class EventLog { constructor(opts: { dir: string; run: string; now?: () => Date;
maxFileBytes?: number; keepDays?: number; sinks?: readonly ((e: LoggedEvent) => void)[] });
readonly emit: EventSink; get writeErrors(): number; flush(): Promise<void>; close():
Promise<void> }`; `humanLine(e: LoggedEvent): string`; `DEFAULT_EVENTS_DIR` is
  `~/.agentvox/events`, overridable by `VOX_EVENTS_DIR`.
- Produces (`redact.ts`): `redact(value: unknown): unknown`.

- [ ] **Step 1: Write the failing tests**

`redact.test.ts` (fake fixtures only), each from observability §3.2 "Redaction":

```ts
expect(redact("key sk-test-not-real-0123456789abcdef")).toBe("key [redacted:openai-key]");
expect(
  redact("https://b.example/x?X-Amz-Signature=abc123&X-Amz-Credential=AKIATESTNOTREAL0000"),
).toBe("https://b.example/x?X-Amz-Signature=[redacted]&X-Amz-Credential=[redacted]");
expect(redact("https://b.example/p#m=c2VjcmV0")).toBe("https://b.example/p#m=[redacted]");
expect(redact({ sdpOffer: "v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\n" })).toEqual({
  sdpOffer: "[sdp 29 bytes]",
});
expect(redact({ token: "anything", link: "https://x#m=k", user: "Ada" })).toEqual({
  token: "[redacted]",
  link: "[redacted]",
  user: "Ada",
});
```

`event-log.test.ts` with a temp dir and a fixed clock `2026-11-02T19:06:13.412Z`:

- an emitted event lands as one JSON line in `bridge-2026-11-02.jsonl` with `v: 1`, that `ts`,
  `seq: 1`, the run id, `level`, `src`, `kind`, `msg`, ids as top-level keys, and `data`;
- `seq` rises by one per event;
- with `maxFileBytes: 200`, the third event goes to `bridge-2026-11-02-1.jsonl`;
- files dated more than `keepDays: 14` before the clock are deleted at construction, newer ones
  kept;
- a secret in `msg` or `data` is redacted in the file and in what sinks receive;
- with `dir` pointing at a regular file, `emit` does not throw and `writeErrors` becomes 1 after
  `flush()` (the never-blocks invariant);
- `humanLine` renders `2026-11-02T19:06:13.412Z info  router request.handed-over
request=item_1 call=live_1 <msg>`.

- [ ] **Step 2: Run to verify they fail**

Run: `pnpm --filter agentvox exec vitest run test/observability`
Expected: FAIL, modules not found.

- [ ] **Step 3: Implement**

Writes go through one append stream per file, queued in memory; `emit` never awaits. The UTC date
of `now()` picks the file. Redaction runs once per event before any sink.

- [ ] **Step 4: Verify**

Run: `pnpm --filter @agtvox/contracts build && pnpm --filter agentvox exec vitest run test/observability`
Expected: PASS.

- [ ] **Step 5: Gate, changeset, commit**

`pnpm build && pnpm check && pnpm test`; `pnpm changeset --empty` (nothing writes the log yet);
commit "Add the bridge's structured event log with sink redaction".

### Task 5: Every log line becomes a typed event

**Files:**

- Modify: `packages/server/src/cli.ts` (`log()` replaced by an `EventLog` whose human sink writes
  `humanLine` to stdout, or stderr for `error`; `bridge.started` and `bridge.stopped`),
  `packages/server/src/server.ts` (`Logger` and `#log` replaced by `EventSink` and `#emit`;
  `AgentVoxServerOptions.log` becomes `emit?: EventSink`; the run id is passed in as
  `run: string`), `packages/server/src/core/delegation-router.ts` (dep `log` becomes
  `emit: EventSink`), `packages/server/src/mailbox/mailbox.ts` (same),
  `packages/server/src/http/router.ts` (`RouterOptions.log` becomes `emit?: EventSink`, for the
  request-wide refusals), `packages/server/src/claude/hooks-receiver.ts` (dep `log` becomes
  `emit`, for the oversized-payload loss), `packages/server/src/observability/events.ts` (one
  catalogue entry per converted line)
- Test: `packages/server/test/observability/server-events.test.ts`, `packages/server/test/cli/vox.test.ts`,
  `packages/server/test/core/delegation-router.test.ts`, `packages/server/test/mailbox/mailbox.test.ts`,
  `packages/server/test/http/refusal-log.test.ts`, `packages/server/test/http/body-limit.test.ts`,
  `packages/server/test/claude/hooks-receiver.test.ts`
  (assertions on log text become assertions on events), and `test/server-log.test.ts` (from the
  "log every hop" commit)

**Interfaces:**

- Consumes: Task 4's `EventSink`, `EventLog`, `newRunId`, `humanLine`.
- Produces: catalogue kinds for every line in observability §1's table, with these names:
  `session.bound`, `session.adopted`, `session.reachability`, `voice.started`, `voice.ended`,
  `voice.error`, `call.ended`, `call.moved-to-phone`, `call.page-gone`, `request.handed-over`,
  `request.offered`, `request.claimed`, `request.withdrawn`, `request.post-failed`,
  `request.confirmed`, `request.undelivered`, `conversation.resumed`, `permission.fell-through`,
  `permission.resolved`, `hangup.scheduled`, `hangup.failed`, `interrupt.failed`, `voice.dropped`,
  `mailbox.*` (one per mailbox line), `router.event-failed`. From the lines `main` gained with
  "log every hop" and the router and security fixes: `http.refused { method, path, reason: "host"
| "origin" | "body-too-large" }` (never any of the body), `hooks.payload-dropped`,
  `inbox.post.done { what, bytes, totalMs, replyBytes }`, `request.plugin-attached`,
  `request.offered { waiting }`, `request.claimed { waitedMs }`, `request.withdrawn
{ unclaimedMs }`, `request.entered { via }`, `request.refused { reason }`,
  `request.overlapped { previous }` (today's single-slot router replacing an unfinished request; step 4's queue removes it), `request.no-text`, `request.unfollowed`, `request.session-gone`,
  `request.turn-ended { summary }`, `voice.created { createMs, user: "named" | "unnamed" }`,
  `voice.ready { sinceCreateMs }`, `voice.command.sent { kind, chars }` (the router's
  `voice <-` line) and `voice.command.dropped`, `session.first-hook`, `permission.held`,
  `permission.withdrawn`, `permission.released { why }`, `agent.notification { type }`,
  `page.stream.opened` and `page.stream.closed { holdsCall }`, and
  `tool.say.received { chars, outcome: "not-bound-session" }` for the ignored `say`. Each
  carries the ids in scope: `request` for a delegation id, `call` for the live session id,
  `session`, `permission`, `mailbox`, `surface` for a page's client id. Where this list and a
  line on `main` disagree, the line's facts win and the kind is named after them.

- [ ] **Step 1: Write the failing tests**

`test/server-log.test.ts` (from "log every hop") is rewritten to assert the same scenarios as
events, by `kind`, ids and `data`, with its describe and test names kept; `refusal-log.test.ts`
asserts `http.refused` events with no body text in them.

`server-events.test.ts`: a real `AgentVoxServer` with fake OpenAI deps (as `test/server.test.ts`)
and a recording sink. Assert, by `kind` and ids, not by message text:

- `bindSession` of a fixture session emits `session.bound` with `ids.session` equal to its id;
- `createVoiceSession` emits `voice.started` with `ids.call: "live_1"`;
- a delegation from the fake sideband with no plugin attached emits `request.handed-over` with
  `ids.request` equal to the delegation id and `ids.call: "live_1"`.

In `vox.test.ts`, the `vox start` UAT asserts the first stdout line matches
`/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z info  cli bridge\.started /` and that
`$VOX_EVENTS_DIR/bridge-<UTC date>.jsonl` holds a `bridge.started` event whose `run` matches
`/^r_[0-9a-f]{6}$/`. Set `VOX_EVENTS_DIR` to a temp dir in every test that starts a bridge.

- [ ] **Step 2: Run to verify they fail**

Run: `pnpm --filter agentvox exec vitest run test/observability/server-events.test.ts test/cli/vox.test.ts`
Expected: FAIL (`emit` option unknown; the log line has no date).

- [ ] **Step 3: Convert every `log` call to an `emit` with its kind and ids**

No message loses information. The "log every hop" lines convert one for one.

- [ ] **Step 4: Verify**

Run: `pnpm build && pnpm check && pnpm test`
Expected: PASS. `rg -n "#log\(|log\?\.\(|deps\.log" packages/server/src` prints nothing.

- [ ] **Step 5: Changeset and commit**

`.changeset/<name>.md`: `agentvox: minor`, "The bridge records a structured event log, one JSON
event per line, in `~/.agentvox/events/`, kept for 14 days." Commit "Record every bridge log line
as a typed event with correlation ids".

### Task 6: Events for the hops that are still silent

"Log every hop" (on `main`, converted by Task 5) already covers inbox post timing, appends sent to
the voice model, voice start-up timing, the plugin's offer and claim, the first hook from the
bound session, permission holds and the ignored `say`. This task adds what is left.

**Files:**

- Modify: `packages/server/src/claude/inbox.ts` (`postToSession` also reports `connectMs`, which
  `inbox.post.done` gains), `packages/server/src/claude/hooks-receiver.ts` (dep
  `onHookReceived?: (hook: string, sessionId: string | null, bound: boolean) => void`, called
  after the reply is sent, beside the existing `isBoundSession(sessionId, cwd)`),
  `packages/server/src/openai/live-session.ts` (a server `error` keeps its `client_event_id`; a
  `closed` carries its reason), `packages/server/src/server.ts` (the `sent` outcome of `#say`),
  `packages/server/src/observability/events.ts`
- Test: `packages/server/test/claude/inbox.test.ts`, `test/claude/hooks-receiver.test.ts`,
  `test/openai/live-session.test.ts`, `test/observability/server-events.test.ts`

**Interfaces:**

- Produces kinds (observability §3.4): `hooks.received { hook, bound }` (unbound sessions at most
  once per minute per session, with `data.suppressed` counting the hooks skipped since),
  `tool.say.received { chars, outcome: "sent" }` (Task 5 has the `not-bound-session` case),
  `voice.error { code, clientEventId }` (joined to the command it rejected; `voice.error` exists
  from Task 5, this adds `clientEventId`), `voice.closed { reason }`, `voice.said { text }`,
  `voice.trigger { trigger }`; `inbox.post.done` gains `connectMs`.
- `voice.said` logs the sentence in full unless `VOX_LOG_TRANSCRIPT=off`, which logs
  `{ chars }` only (observability §3.2 "Transcripts"; Mike, 2026-11-02). Whichever step builds
  `vox report` leaves transcripts out of the bundle unless `--with-transcript` is passed.

- [ ] **Step 1: Write the failing tests**

- `inbox.test.ts`: posting to a fake socket server that accepts and replies 3 bytes reports
  `replyBytes: 3` and non-negative `connectMs <= totalMs`.
- `hooks-receiver.test.ts`: a `stop` hook from an unbound session gets its 200 reply before
  `onHookReceived("stop", "other", false)` is called (record the order); three hooks from that
  session within a minute (fake clock) yield one `hooks.received` and then
  `data.suppressed: 2` on the next one after the minute; an oversized payload still gets its 200
  and calls nothing (main's acknowledge-and-drop rule).
- `live-session.test.ts`: a server `error` event whose `client_event_id` is the `vc_1` returned
  by `send` is reported with that id; `session.closed` is reported with its reason.
- `server-events.test.ts`: a `say` POST from the bound session emits `tool.say.received` with
  `ids.request` set to the active delegation, `data.chars` equal to the text's length and
  `outcome: "sent"`; with `VOX_LOG_TRANSCRIPT=off`, `voice.said` carries no `text`.

- [ ] **Step 2: Run to verify they fail**

Run: `pnpm --filter agentvox exec vitest run test/claude test/openai test/observability`
Expected: FAIL.

- [ ] **Step 3: Implement**

Hook events are emitted after the HTTP reply, so the hook path never waits on logging.

- [ ] **Step 4: Verify**

Run: `pnpm build && pnpm check && pnpm test`
Expected: PASS.

- [ ] **Step 5: Changeset and commit**

`agentvox: patch`, "The event log also records hook arrivals from sessions the bridge is not bound
to, `say` receipts, what the voice model said, and which command a voice model error answered."
Commit "Log the hops a spoken request crosses that were still silent".

### Task 7: The surface contract: envelopes, domain state and commands

**Files:**

- Create: `packages/contracts/src/surface-state.ts`, `packages/contracts/src/surface-commands.ts`,
  `packages/contracts/src/surface-envelopes.ts`, `packages/contracts/src/websocket-frames.ts`
- Test: `packages/contracts/test/surface.test.ts`

**Interfaces (all exported from `@agtvox/contracts`):**

- `SURFACE_PROTOCOL = 1`.
- `type SurfaceRole = "media" | "control" | "remote-media" | "launcher"`; `interface
SurfaceIdentity { readonly host: string; readonly role: SurfaceRole; readonly id: string }`
  (`host` 1 to 64 characters, `id` 1 to 128). The role says what a surface is, and is what the
  allow list and field visibility key on; the host only names where it runs, so a new host needs
  no contracts change. Roles: `media` holds the mic on the laptop (`host: "page"`, later
  `"native"`); `control` shows state and sends controls without a mic (the band,
  `host: "claude-code"`; later Herdr and MCP apps); `remote-media` holds the mic through the
  mailbox (`host: "phone"`); `launcher` is a one-shot command-line caller such as the start
  script (`host: "cli"`; Mike's `cli` kind, 2026-11-02).
- `interface BridgeState`:

  ```ts
  {
    call: { phase: "idle" | "connecting" | "live" | "ending"; media: "laptop" | "phone" | null };
    muted: boolean;
    session: { agent: string; label: string; cwd: string | null; id: string | null; reachable: boolean; activitySeen: boolean } | null;
    agent: {
      requests: { id: string; delivery: DeliveryState }[]; // every request in flight, oldest first
      lastEnded: { id: string; delivery: "answered" | "undelivered" } | null;
    };
    permission: { id: string; toolName: string; description: string } | null;
    remoteLink?: { id: string; expiresAt: string } | null; // absent for surfaces that may not see it
  }
  ```

  with `bridgeStateSchema`. No field can hold a link or key. `session.agent` is the bound
  adapter's platform id (`"claude-code"` today); `activitySeen` means the adapter has heard from
  the session since binding, by whatever channel (hooks for Claude Code), and replaces today's
  `hooksSeen`. `agent.requests` lists every spoken request not yet in a terminal state, in
  hand-over order, each with its `DeliveryState` (Task 3); `agent.lastEnded` is the most recent one
  that reached `answered` or `undelivered`, so a surface can show "not received" after the fact.
  The shape holds several requests from the start because they queue (Mike's answer to Q2): step
  2's router supplies at most one, and step 4's ledger fills it without a schema change. State is
  the contract: a surface must be able to render from state alone, since the polling transport
  carries no events; events only enrich it.

- Commands: `type CommandName = "call.start" | "call.setMuted" | "call.hangUp" |
"conversation.end" | "remoteLink.mint" | "page.focus"`; `commandArgsSchemas` and
  `commandResultSchemas` keyed by name; `CommandArgs<N>`, `CommandResult<N>`:

  | Name               | Args                                                               | Result                                            |
  | ------------------ | ------------------------------------------------------------------ | ------------------------------------------------- |
  | `call.start`       | `{ sdpOffer: string (non-blank, never trimmed); user?: UserName }` | `{ sdpAnswer: string }`                           |
  | `call.setMuted`    | `{ muted: boolean }`                                               | none                                              |
  | `call.hangUp`      | `{}`                                                               | none                                              |
  | `conversation.end` | `{}`                                                               | none                                              |
  | `remoteLink.mint`  | `{ user?: UserName }`                                              | `{ id: string; link: string; expiresAt: string }` |
  | `page.focus`       | `{}`                                                               | `{ focused: boolean }`                            |

- `type RejectReason = "unknown-command" | "invalid-args" | "not-allowed" | "not-allowed-now" |
"unavailable" | "failed"`.
- Envelopes, discriminated by `type`. Surface to bridge: `{ type: "hello"; protocol: 1; surface:
SurfaceIdentity }`, `{ type: "command"; id: string; name: string; args: unknown }` (`name` is a
  plain string so an unknown command still parses and can be rejected by id). Bridge to surface:
  `{ type: "state"; run: string; rev: number; state: BridgeState }` (one shape whether it answers
  a `hello` or follows a change),
  `{ type: "ack"; commandId: string; rev: number; result?: unknown }`,
  `{ type: "rejected"; commandId: string; reason: RejectReason; message: string }`,
  `{ type: "event"; event: SurfaceEventBody }` where `SurfaceEventBody` is
  `{ kind: "caption"; role: "user" | "assistant"; text: string; final: boolean }`,
  `{ kind: "call.ended"; by: "terminal" | "agent" | "moved-to-phone" }` or
  `{ kind: "log"; level: "info" | "warn" | "error"; message: string }`. Schemas
  `surfaceEnvelopeSchema` and `bridgeEnvelopeSchema`.
- WebSocket framing (a transport concern, not an envelope): `{ type: "heartbeat"; everyMs: number }`
  and `bridgeFrameSchema` = bridge envelope or heartbeat. Close codes `SOCKET_CLOSE` =
  `{ protocol: 4001, noHello: 4002, invalidFrame: 4003 }`.

- [ ] **Step 1: Write the failing tests**

From the design's envelope list: a `hello` with protocol 1 parses, including one with
`{ host: "cli", role: "launcher" }` and one with an unknown host such as `"herdr"`; protocol 2
does not; a `hello` with `role: "terminal"` does not; a
`command` named `"nope"` parses (so it can be rejected); `commandArgsSchemas["call.setMuted"]`
rejects `{ muted: "yes" }`; `call.start` keeps `"v=0\r\n"` byte for byte (the CRLF rule in
`http/api.ts`); a `state` envelope whose state has `remoteLink: { id: "m1", expiresAt: "…", link: "…" }`
fails `bridgeStateSchema` in strict mode (no extra keys, so a link cannot slip in); a state with
`remoteLink` absent parses (the phone's view); a state whose `session` has `hooksSeen` instead of
`activitySeen` fails; a state whose `agent` holds two requests (`"taken-up"` and `"delivered"`)
parses, one with `activeRequestId` instead of `requests` fails, and one with a request in
`"superseded"` fails; `ack.result` is optional.

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm --filter @agtvox/contracts exec vitest run test/surface.test.ts`
Expected: FAIL, not exported.

- [ ] **Step 3: Implement the schemas with `z.strictObject` and types that match them**

- [ ] **Step 4: Verify**

Run: `pnpm --filter @agtvox/contracts test && pnpm check`
Expected: PASS.

- [ ] **Step 5: Changeset and commit**

`pnpm changeset --empty`; commit "Define the surface contract: envelopes, bridge state and
commands".

### Task 8: The bridge's state store: run and revisions

**Files:**

- Create: `packages/server/src/bridge/state-store.ts`
- Test: `packages/server/test/bridge/state-store.test.ts`

**Interfaces:**

- Consumes: `BridgeState` (Task 7), `newRunId` (Task 4).
- Produces: `interface StateChange { run: string; rev: number; state: BridgeState }`;
  `class BridgeStateStore { constructor(initial: BridgeState, run: string); get run(): string;
get rev(): number; get state(): BridgeState; set(next: BridgeState): boolean; subscribe(listener:
(change: StateChange) => void): () => void }`. The store is the bridge's only record of
  published state; `rev` starts at 0.

- [ ] **Step 1: Write the failing test**

Setting a state deep-equal to the current one returns `false`, keeps `rev` and calls no listener;
a changed state returns `true`, sets `rev` to exactly one more, and calls each listener once,
synchronously, in subscription order, with `{ run, rev, state }`; an unsubscribed listener is not
called; `run` never changes.

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm --filter agentvox exec vitest run test/bridge/state-store.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement**

- [ ] **Step 4: Verify** with the same command; expected PASS.

- [ ] **Step 5: Changeset (empty) and commit** "Add the bridge state store with run and revision".

### Task 9: The command dispatcher: allow list, validation, idempotency, ack after apply

**Files:**

- Create: `packages/server/src/bridge/allow-list.ts`, `packages/server/src/bridge/commands.ts`
- Modify: `packages/server/src/observability/events.ts`
- Test: `packages/server/test/bridge/commands.test.ts`

**Interfaces:**

- Consumes: Task 7's commands and envelopes, Task 4's `EventSink` type.
- Produces: `SURFACE_ALLOW_LIST: Readonly<Record<SurfaceRole, readonly CommandName[]>>`, keyed by
  role, never by host: `media`: every command in Task 7; `remote-media`: `call.setMuted`,
  `call.hangUp`, `conversation.end`; `control`: `call.setMuted`, `call.hangUp`, `page.focus`;
  `launcher`: `call.hangUp`, `page.focus`, `remoteLink.mint` (added after step 2 for `vox link`,
  which mints a phone link from the terminal over `POST /api/surface/commands`; Mike: "Yes, add
  vox link"; `control` and `remote-media` still may not mint). `session.bind` joins `launcher` and `control` in step 3,
  when the command exists (Mike, answers 5 and Q3: the start script binds, and a band binds only
  on the user's explicit "bind here" action in it). `remote-media` keeps `conversation.end`
  as the design lists it, though the mailbox cannot express it until follow-up 5a.
- Produces: `SECRET_RESULT_COMMANDS: readonly CommandName[]` = `call.start`, `remoteLink.mint`
  (their results carry an SDP answer or a link whose fragment is the key) and
  `type CommandTransport = "connection" | "stored"`. A transport that answers on the connection
  the command came in on (the WebSocket, `POST /api/surface/commands`) is `connection`; one that
  keeps acks for a later pickup (polling, the mailbox) is `stored`, and the dispatcher rejects a
  secret-result command from it with `not-allowed`, whatever the role's allow list says.
- Produces: `class CommandRefusal extends Error { constructor(readonly reason: Exclude<RejectReason,
"unknown-command" | "invalid-args" | "not-allowed">, message: string) }`;
  `type CommandHandlers = { [N in CommandName]: (surface: SurfaceIdentity, args: CommandArgs<N>)
=> Promise<CommandResult<N>> }`;
  `class CommandDispatcher { constructor(deps: { handlers: CommandHandlers; currentRev: () =>
number; emit?: EventSink; rememberCommands?: number }); dispatch(surface: SurfaceIdentity,
command: { id: string; name: string; args: unknown }, transport: CommandTransport):
Promise<AckEnvelope | RejectedEnvelope> }`. `emit` is optional so Task 10 can land before Tasks 5
  and 6 (see "Dependencies"). Idempotency lives in one bounded structure keyed by
  `(surface.id, command.id)` across all surfaces (default 1 024 entries, oldest evicted first),
  because `POST /api/surface/commands` takes the surface id from the body and the number of ids
  is otherwise unbounded.
- Produces kinds `surface.command { name }`, `surface.ack { name, rev }`,
  `surface.rejected { name, reason }`, all with `ids.surface` and `ids.command`. Arguments and
  results are never part of an event.

- [ ] **Step 1: Write the failing test** (fake handlers that count calls)

- an unknown name is `rejected` with `unknown-command` and calls no handler;
- `remoteLink.mint` from a `control` surface is `rejected` with `not-allowed`, and so is
  `call.setMuted` from a `launcher`; the same command from two hosts with one role gets the same
  answer (`{ host: "claude-code", role: "control" }` and `{ host: "herdr", role: "control" }`);
- `remoteLink.mint` from a `media` surface over a `stored` transport is `rejected` with
  `not-allowed`, and over `connection` reaches the handler;
- `call.setMuted` with `{ muted: 1 }` is `rejected` with `invalid-args`;
- a handler throwing `new CommandRefusal("not-allowed-now", "no call is up")` yields that reason and
  message; any other error yields `failed` with its message;
- a successful handler yields `{ type: "ack", commandId, rev: currentRev() }` read after the handler
  resolved, with `result` only when the command has one;
- the same `(surface.id, command.id)` sent twice, including while the first is still running,
  calls the handler once and answers both with the identical envelope; the same command id from
  another surface id runs again;
- with `rememberCommands: 3`, four distinct `(surface, command)` pairs spread over three surface
  ids make the oldest pair run again (one bound for all surfaces);
- **Review focus 2:** dispatching `call.start` with `sdpOffer: "v=0\r\nsecret-sdp"` and a handler
  returning `{ sdpAnswer: "v=0 answer" }`, then `remoteLink.mint` returning a link
  `https://b.example/p#m=key-not-real`: no emitted event, serialized, contains `secret-sdp`,
  `v=0 answer` or `key-not-real`.

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm --filter agentvox exec vitest run test/bridge/commands.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

Order of checks: unknown name, the role's allow list, the secret-result rule for `stored`
transports, argument schema, then the handler. Idempotency keeps the outcome promise per
`(surface.id, command.id)` in one insertion-ordered map and evicts the oldest past the bound.

- [ ] **Step 4: Verify** with the same command; expected PASS.

- [ ] **Step 5: Changeset (empty) and commit** "Add the surface command dispatcher".

### Task 10: The bridge publishes `BridgeState`, handles commands, and accepts `POST /api/surface/commands`

**Files:**

- Create: `packages/server/src/bridge/derive-state.ts`, `packages/server/src/http/commands-api.ts`
- Modify: `packages/server/src/server.ts`, `packages/server/src/core/delegation-router.ts`
  (`requestsInFlight()` only)
- Test: `packages/server/test/bridge/derive-state.test.ts`, `packages/server/test/http/commands-api.test.ts`,
  `packages/server/test/core/delegation-router.test.ts`

**Interfaces:**

- Consumes: Tasks 8 and 9. Not Tasks 5 and 6: the dispatcher's `emit` is optional, so this task
  can land first; whichever of it and Task 5 lands second resolves the `server.ts` conflict.
- Produces: `interface BridgeStateInput { agent: string; bound: { label: string; cwd: string |
null; sessionId: string | null } | null; sessionReachable: boolean; activitySeen: boolean;
callPhase: BridgeState["call"]["phase"];
callMedia: "laptop" | "phone" | null; muted: boolean;
requests: readonly { id: string; delivery: DeliveryState }[];
lastEndedRequest: { id: string; delivery: "answered" | "undelivered" } | null;
pendingPermission: { requestId: string; toolName: string; description: string } | null;
pendingLink: { id: string; expiresAt: string } | null }`;
  `deriveBridgeState(input: BridgeStateInput): BridgeState` (includes `remoteLink`; transports
  strip it for the `remote-media` role). `agent` is `"claude-code"`; `activitySeen` is today's
  `#hooksSeen`.
- Produces on `DelegationRouter`: `requestsInFlight(): readonly { id: string; delivery:
DeliveryState }[]`, the router's read-only view of its spoken requests, which `server.ts` feeds
  into `BridgeStateInput.requests` (`lastEndedRequest` is `null` until step 4). Over today's
  single slot it answers at most one entry: the active delegation, `"delivered"` while its
  confirmation window is open and `"taken-up"` once confirmed. Step 4 reimplements it over the
  ledger with the same signature.
- Produces: `SURFACE_COMMANDS_PATH = "/api/surface/commands"` (the surface routes share the
  `/api/surface` prefix: the upgrade in Task 12, the snapshot read in step 3);
  `registerCommandRoutes(router: Router, deps: { dispatch: CommandDispatcher["dispatch"] }):
void`. Body `{ surface: SurfaceIdentity; command: CommandEnvelope }`, dispatched as a
  `connection` transport; answers `200` with the `ack` or `rejected` envelope, `400 { error }`
  when the body is not that shape, `403` for a non-local `Origin` (via `registerLocalPost`).
- Produces in `AgentVoxServer`: `get stateStore(): BridgeStateStore`, a `#callPhase` that is
  `connecting` while any queued call set-up (`#callSetups`) is pending and `ending` while
  `live.close()` awaits,
  and handlers:

  | Command            | Handler                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
  | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `call.start`       | `createVoiceSession({ sdpOffer, clientId: surface.id, userName: user ?? null })`, which on `main` runs set-ups one at a time and lets the latest start replace the call before it, so a start is never refused for another call; `VoiceUnavailableError` → `unavailable`; any other error → `failed`.                                                                                                                                                                                                                                                                             |
  | `call.setMuted`    | Records the mute and mirrors it to the voice model. From the call's owner (the device holding the mic) it is never refused while its call is `connecting` or `live`: a mute sent while connecting is kept and applied when the session opens, and a failure to mirror it to the voice model is logged, not turned into a rejection. From any other allowed surface while a call is up, the same change; the mic holder applies it from state (Task 15). No call up → ack with no state change: there is no mic to record, and a media surface never sees a mute rejected.         |
  | `call.hangUp`      | `media`: `endVoice(surface.id)`; a call owned by another page → `not-allowed-now`; other roles: `endVoice(null)`. While `connecting`, it cancels the set-up: every set-up queued or running when the hang-up arrives is marked cancelled; `main`'s serialized `createVoiceSession` still runs each to completion, and a cancelled one's session is closed as soon as it opens and its `call.start` is `rejected` with `not-allowed-now`. A `call.start` sent after the hang-up is unaffected (the latest start still wins). No call up → ack (the asked-for state already holds). |
  | `conversation.end` | `#delegation.endConversation()`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
  | `remoteLink.mint`  | not configured → `unavailable`; `MailboxBusyError` → `not-allowed-now`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
  | `page.focus`       | `{ focused: await focusPage() }`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

  `#publishStatus()` also calls `stateStore.set(deriveBridgeState(…))`; `status()` and
  `/api/state` are unchanged.

- [ ] **Step 1: Write the failing tests**

`derive-state.test.ts`: a phone-owned live call (`callMedia: "phone"`) maps to
`call: { phase: "live", media: "phone" }`; no bound session maps `session: null`; muted with
`callPhase: "idle"` maps `muted: false` (today's `voiceMuted` rule), and muted while `connecting`
maps `muted: true` (a mute pressed before the session opened); `requests: [{ id: "r1", delivery:
"delivered" }]` maps to `agent.requests` unchanged and `lastEndedRequest: null` to
`agent.lastEnded: null`. In `delegation-router.test.ts`, `requestsInFlight()` is `[]` before any
delegation, `[{ id, delivery: "delivered" }]` after one is handed over, and `"taken-up"` once its
UserPromptSubmit arrives.

`commands-api.test.ts`, with a real `AgentVoxServer` and fake OpenAI deps whose sideband records
sent events:

- `call.start` from `{ host: "page", role: "media", id: "p1" }` answers an `ack` with
  `result: { sdpAnswer: "v=0 answer" }` and `GET /api/state` shows `voiceConnected: true`;
- `call.setMuted { muted: true }` answers an `ack` whose `rev` equals `stateStore.rev`, the store's
  state has `muted: true`, and the sideband saw exactly one `session.input_audio.mute`; posting the
  same command id again answers the same `ack` and the sideband still saw one;
- `call.hangUp` from page `p2` while `p1` holds the call is `rejected` with `not-allowed-now`, and
  the call stays up;
- `call.start` from `p2` while `p1`'s set-up is still pending (a deferred fake) answers an `ack`
  for both, and afterwards `p2` owns the call (the latest start wins, as on `main`);
- `call.setMuted { muted: true }` with no call answers an `ack`, and the state still has
  `muted: false` and the sideband saw nothing;
- `call.hangUp` from the band while `p1`'s `call.start` awaits OpenAI (a deferred fake): once the
  fake resolves, `p1`'s `call.start` is `rejected` with `not-allowed-now`, the fake session was
  closed, and the state is `call.phase: "idle"`; a `call.start` from `p1` sent after the hang-up
  then succeeds;
- the mic holder's mute is never refused: `call.setMuted { muted: true }` from `p1` while its
  `call.start` still awaits OpenAI (a deferred fake) answers an `ack`, and once the call is live
  the sideband has seen `session.input_audio.mute` and the state has `muted: true`; with a fake
  sideband whose `send` throws, `call.setMuted` from `p1` still answers an `ack` with
  `muted: true` in the state;
- a mute from another surface: `call.setMuted { muted: true }` from `{ host: "claude-code", role: "control", id: "s1" }`
  while `p1`'s call is live answers an `ack` and the state has `muted: true`;
- a body without `surface` answers `400`; `Origin: https://evil.example` answers `403` (from the
  router's entry check on `main`, and again from `registerLocalPost`).

- [ ] **Step 2: Run to verify they fail**

Run: `pnpm --filter agentvox exec vitest run test/bridge/derive-state.test.ts test/http/commands-api.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

- [ ] **Step 4: Verify**

Run: `pnpm build && pnpm check && pnpm test`
Expected: PASS.

- [ ] **Step 5: Changeset (empty: nothing calls the route yet) and commit** "Publish revisioned
      bridge state and accept surface commands over POST".

### Task 11: WebSocket upgrades behind the Host and Origin guards

**Files:**

- Modify: `packages/server/src/http/router.ts` (gains `onUpgrade`; `isLocalOrigin`,
  `isAllowedHost` and the refusal events already exist on `main` and are reused, not copied)
- Test: `packages/server/test/http/upgrade-guard.test.ts`

**Interfaces:**

- Produces: `type UpgradeHandler = (req: IncomingMessage, socket: Duplex, head: Buffer) => void`;
  `Router.onUpgrade(path: string, handler: UpgradeHandler): this`. `createServer()` answers an
  upgrade with a raw `HTTP/1.1 403` and destroys the socket when the `Host` fails `isAllowedHost`
  or `Origin` fails `isLocalOrigin` (both from `main`), `404` for an unregistered path, and
  otherwise calls the handler. A refused upgrade is reported through the same refusal channel as a
  refused request (the router's `log` option on `main`, `http.refused` once Task 5 converts it),
  with the path and the quoted `Host` or `Origin` only. The HTTP body cap does
  not apply to upgrades; the WebSocket's own `maxPayload` does (Task 12).

- [ ] **Step 1: Write the failing test** (raw `node:http` requests with `Connection: Upgrade`,
      `Upgrade: websocket`; cite `@see` RFC 6455 §4.1 and §10.2)

- **Review focus 1:** `Origin: https://evil.example` with a loopback `Host` gets `403` and the
  handler is never called;
- `Host: evil.example:7331` gets `403`;
- `Origin: http://localhost:7331` and no `Origin` at all both reach the handler;
- an unregistered path gets `404`;
- an `Origin: null` upgrade (a sandboxed page) gets `403`, as `main`'s `isLocalOrigin` refuses it
  for HTTP;
- a refused upgrade is reported once through the router's refusal channel, naming the cross-site
  `Origin`.

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm --filter agentvox exec vitest run test/http/upgrade-guard.test.ts`
Expected: FAIL, `onUpgrade` is not a function.

- [ ] **Step 3: Implement** in `router.ts`, adding the upgrade path to the module comment's list of
      request-wide policies applied at an entry point, and why `Origin` matters for WebSockets
      (no CORS preflight).

- [ ] **Step 4: Verify**: `pnpm build && pnpm check && pnpm test`, expected PASS.

- [ ] **Step 5: Changeset (empty) and commit** "Guard WebSocket upgrades by Host and Origin".

### Task 12: The WebSocket surface transport

**Files:**

- Create: `packages/server/src/http/surface-socket.ts`
- Modify: `packages/server/src/server.ts`, `packages/server/src/observability/events.ts`
- Test: `packages/server/test/http/surface-socket.test.ts`

**Interfaces:**

- Consumes: Tasks 7 to 11.
- Produces: `SURFACE_SOCKET_PATH = "/api/surface"`;
  `class SurfaceSocket { constructor(deps: { store: BridgeStateStore; dispatch:
CommandDispatcher["dispatch"]; emit?: EventSink; heartbeatMs?: number; helloTimeoutMs?: number;
maxPayloadBytes?: number; onSurfaceSeen?: (id: string) => void; onSurfaceGone?: (id: string) =>
void }); register(router: Router): void; broadcastEvent(event: SurfaceEventBody): void;
hasSurface(id: string): boolean; close(): void }`. `emit` is optional, as in Task 9. Defaults:
  heartbeat 15 000 ms, hello timeout 5 000 ms, max payload 262 144 bytes.
- Behavior: the first frame must be `hello` (else close `4002`); an unsupported protocol closes
  `4001`; a frame that is not JSON or not an envelope closes `4003`; an oversized frame closes
  `1009`. After `hello`: one `state`; every store change goes to every greeted connection as a
  `state`; a `command` goes to `dispatch` (as a `connection` transport) and its `ack` or
  `rejected` goes to that connection only. Resync happens only on reconnect (a new `hello`) and
  on a new `run`; a `rev` gap needs nothing, since every `state` is complete. `remoteLink` is
  removed from the state for the `remote-media` role. A heartbeat frame goes out every
  `heartbeatMs`; a WebSocket ping too, and a connection that misses two pongs is terminated.
  `onSurfaceSeen` and `onSurfaceGone` count connections per surface id, so a second tab or a quick
  reconnect is not "gone".
- Server wiring: `#broadcast(UiEvent)` also maps `caption` to a `caption` event, `call` states to
  `call.ended { by }`, and `log` to a `log` event. The page-gone grace treats a page as present if
  either the SSE stream or the socket holds its id.
- Produces kinds `surface.connected { host, role }` and `surface.closed { code }` with
  `ids.surface`.

- [ ] **Step 1: Write the failing test** (real `AgentVoxServer`, fake OpenAI deps, Node's global
      `WebSocket`; cite `@see` RFC 6455 §7.4 for close codes)

- `hello` from page `p1` is answered by a `state` whose `run` equals `stateStore.run`, whose
  `rev` equals `stateStore.rev`, and whose state has `call.phase: "idle"`;
- with pages `p1` and `p2` connected, `p1`'s `call.start` gives `p1` a `state` with
  `call.phase: "live"` and an `ack` carrying the SDP answer; `p2` gets the `state` and no `ack`,
  and no frame `p2` receives contains `v=0 answer` (acks and results go only to the sender);
- a `hello` with `role: "remote-media"` gets a state with no `remoteLink` key, whatever its
  `host`;
- a `command` before `hello` closes with `4002`; `hello` with protocol 2 closes with `4001`;
- **Review focus 5:** a 300 000-byte frame closes that connection with `1009`, and `p2`'s connection
  still receives the next `state`; a frame `{"type":"nope"}` closes with `4003`;
- with `heartbeatMs: 50`, a client receives a `{ type: "heartbeat", everyMs: 50 }` frame;
- the call owner's socket closing starts the 5 s grace and hangs up (fake timers); reconnecting
  within it does not.

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm --filter agentvox exec vitest run test/http/surface-socket.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement** with `new WebSocketServer({ noServer: true, maxPayload })` from `ws`
      and `handleUpgrade` inside the router's upgrade handler.

- [ ] **Step 4: Verify**: `pnpm build && pnpm check && pnpm test`, expected PASS.

- [ ] **Step 5: Changeset (empty: no surface uses it yet) and commit** "Carry the surface contract
      over a loopback WebSocket".

### Task 13: The shared transport conformance suite, run on the WebSocket

**Files:**

- Create: `packages/server/test/conformance/surface-transport-suite.ts`,
  `packages/server/test/conformance/websocket-harness.ts`,
  `packages/server/test/conformance/websocket.conformance.test.ts`

**Interfaces:**

- Consumes: Task 12, and Task 15's `MuteControl` (the suite drives it for the mute round trip; if
  Task 15 is not merged yet, land this task after it).
- Produces, for steps 3 and 5 to reuse:
  `interface SurfaceClient { send(envelope: SurfaceEnvelope): void; next<T extends
BridgeEnvelope["type"]>(type: T, match?: (e: Extract<BridgeEnvelope, { type: T }>) => boolean,
timeoutMs?: number): Promise<Extract<BridgeEnvelope, { type: T }>>; close(): Promise<void> }`;
  `interface TransportHarness { connect(surface: SurfaceIdentity): Promise<SurfaceClient>;
startCall(): Promise<void>; restartBridge(): Promise<void>; close(): Promise<void> }`;
  `describeSurfaceTransport(name: string, makeHarness: () => Promise<TransportHarness>): void`.

- [ ] **Step 1: Write the suite and the WebSocket harness** (this task is all test). The cases,
      from the design's list:

- **Mute round trip:** after `startCall()`, a `MuteControl` on the call owner's client whose
  `sendCommand` sends `call.setMuted` through it: `press()` calls `applyToMic(true)` before any
  frame is sent and its view reads `{ muted: true, syncing: true }`; the client then receives a
  `state` with `muted: true` at some `rev` r and an `ack` with `rev` r; after both reach the
  control, the view reads `{ muted: true, syncing: false }`.
- **Mute from another surface:** with the owner's `MuteControl` settled unmuted, a `control`
  client sends `call.setMuted { muted: true }` and gets an `ack`; the owner's client receives the
  `state`, and its control calls `applyToMic(true)` and reads `{ muted: true, syncing: false }`.
- **Rejected command:** after `startCall()`, `call.hangUp` from a page that does not own the call
  is `rejected` with `not-allowed-now`, and the call stays up.
- **Disallowed command:** `remoteLink.mint` from the `control` role is `rejected` with
  `not-allowed`.
- **Repeated command id:** two sends of one `call.setMuted` yield two identical `ack`s and one
  state change (a second `state` never arrives within 200 ms).
- **Reconnect resync:** close, reconnect with the same surface id, `hello`: the `state` has the
  same `run` and the current `rev` and state.
- **Bridge restart:** `restartBridge()`, reconnect: the `state` has a different `run`.

- [ ] **Step 2: Run it**

Run: `pnpm --filter agentvox exec vitest run test/conformance`
Expected: PASS against Task 12. If a case fails, it is a bug in Task 12's transport: fix the
transport, not the case.

- [ ] **Step 3: Changeset (none needed: tests only) and commit** "Add the surface transport
      conformance suite and run it on the WebSocket".

### Task 14: The page's bridge connection (DOM-free)

**Files:**

- Create: `packages/server/src/web/bridge-connection.ts`
- Test: `packages/server/test/web/bridge-connection.test.ts` (unit, fake socket),
  `packages/server/test/web/bridge-connection.integration.test.ts` (real bridge, Node `WebSocket`)

**Interfaces:**

- Consumes: Task 7.
- Produces: `interface SocketLike { send(data: string): void; close(code?: number): void;
readyState: number; onopen; onmessage; onclose }` (the browser `WebSocket` subset);
  `type CommandOutcome<N extends CommandName> = { ok: true; rev: number; result: CommandResult<N> }
| { ok: false; reason: RejectReason | "bridge-restarted"; message: string }`;
  `type LinkState = "connecting" | "open" | "lost"`;
  `class BridgeConnection { constructor(opts: { url: string; surface: SurfaceIdentity;
createSocket: (url: string) => SocketLike; onState: (state: BridgeState, rev: number, run:
string) => void; onEvent: (event: SurfaceEventBody) => void; onLink: (link: LinkState) => void;
setTimer?: (fn: () => void, ms: number) => () => void; newCommandId?: () => string });
start(): void; stop(): void; send<N extends CommandName>(name: N, args: CommandArgs<N>):
Promise<CommandOutcome<N>> }`.
- Rules: `hello` on open; `onState` for the first `state` after each `hello`, and for a later
  `state` whose `rev` is greater than the last (an older one is ignored; a gap needs nothing,
  since each `state` is complete). Commands sent while not open wait and go out after the next
  `state`.
  Reconnect after close with delays of 1, 2, 4, 8, then 10 s. After a reconnect to the same `run`,
  unanswered commands are resent with their original ids; to a different `run`, they settle as
  `{ ok: false, reason: "bridge-restarted" }` and are not resent. `ack.result` is validated
  with `commandResultSchemas[name]`; a result that fails is `{ ok: false, reason: "failed" }`.
  The link reads `lost` when no frame (heartbeat included) arrives for 2.5 heartbeat intervals.

- [ ] **Step 1: Write the failing tests**

Unit (fake socket, fake timers):

- the first frame sent after open is `{ type: "hello", protocol: 1, surface }`;
- a `state` at rev 5 after one at rev 3 calls `onState` with rev 5 and sends nothing; a `state`
  at rev 4 after that is ignored;
- `send("call.setMuted", { muted: true })` while connecting sends nothing until the first `state`,
  then one `command`;
- after a close, reconnection attempts happen at 1 000, 2 000 and 4 000 ms;
- **Review focus 4:** a pending `call.start` across a reconnect whose `state` has a new `run`
  resolves `{ ok: false, reason: "bridge-restarted" }` and is never sent to the new socket; a
  pending `call.setMuted` across a reconnect with the same `run` is resent with the same id.

Integration (real `AgentVoxServer`, fake OpenAI deps, `createSocket: (u) => new WebSocket(u)`):
connect, get a state with `call.phase: "idle"`; `send("remoteLink.mint", {})` with no mailbox
configured resolves `{ ok: false, reason: "unavailable" }` (a real rejection through the real
socket; mute is not used here because the mic holder's mute is never refused); close the server
and start a new one on the same port: `onState` is called with a different `run`. **A new run while
live:** start a call with `send("call.start", …)` (fake OpenAI), restart the server on the same
port: `onState` reports the new `run` with `call.phase: "idle"`, and a `call.setMuted` pending
across the restart settles `bridge-restarted`; these are the inputs Task 16's `page-session`
turns into "the call ended, the bridge restarted".

- [ ] **Step 2: Run to verify they fail**

Run: `pnpm --filter agentvox exec vitest run test/web/bridge-connection`
Expected: FAIL.

- [ ] **Step 3: Implement**

- [ ] **Step 4: Verify**: `pnpm build && pnpm check && pnpm test`, expected PASS (the web
      tsconfig typechecks it with the DOM lib).

- [ ] **Step 5: Changeset (empty) and commit** "Add the page's connection to the bridge".

### Task 15: Mute control: the mic holder decides, the bridge records

**Files:**

- Create: `packages/server/src/web/mute-control.ts`
- Test: `packages/server/test/web/mute-control.test.ts`

**Interfaces:**

- Produces: `class MuteControl { constructor(deps: { applyToMic: (muted: boolean) => void;
sendCommand: (muted: boolean) => Promise<{ ok: true; rev: number } | { ok: false }>; setTimer?:
(fn: () => void, ms: number) => () => void; retryDelaysMs?: readonly number[] }); press(): void;
onConfirmedState(muted: boolean, rev: number): void; view(): { muted: boolean; syncing: boolean
}; reset(): void }`. Default `retryDelaysMs` `[500, 1000, 2000, 5000]`, the last repeating.
- Rules (the design's "Decided" mute item, as Mike restated it on 2026-11-02). The device holding
  the mic is authoritative for its own mic:
  - `press()` flips the local value and calls `applyToMic` synchronously, in both directions, then
    syncs the new value to the bridge in the background. Nothing that happens to the sync (slow,
    rejected, failed, thrown) ever calls `applyToMic` or changes the local value.
  - A sync that resolves `{ ok: false }` or throws is retried with the latest local value after
    the next delay in `retryDelaysMs`, until one is acked. A newer press cancels a pending retry
    and supersedes the older sync; the older ack is ignored.
  - The sync has landed when its ack has arrived and a confirmed state with `rev >= ack.rev` has
    arrived, in either order. Until then, confirmed states are recorded but never applied to the
    mic, so a stale state cannot undo the press.
  - With no sync outstanding, a confirmed state that differs from the local value is a mute set
    from another surface through the bridge, and is applied at once (`applyToMic`). That includes
    a state at `rev > ack.rev` that differs once a sync has landed: the bridge never reverts the
    holder's press, so a later difference can only be another surface's change.
  - `view().syncing` is true exactly while a sync is outstanding (sent, waiting to retry, or acked
    but its state not yet seen). It drives the button's syncing cue.
  - `reset()` (the call ended or its media moved) cancels retries and forgets the outstanding sync.

- [ ] **Step 1: Write the failing tests** (values from Mike's mute decision; fake timers)

- `press()` calls `applyToMic(true)` before `sendCommand` resolves; `view()` is
  `{ muted: true, syncing: true }`;
- ack rev 5, then confirmed `(true, 5)`: `{ muted: true, syncing: false }`;
- confirmed `(true, 5)` first, then ack rev 5: the same;
- ack rev 5, then confirmed `(false, 6)` (the band unmuted after the press landed):
  `applyToMic(false)` and `{ muted: false, syncing: false }`;
- **Review focus 3:** after `press()` (mute), a confirmed `(false, 4)` that left before the press
  arrives: `applyToMic` is not called again and the view stays `{ muted: true, syncing: true }`;
  three presses in a row end muted with one `applyToMic` per press and only the third ack counted;
- **Review focus 3, unmute direction:** press to mute (acked, state `(true, 3)`), then press to
  unmute whose sync resolves `{ ok: false }`: `applyToMic` was called with `false` once and never
  again with `true`; the view is `{ muted: false, syncing: true }`; after 500 ms `sendCommand(false)`
  is called again, and after its ack and state `(false, 4)` the view is
  `{ muted: false, syncing: false }`;
- a `sendCommand` that throws is retried the same way; two failures in a row retry at 500 then
  1 000 ms;
- a press while a retry is waiting cancels that retry and sends only the newer value;
- after `reset()`, no retry fires and a confirmed state is applied as a remote change;
- no sync outstanding, confirmed `(true, 9)`: `applyToMic(true)` and
  `{ muted: true, syncing: false }`.

- [ ] **Step 2: Run to verify they fail**

Run: `pnpm --filter agentvox exec vitest run test/web/mute-control.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

- [ ] **Step 4: Verify** with the same command; expected PASS.

- [ ] **Step 5: Changeset (empty) and commit** "Add the page's mute control, authoritative for its
      own mic".

### Task 16: The call view and the page's session decisions read `BridgeState`

The page's rendering and its session decisions move to the domain state before its transport
does, so Task 17 only rewires inputs. The decisions that live in `main.ts` today (duplicate tab or
handover, a call ended in the other tab, autostart, what leaving the page sends) move into a
DOM-free `page-session.ts` with unit tests, because Task 17 is otherwise the riskiest change with
the thinnest tests. The phone keeps reading its sealed `ServerStatus` through an adapter until
step 5.

**Files:**

- Create: `packages/server/src/web/legacy-status.ts`, `packages/server/src/web/page-session.ts`
- Modify: `packages/server/src/web/call-view.ts` (`BridgeFacts.status` becomes
  `state: BridgeState | null`; `CallFacts` gains `muteSyncing: boolean`; `CallView` gains
  `muteSyncing: boolean`), `packages/server/src/web/main.ts` (converts the SSE status and the
  phone's reading with the adapter; sets `muteSyncing: false` for now),
  `packages/server/src/web/transport-types.ts` (`BridgeReading.status` stays `ServerStatus`);
  `main.ts` also hands its session decisions to `PageSession` and only carries out the effects
- Test: `packages/server/test/web/call-view.test.ts`, `packages/server/test/web/legacy-status.test.ts`,
  `packages/server/test/web/page-session.test.ts`

**Interfaces:**

- Produces: `bridgeStateFromStatus(status: ServerStatus, media: "laptop" | "phone"): BridgeState`
  (to be deleted in step 5): `voiceConnected` maps to `call.phase` `live` or `idle`, with `media`
  when live; `voiceMuted` to `muted`; `boundSession` plus `sessionReachable` and `hooksSeen` to
  `session` (with `agent: "claude-code"` and `activitySeen` from `hooksSeen`); `activeDelegationId` to `agent.requests` as one entry with `delivery: "delivered"` (the status
  carries no confirmation flag; nothing renders delivery until step 4, and this adapter is deleted in
  step 5), or `[]`, with `agent.lastEnded: null`; `pendingPermission.requestId` to
  `permission.id`; `mailbox.pending` to `remoteLink: { id, expiresAt }` (never the link).
- Produces (`page-session.ts`): `type PageSessionInput = { type: "loaded"; autostart: boolean;
remote: boolean; linkSpent: boolean } | { type: "state"; run: string; state: BridgeState } | {
type: "no-state-yet" } | { type: "local-call"; phase: "idle" | "connecting" | "live" } | { type:
"pagehide" }`; `type PageSessionEffect = { kind: "start-call" } | { kind: "show-duplicate" } | {
kind: "leave-duplicate" } | { kind: "close-tab"; message: string } | { kind: "end-local-call";
why: "bridge-restarted" } | { kind: "send-hang-up" }`; `class PageSession { constructor(opts: {
now: () => number; handoverMs?: number }); handle(input: PageSessionInput): PageSessionEffect[]
}`. `handoverMs` defaults to today's `HANDOVER_MS`, 3 000. Until Task 17, `main.ts` feeds SSE
  statuses through the adapter with a fixed `run` (`"sse"`), so the new-run rule is idle until
  the WebSocket supplies real runs.
- Rules, from `main.ts` today plus the new run: a remote-link page starts its call on load unless
  the link is spent; a local page waits for its first state: a call that is not `idle` means
  another tab holds it (`show-duplicate`), otherwise `start-call` if `autostart`; no state within
  3 s (`no-state-yet`) starts the call if `autostart`. While duplicate, a state whose call is
  `idle` within `handoverMs` of entering duplicate is a reload's handover (`leave-duplicate`, then
  `start-call` if `autostart`); later, it closes the tab with "The call ended in the other tab.
  You can close this tab." A state with a `run` different from the last while this page's local
  call is not `idle` yields `end-local-call` with `why: "bridge-restarted"`. `pagehide` yields
  `send-hang-up` only while the local call is not `idle`.

- [ ] **Step 1: Write the failing tests**

`page-session.test.ts` (fake clock), one case per rule above: duplicate on a first state with
`call.phase: "live"`; autostart on a first `idle` state and none without `autostart`; autostart
after `no-state-yet`; handover when the call goes `idle` 2 999 ms after entering duplicate, and
`close-tab` with the exact message at 3 000 ms; `end-local-call` on a new `run` while the local
call is `live`, and nothing on a new `run` while it is `idle`; `pagehide` gives `send-hang-up`
while `connecting` or `live` and nothing while `idle`; a remote-link page with a spent link starts
nothing.

`legacy-status.test.ts` asserts each mapping above, field by field, and that the result passes
`bridgeStateSchema`. In `call-view.test.ts`, replace the `ServerStatus` fixtures with the
equivalent `BridgeState` fixtures and keep every expected value (the view must not change); add:
with `muteSyncing: true`, `view.muteSyncing` is true and every other field, `muted` included,
equals the `muteSyncing: false` view (the cue never changes what the button says).

- [ ] **Step 2: Run to verify they fail**

Run: `pnpm --filter agentvox exec vitest run test/web/call-view.test.ts test/web/legacy-status.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

- [ ] **Step 4: Verify**: `pnpm build && pnpm check && pnpm test`, expected PASS. Then preview the
      page with the `preview-companion-page` skill on a second port and confirm it looks as before.

- [ ] **Step 5: Changeset (empty) and commit** "Render the companion page from bridge state".

### Task 17: The laptop page on the WebSocket

**Files:**

- Modify: `packages/server/src/web/transport-types.ts` (`Transport` loses `fetch`, `eventsUrl`;
  gains `bridge: BridgeConnection | null`; `reportMute` and `watchBridge` stay for the mailbox),
  `packages/server/src/web/transport.ts` (`localTransport` builds a `BridgeConnection` to
  `ws://<host>/api/surface` with `surface: { host: "page", role: "media", id: clientId }`, and its `exchange`
  sends `call.start`), `packages/server/src/web/main.ts`, `packages/server/public/style.css`,
  `packages/server/public/index.html` (if the mute button needs the attribute's initial value)
- Test: `packages/server/test/web/transport.test.ts`, `packages/server/test/web/visualiser-page.test.ts`
  (or a new `test/web/mute-button-page.test.ts`)

**Interfaces:**

- Consumes: Tasks 12, 14, 15, 16.
- `main.ts` behavior, by today's feature:

  | Today                                             | On the WebSocket                                                                                                                                                                                                           |
  | ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `EventSource` status, heartbeats, stream health   | `onState` sets `facts.bridge.state` and feeds `PageSession` the real `run`; `onLink` sets `facts.bridge.stream`.                                                                                                           |
  | `caption`, `log`, `call` UI events                | `onEvent`: `caption`, `log`, `call.ended { by }`.                                                                                                                                                                          |
  | `POST /api/session`                               | `exchange` sends `call.start`; a rejection throws an `Error` with the bridge's `message`; an aborted exchange ignores the outcome.                                                                                         |
  | Mute press, `reportMute`, `MuteSync`              | Local page: `MuteControl` (`applyToMic` is `voice.setMuted`; `onConfirmedState` from each state while live); `facts.muteSyncing` from its view; `reset()` when the call ends. The phone keeps `MuteSync` and `reportMute`. |
  | `POST /api/mailbox/link`, link from status        | `remoteLink.mint`; the link from the ack's `result` is kept in memory with its id and shown while `state.remoteLink.id` matches. A reloaded page sees `remoteLink` without a link and offers "New link".                   |
  | `POST /api/page/focus`                            | `page.focus`; `result.focused` false shows the same notice.                                                                                                                                                                |
  | `POST /api/conversation/end`                      | `conversation.end`.                                                                                                                                                                                                        |
  | `fetch("/api/state")` duplicate-tab check         | `PageSession` (Task 16) gets the first `state`, or `no-state-yet` after 3 s; `main.ts` only carries out its effects.                                                                                                       |
  | `pagehide` `POST /api/voice/end` with `keepalive` | On `PageSession`'s `send-hang-up`, posts `{ surface, command: { type: "command", id, name: "call.hangUp", args: {} } }` to `/api/surface/commands` with `keepalive`.                                                       |

- The mute button carries `data-syncing="true" | "false"` from `view.muteSyncing`; `style.css`
  gives `#mute[data-syncing="true"]` a syncing cue (Mike: "the button can have a visual cue for
  that state synchronization, but it always responds immediately") that leaves the muted and
  unmuted looks readable underneath.

- [ ] **Step 1: Write the failing tests**

- `transport.test.ts`: `localTransport`'s `exchange` with a fake `BridgeConnection` whose `send`
  resolves `{ ok: true, rev: 1, result: { sdpAnswer: "v=0 a" } }` resolves `{ sdp: "v=0 a" }` and
  sent `("call.start", { sdpOffer, user: "Ada" })` when the page names Ada; a
  `{ ok: false, reason: "unavailable", message: "voice is off" }` rejects with "voice is off".
  Remove the cases for the retired fetch paths and `reportMute` of the local transport.
- Page structural test: `style.css` has a rule whose selector includes
  `#mute[data-syncing="true"]`, and its declarations differ from the muted state's rule.

- [ ] **Step 2: Run to verify they fail**

Run: `pnpm --filter agentvox exec vitest run test/web`
Expected: FAIL.

- [ ] **Step 3: Implement** the table above in `main.ts` and `transport.ts`, and update the module
      comments of `main.ts` and `transport.ts` to describe the WebSocket.

- [ ] **Step 4: Verify**

Run: `pnpm build && pnpm check && pnpm test`, expected PASS. Then, per the
`run-agentvox-locally` and `preview-companion-page` skills, run a second bridge on port 7444 and
check by hand: start a call; Mute flips the button and silences the mic at once with the syncing
cue, which clears when the bridge records it; Unmute opens the mic at once the same way; a mute
from `curl -X POST` of a `control` `call.setMuted` command to
`/api/surface/commands` on 7444 flips the page; reload the page and the call ends after the grace or
resumes; a second tab shows "see other tab"; make a remote link (if a bucket is configured).

- [ ] **Step 5: Changeset and commit**

`agentvox: minor`: "The companion page talks to the bridge over one WebSocket. Mute acts on the
microphone at once, in both directions, and never reverts; the button shows a syncing cue until
the bridge has recorded it. A mute set elsewhere (the band) reaches the page through the bridge. A
remote link is shown
only on the page that made it; after a reload the page offers a new one." Commit "Move the
companion page onto the bridge's WebSocket".

### Task 18: Retire the page's event stream and page-only routes

**Files:**

- Delete: `packages/server/src/http/ui-stream.ts`, `packages/server/test/http/ui-stream.test.ts`,
  `SseReader` in `packages/server/test/http/helpers.ts` (if nothing else uses it)
- Modify: `packages/server/src/http/api.ts` (remove `/api/session`, `handleSessionRequest`,
  `CONVERSATION_END_PATH`, `MAILBOX_LINK_PATH` and their routes and `ApiDeps` members that only
  they used), `packages/server/src/server.ts` (no `UiStream`; page presence comes only from the
  socket; `#broadcast` sends surface events), `packages/contracts/src/ui-event.ts` (`UiEvent` loses
  `status` and `heartbeat`; the router's `ui` dep emits `SurfaceEventBody`, and `UiEvent` is
  deleted if nothing else uses it), `packages/contracts/src/status.ts` (`MailboxStatus.pending`
  loses `link`), `packages/server/src/web/transport.ts` (drop the retired path constants and their
  pin test), `AGENTS.md` (`src/http/` row: "the surface WebSocket" instead of "the UI event
  stream"), `packages/server/src/http/router.ts` module comment (the remote link no longer rides
  in `/api/state`)
- Test: `packages/server/test/http/api.test.ts`, `packages/server/test/http/host-guard.test.ts`,
  `packages/server/test/http/origin-guard.test.ts` (its event-stream cases go),
  `packages/server/test/mailbox/mailbox.test.ts`, `packages/server/test/server-log.test.ts` (the
  page event-stream case becomes a socket case asserting `surface.connected` and
  `surface.closed`; `page.stream.*` kinds are removed from the catalogue)

**Interfaces:**

- Kept for the band and start script until step 3: `GET /api/state`, `GET /api/health`,
  `POST /api/voice/mute`, `POST /api/voice/end`, `POST /api/page/focus`, `POST /api/bind`,
  `/api/tools/say`, `/api/requests/*`, `/hooks/*`.

- [ ] **Step 1: Write the failing tests**

In `api.test.ts`: `GET /api/events`, `POST /api/session`, `POST /api/conversation/end` and
`POST /api/mailbox/link` answer `404`. With a minted link pending (fake mailbox store), the
`GET /api/state` body contains no `link` key and no `#m=`.

- [ ] **Step 2: Run to verify they fail**

Run: `pnpm --filter agentvox exec vitest run test/http`
Expected: FAIL (routes still answer; the link is present).

- [ ] **Step 3: Remove them**

- [ ] **Step 4: Verify**

Run: `pnpm build && pnpm check && pnpm test`
Expected: PASS. `rg -n "api/events|EventSource|UiStream" packages agent-plugins` prints nothing
outside changelogs.

- [ ] **Step 5: Changeset and commit**

`agentvox: minor` (breaking for anything calling them): "Removed the page's old routes
`/api/events`, `/api/session`, `/api/conversation/end` and `/api/mailbox/link`; the page uses the
bridge's WebSocket. `/api/state` no longer carries the remote link." Commit "Retire the page's
event stream and one-off routes".

---

## Step 3: the band on the surface contract (polling first, then `vox watch` for the bound session)

Every band polls; only the bound session's band streams (Mike, Q3). Polling is the band's primary
transport in every host and is built first; `vox watch` is a later upgrade used only by the bound
session's band, off the critical path (Mike's answer to Q1; review S3). The step is two pieces.

### 3a: polling, the band in both hosts, and the start script as a launcher

**Scope.** A new polling transport: `GET /api/surface/snapshot?since=<rev>` answers
`{ run, rev, state }` and the caller's pending acks, results excluded for secret-result commands
(which a `stored` transport may not send; Task 9). When `since` is the current `rev` and the run
matches, the answer carries no state, so an idle poll stays small. Acks are kept for a sender
until a poll arrives with `since` at or past the ack's `rev`, so a lost response does not lose a
result. Commands go by `$.http.fetch` to `POST /api/surface/commands`. The band's plugin runs in
every session where the `vox` plugin is enabled, and every band, in the terminal and the desktop
app alike, renders from the polled state: a slow interval when unbound, today's one-second claim
loop when bound. The band is not the mic holder: its mute follows the normal cycle (pending until
acked), and the device holding the mic applies the change from state.

**The band's surface id** is per band instance, not the session id: a random id the band makes
when its hooks module loads, `{ host: "claude-code", role: "control", id: <that id> }`. `/clear`
and resume change the session id under a running band, so a session id would go stale as an
identity; the bridge never needs it as one (the allow list keys on role, and whether this band is
the bound one is a comparison the band makes against `state.session.id`). The session id travels
as data where a command needs it: `session.bind { sessionId }` and the request claim. In 3b the
band passes its id to the `vox watch` child (`vox watch --surface-id <id>`), so the band keeps one
identity, and one set of pending acks, whether it polls or streams. This is the review's
per-connection id, with a band's polling and its stream counted as one connection.

`session.bind` joins the command catalogue and two allow-list rows. `launcher` (the start
script, `{ host: "cli", role: "launcher", id }`) sends it as today's `/api/bind` does. `control`
may send it only as the result of the user's explicit "bind here" action in that band, never
automatically: a band rebinds the bridge only when the user asks it to in that band. The start
script moves from `/api/bind`, `/api/page/focus` and `/api/voice/end` to commands.
`GET /api/surface/snapshot` is also the diagnostic read (`vox doctor`), so `/api/state` retires
here with the other shared routes from "cannot follow" item 4 once nothing calls them; the
`live-bridge.md` rule's `curl` check moves to it. The surface conformance suite runs on polling.

**Exit criteria.** Every band renders only from the latest state and never polls `/api/state`; a
band in an unbound session binds the bridge only through its "bind here" control; the band keeps
its surface id across `/clear`; the band's mute shows pending until acked; the conformance suite
passes on polling; `/api/state`, `/api/voice/*`, `/api/page/focus` and `/api/bind` are gone; the
plugin and `agentvox` both carry `minor` changesets.

**Known risks.**

- **The mod cannot import `@agtvox/contracts` at runtime** unless aipm bundles the hooks module.
  If it cannot, the plugin keeps a mirrored schema that a plugin test pins to the contracts
  package, the way `transport.test.ts` pins route constants today.
- **`session.bind` is the most powerful command, and the bridge cannot see a click.** The
  allow list lets any `control` surface send it, so "only on the user's action" is enforced in the
  band: a plugin test pins that the band sends `session.bind` only from the "bind here" handler,
  and the bridge logs every bind with the surface that asked.
- **Polling from every session** must stay cheap: a small response when nothing changed, and a
  slow interval for unbound bands.

### 3b: `vox watch` for the bound session's band

**Scope.** The bound session's band also runs `vox watch` (in the `cli` entry; Node; found as
`$VOX_BIN`, then `vox` on `PATH`), which opens the surface WebSocket under the band's surface id
and relays every bridge envelope as one JSON line on stdout. The band starts the child when it
sees it is bound and stops it when it is not; it keeps polling wherever `$.process` is not
available (the desktop app) or `vox` is not found, and falls back to polling if the child exits.
`vox watch` is surface infrastructure, so it has no MCP twin (the parity invariant as Task 1
words it). The conformance suite runs on the JSONL relay. 3b is off the critical path: it may land
after step 5.

**Exit criteria.** The bound band streams where `vox` is found and polls otherwise, rendering the
same states either way; an unbound band never spawns the child; the conformance suite passes on
the JSONL relay; `minor` changesets for the plugin and `agentvox` (`vox watch` is new).

**Known risks.**

- **`$.process.spawn` stdin** is undocumented; spike it first, on a scratch session and a bridge on
  another port. If it cannot stream, commands stay on `fetch`, as in 3a.
- **A child per bound session** must die with the band; a leftover `vox watch` holds a socket and a
  stale surface id. The band kills it on unbind and on unload, and the bridge closes sockets whose
  peer stops answering pings.

## Step 4: delivery acknowledgment as a contract, and the request ledger

**Scope.** The agent contract enters `@agtvox/contracts`: the `AgentAdapter` shape from the agent
adapters design (`post`, `interrupt`, `events`, `answerPermission(id, decision)`, `describe`), and
a pure-data `AgentEvent` union that replaces `ClaudeEvent` (which Task 3 kept in `claude/`): the
permission hold is answered through `answerPermission`, never a callback on the event. Delivery
uses Task 3's five `DeliveryState` names. The agent-leg envelopes (delivered, dropped) are defined
in contracts beside the surface envelopes. The claim stays the only hand-out of a spoken request:
`POST /api/requests/claim` is the one place ownership moves, and `RequestHandoff` is unchanged.

**Spoken requests queue** (Mike's answer to Q2; review B2). A second request spoken before the
first is confirmed does not replace it: both are tracked by id, each with its own confirmation
window, and each ends in a terminal state, `answered` or `undelivered`. None is superseded or
forgotten. This is a deliberate behavior change from `main`, whose router keeps one in-flight
request and silently drops the earlier one's confirmation, so the step does not restate the merged
work; it replaces the single slot.

- **The ledger.** `#requests: Map<string, RequestRecord>` holds every request not yet terminal,
  in hand-over order, where `RequestRecord` is `{ id, state: DeliveryState, handedOverAt,
transitions: { state, at }[], window: { cancel(): void } | null, turn: number | null }`. Each
  record has its own idle window (the merged 10 s, renewing while the session is busy, so a
  request queued behind a running turn is not reported lost). `delivered`, `taken-up`, `answered`
  and `undelivered` are matched by request id, never by "the current one". A terminal record
  leaves the map for a ring of the last 50 (the ledger a report reads) and becomes
  `BridgeState.agent.lastEnded`. Every transition emits `request.<state>` with `durMs` since
  hand-over.
- **Hand-over.** Each request is handed over at once, as today; the agent orders them (Claude
  Code's input queue runs them one turn after another), and the bridge does not hold one back.
  When a request is handed over while another is in flight, the voice's note says it is queued
  behind the one still running, which is what the prompt already tells the voice model.
- **Turns.** The router tracks the session's current turn: it opens at UserPromptSubmit and
  closes at Stop. A request joins the turn that takes it up (its UserPromptSubmit carries the
  request id, or the plugin reports it submitted during the turn). Stop marks every request that
  turn took up `answered`. The terminal and failure paths on `main` (post failed, the plugin
  dropped it, the session went away, the bridge was re-bound, the window expired idle) each end
  the one request they name as `undelivered`, and the voice is told aloud for each.
- **`say` attribution.** A `say` belongs to the current turn's most recently taken-up request,
  and the first `say` for a request marks it `answered`. A `say` while no spoken request is in
  the current turn (a typed prompt, or a request still waiting behind a running turn) is
  attributed to none, as `main` already does for a `say` before its request entered. So with A
  running and B queued, A's `say` is attributed to A, not to B; `main` attributes it to B because
  B replaced the active delegation id. Tool progress and permission holds follow the same rule.
- **State.** `requestsInFlight()` (Task 10) and `BridgeState.agent.requests` now list every
  record in the map, so the schema step 2 shipped does not change. The `request.overlapped` event
  (Task 5) goes, since overlapping requests are now the normal case.

Where the bound band streams (3b), the bridge sends it a payload-free surface event,
`{ kind: "request.offered" }`, and the band claims at once instead of waiting for its next
one-second poll; the stream never carries a request (4c in "Dependencies"). The band and the page
show each request's delivery state from `agent.requests` and `agent.lastEnded` (4b for the band).

The agent conformance suite runs on recorded harness fixtures: taken up, never taken up (the idle
case), an interrupt, a permission answered by voice, one answered in the terminal first, an offer
withdrawn before a late claim, and **two requests in flight**: request A handed over, request B
spoken before A is confirmed; A is taken up, says something and ends its turn, then B is taken up
and answers. Both end `answered`, in that order, A's `say` is attributed to A, and nothing ends
without a terminal state. A variant where B is never taken up ends A `answered` and B
`undelivered`, with the voice told about B alone.

**Exit criteria.** "Claude never answered" reads from the event log as `request.handed-over →
request.delivered → no request.taken-up within 10 s → request.undelivered`, and the voice model is
told aloud; two requests spoken back to back both reach a terminal state, each reported on its own;
a `say` during A's turn reaches the voice attributed to A while B waits; the band and the page show
the delivery state; the suite passes for Claude Code; `agentvox` `minor` changeset (a behavior
change, and the project is on 0.x): "A second spoken request now queues behind the first instead
of replacing it; each is confirmed, answered or reported lost on its own."

**Known risks.**

- **The observability design's ledger differs** (see "cannot follow" item 7); the architecture's
  states and the merged 10 s window win, and the observability doc should be marked superseded on
  that point, including its `superseded` state, which the queue removes.
- **Claude Code may run two queued prompts in one turn.** If a prompt queued while a turn runs is
  folded into that turn, B's UserPromptSubmit may not fire. The plugin's claim then marks B taken
  up in the current turn; later `say`s go to B, and Stop answers both. Spike this with a real
  session (a bridge on another port) before writing the attribution tests, and record what
  Claude Code does as a fixture.
- **Replacing `ClaudeEvent` touches the router and its large test file**; the hold's `resolve`
  moves behind the adapter's `answerPermission`, so the router's tests of permission holds move
  with it, unchanged in what they assert. The tests that pin `main`'s single slot (a second
  delegation replacing the first) change on purpose; each changed assertion cites Mike's answer
  to Q2.
- **Recording fixtures needs real Claude Code sessions,** run against a bridge on another port,
  never 7331.
- **"Answered in the terminal first"** needs a signal that the hold was resolved outside the
  bridge; the PermissionRequest hook may not give one. Spike before writing that case.
- **The router still renders the envelope** (from `claude/envelope.ts` after Task 3); moving it
  behind `AgentAdapter.post` changes the router's dependency shape and its 849-line test file.

## Step 5: the phone on the mailbox transport

**Scope.** The mailbox becomes a surface transport with the shared envelopes, as a `stored`
transport (Task 9: no secret-result command over it). The phone's identity is
`{ host: "phone", role: "remote-media", id: <mailbox id> }`. The bridge writes one sealed
`{ run, rev, state, acks }` object, overwritten in place, with `state` stripped of `remoteLink`.
The phone writes one sealed desired-state object `{ seq, muted, call }`, overwritten in place; the
bridge reads it, compares it with the last one it applied, and turns the difference into
`call.setMuted` and `call.hangUp` commands from the phone's identity, so the laptop never reads
instructions from the bucket. The phone's counter is `seq`, not `rev`: it is the phone's own
sequence (as today's `CONTROL_SCHEMA` already names it) and must not be confused with the bridge's
revision. `acks` answer `seq`, and an ack is kept until the phone's object shows a later `seq`.

The offer and answer slots are shaped for a link that its first phone claims (Mike's answer to
Q4); follow-up 5b builds the reconnect on them:

- **Offer**, sealed under the link key (AAD role `offer`, unchanged): `{ attempt, sdp, clientId,
user?, replyKey, claim? }`. `replyKey` is a fresh 32-byte AES key the phone makes for each
  attempt; `claim` is the reconnect credential, absent on a first attempt and unused until 5b.
- **Answer**, sealed under the link key (AAD role `answer`, unchanged): `{ attempt, to,
outcome }`, where `to` is the `clientId` it answers and `outcome` is either `{ accepted }`,
  holding `{ sdp, claim? }` sealed under that offer's `replyKey` (a new AAD role,
  `claimant-answer`, binding the mailbox id and the attempt), or `{ refused: "busy" }`. Any holder
  of the link can open the outer layer and see whether the answer is for it; only the phone that
  sent the offer can read the SDP answer and, from 5b, the claim. Sealing the claim under the link
  key alone would let every holder of the link read it from the answer slot.
- **Attempts.** The bridge answers only an attempt greater than the last it accepted, and the
  page's one-shot guard becomes one offer per attempt. In step 5 a link still accepts one attempt
  and the poll stops after it, so behavior is today's; `LINK_VERSION` becomes 3, since the offer
  and answer layout changed and an old page copy must fail closed.

The SDP exchange in these slots is the mailbox adapter's call set-up, not a command carried over
the stored desired-state transport, so Task 9's rule (no secret-result command on a `stored`
transport) is untouched: the answer's secret parts are sealed to the one phone that asked.

While the phone holds the mic it is authoritative for it, as the laptop page is: a press acts at
once, `muted` in its desired-state object is the background sync, rewritten until an ack shows
the bridge recorded it, and its syncing cue lasts about one poll interval. A mute from the band
reaches the phone in the bridge's state object. The phone's page uses `MuteControl` and the
`BridgeConnection`-shaped follower over the mailbox reader. `MuteSync`, `legacy-status.ts` and
`ServerStatus` are deleted; the phone's `{ seq, muted }` control grows into the desired-state
object. The conformance suite runs on the mailbox transport with the fake store.

**Exit criteria.** The design's "mute, then hang up" between two polls applies both; the phone's
mute button's syncing cue clears from `acks`; no `ServerStatus` remains; the existing AAD roles
are unchanged and `claimant-answer` is the only new one; a phone reading an answer addressed to
another `clientId` shows the link as taken; the link still accepts one attempt; `agentvox` `minor`
changeset.

**Known risks.**

- **`conversation.end` from the phone** cannot be expressed in `{ seq, muted, call }` ("cannot
  follow" item 8); follow-up 5a adds it.
- **The voice model hears an unmute only once it syncs.** The bridge mirrors mute to GPT-Live's
  input; on the phone the sync waits for a poll, so speech in that gap is not heard. Mike decided
  to keep this ("Mute conflicts" in his answers): the mic opens on the device at once, and the
  model follows the bridge's record.
- **How acks batch** into `acks` (each answers a `seq`) must survive a lost write and an
  out-of-order read.
- **Overwrite-in-place on S3** relies on read-after-write consistency for the object, and on the
  existing presigned URL lifetimes covering a whole call.
- **Every holder of the link can write the desired-state object** for the call's life, since the
  page copy carries the control PUT URL and the link key seals it. With `call` added, a leaked link
  could hang up the phone's call, not only mute it, as it can mute it on `main` today. Follow-up 5b
  closes this by sealing the call-time objects under keys derived from the claim; if Mike approves
  5b before step 5 starts, that sealing can move into step 5.

## Follow-up 5a: the phone can end the conversation

**Scope.** Mike, 2026-11-02: required, as a fast follow after step 5. The phone's desired-state
object gains a monotonic counter, `endCount` (how many times the phone has asked to end the
conversation), so it states a fact rather than carrying a command, and the mailbox posture holds.
When the bridge reads an `endCount` higher than the last it applied, it issues `conversation.end`
from the phone surface, once per increase. The phone page gains the "Forget" control the laptop
page has.

**Exit criteria.** From the phone, "Forget" ends the conversation exactly once, even if the object
is read twice or a later write also changes `muted`; an `endCount` that does not rise does
nothing; the mailbox conformance suite has a case for it; `agentvox` `minor` changeset.

**Known risks.**

- **A lost write.** The phone overwrites one object, so a press followed quickly by a mute must
  carry both; the counter makes that safe, since the bridge compares values, not messages.
- **A new link resets the count.** The bridge's "last applied" is per mailbox id, and a fresh
  link starts at 0 on both sides.

## Follow-up 5b: a dropped phone connection can reconnect (the claimed link)

**Status: design awaiting Mike's approval. Nothing below is built until he approves it.**

**Scope.** Mike, 2026-11-02: required, as a fast follow after step 5. The need is "lose a
connection and re-establish it", not "survive a page reload". Mike's answer to Q4 sets the model:
the first phone to use a link claims it and keeps a reconnect credential in its own storage; the
link is then dead to every other holder; the claimant may reconnect, with further attempts, within
the link's lifetime. Step 5's offer and answer layout (`attempt`, `replyKey`, `claim`, the
`claimant-answer` layer) already carries this, so 5b adds no new slot.

**The credential.** A claim is 32 random bytes from the laptop's CSPRNG (the mailbox's `newKey()`),
minted when the bridge accepts a link's first attempt. It is a bearer proof: "I am the phone that
took this call". The bridge keeps only its SHA-256, in memory, on the mailbox record. It is never
written to disk, the bucket in the clear, a URL, the bridge state, an event or a log line (events
carry the mailbox id and the attempt only). It does not rotate: attempt numbers already stop a
replayed offer, and a rotating claim would strand a phone whose answer was lost mid-rotation.

**Minting and delivery.** The claim travels once, in the accepted answer's inner layer `{ sdp,
claim }`, sealed under the `replyKey` from that attempt's offer. A holder of the link can GET the
answer slot and has the link key, but not the `replyKey`, which travels only inside the sealed
offer, and the page copy gives holders the offer's PUT URL, never a GET.

**The link dies to everyone else.** From the claim on, the call-time objects are sealed under keys
derived from the claim (HKDF-SHA-256, one key per role: the bridge's state object and the phone's
desired-state object), so the link key alone opens and forges nothing live. This closes the hole
step 5 names: today any holder of the link can read the status object and write the phone's
controls for as long as the call lasts.

**Storage on the phone.** The page keeps `{ claim, attempt, expiresAt }` in `localStorage` under
`agentvox.claim.<mailbox id>` (Mike's example), so a tab that was killed and reopened from the same
link can reconnect. It does not store the link key: reopening the link brings the key back in its
fragment. The page deletes the entry when it learns the link has ended (the state shows the call
ended for good, or `expiresAt` passes).

**Checking a reconnect.** A reconnect is an offer whose `attempt` is greater than the last one
accepted and which carries a `claim`. The bridge accepts it only while the link lives and only
when the claim's SHA-256 equals the stored hash (a constant-time compare). It then closes any
media session left from an earlier attempt, opens a new GPT-Live session, resumes the
conversation through the router's conversation resume (the voice session is new; the conversation
is the same), and answers. An offer with no claim, or a wrong one, is ignored: it never advances
the attempt counter and is never answered, so nothing a refused holder triggers can overwrite the
claimant's answer.

**Lifetime.** A link has two phases.

- **Unclaimed:** as today, 15 minutes (`MAILBOX_URL_TTL_MS`) to be claimed, or until the laptop
  mints another link.
- **Claimed:** it lives as long as its call, and ends at the first of:
  - a hang-up or `conversation.end` from any surface (including 5a's);
  - the bridge's run ending, since a restart loses the hash and a claim cannot outlive the bridge
    that minted it;
  - the phone's media being gone for `RECONNECT_GRACE_MS` (proposed: 2 minutes) with no accepted
    attempt;
  - the 12-hour ceiling of the presigned URLs (`STATUS_URL_TTL_MS`, capped by the signing
    credential).

For the claimed phase, the offer PUT and answer GET URLs are presigned at mint for the status
URL's lifetime. The 15-minute claim window is then enforced by the bridge, which ignores a first
attempt after it, not by URL expiry. While a claimed phone's media is gone, the bridge keeps the
conversation, its state shows `call: { phase: "connecting", media: "phone" }`, and any surface can
still hang up.

**What a refused holder sees.** A phone that opens the link after the claim cannot open the state
object with the link key, and no answer addresses its `clientId`. The page says "This link is
already in use on another phone. Ask for a new link on the laptop." and stops. If two phones race
the first attempt, the loser reads an answer addressed to another `clientId` and shows the same
message. The bridge emits `mailbox.offer-ignored { reason: "claimed" }` with no claim and no
client secret, and the laptop surfaces show that another phone tried the link, since a leaked
link is a security signal. After the link ends, the bridge stops polling, and a late opener gets
today's timeout message.

**Posture.** The laptop still never takes instructions from the bucket. An offer is a request to
start a call, as today, now gated by the claim, and the desired-state object stays a statement of
facts. The bucket sees only ciphertext. A signed URL leaked without the fragment still lets its
holder write only garbage. The existing AAD roles are unchanged.

**Exit criteria (once approved).**

- A phone whose network drops mid-call reconnects to the same conversation without a new link.
- So does a phone whose tab was killed and reopened from the same link.
- A second phone holding the link sees the "in use" message, and the laptop shows the attempt.
- An offer carrying a claim from before a bridge restart is ignored.
- A test runs a reconnect and asserts that no claim bytes appear in the event log, the human log
  or any plaintext the fake store saw.
- The mailbox conformance suite has a reconnect case and a refused-holder case.
- `agentvox` `minor` changeset.

**Known risks.**

- **Presigned URL lifetime** is capped by the signing credential's remaining life, so a long call
  on short-lived credentials may not be able to presign for the whole claimed phase. The mint then
  logs the shorter lifetime, and the link ends there.
- **The voice session is gone after a drop.** The phone's WebRTC peer is OpenAI, so a reconnect is
  a new GPT-Live session, resumed through the router's conversation resume, not the same media leg.
- **`localStorage` is shared by every page copy from the bucket's origin.** A hostile page swapped
  in by someone who controls the bucket could read stored claims. That is the hostile-page ceiling
  the mailbox design already accepts, and a claim dies with its link. `sessionStorage` would
  narrow it, but would not survive a killed tab, which is half of what a reconnect is for.
- **A holder of the link can keep overwriting the single offer slot,** delaying the claimant's
  reconnect: a denial of service, as a bucket attacker can mount today. The phone rewrites its
  offer until it is answered.
- **Two tabs of the claimant's own phone share the claim.** The later attempt wins and closes the
  earlier tab's media.

## Step 6: split the remaining packages

**Scope.** Along the seams steps 1 to 5 made explicit: `bridge` (state store, dispatcher, router
rules, event log, HTTP server and transports), `voice-gpt-live` (SDP exchange, sideband, prompt,
trigger phrases, turn grouping), `agent-claude-code` (inbox, hooks receiver, session discovery,
interrupt, envelope, delivery ack), `web-media` (WebRTC, audio meter, mute enforcement, reading
GPT-Live's data channel into domain events), `web-surface` (call view, transcript, controls), and
`cli` (`vox` and `vox mcp`, keeping parity for agent capabilities). `agentvox` stays the one
published package and bundles them, which Task 1's esbuild build already allows. Each package
keeps the publish-ready boundary Task 1 set for contracts (one entry point, no deep imports, no
assumption that it ships inside `agentvox`), since publishing the surface-facing ones is expected
once surfaces other than Claude Code mods are in scope. The dependency rule from Task 1 holds:
`bridge` imports only `contracts` and exposes its ports (`Router`, `EventSink`, the state store,
the dispatcher) as types; `voice-gpt-live` and `agent-claude-code` import `contracts` and those
port types only; the published `agentvox` package is the one composition root, the only package
that imports everything, holding `AgentVoxServer`'s wiring and the `vox` and `vox mcp` entry
points (so the design's `cli` package is this root, not a separate package). The hooks receiver
registers its routes on the bridge's `Router` port, wired by the root, so the bridge never imports
an adapter. Each new package gets its row in `scripts/boundary.test.ts`. The voice contract
(`request`, `verdict`, `stopRequested`, `hangUpRequested`, `transcript`, `speaking`, `ended`;
`think`, `speak`, `instruct`, `close`) replaces the router's direct use of GPT-Live types, and
`BridgeState` gains `speaking`.

**Exit criteria.** No package but `voice-gpt-live` imports `openai`; no package but
`agent-claude-code` knows the inbox socket or the envelope; each package's tests run against fakes
of its neighbours, and one integration test per seam runs the real neighbour; no user-visible
change (empty changesets).

**Known risks.**

- **The router consumes GPT-Live types today** (`DelegationCreatedEvent`, transcript deltas) and
  does sentence splitting and trigger detection itself; moving trigger parsing into the engine is
  a behavior-preserving refactor of the most safety-relevant code (consent only from trigger
  phrases). Move its tests with it, unchanged, before changing any code.
- **Dependency cycles** between `bridge` and the adapters if an adapter imports a bridge value
  rather than a port type, or the bridge imports an adapter; the boundary test fails on both.
- **Test relocation** across packages can silently drop tests; compare test counts before and
  after.

## Step 7: Codex

**Scope.** `agent-codex` implements the agent contract over the Codex app-server, per the agent
adapters design and `2026-11-02-codex-app-server-spike.md`, with delivery acknowledged by
`turn/started` for the turn the adapter started. A Herdr panel becomes a surface (`{ host: "herdr", role: "control" }`) over whichever transport
Herdr offers; its role's allow list already covers it, so contracts do not change.

**Exit criteria.** The agent conformance suite from step 4 passes for Codex on recorded fixtures;
the Herdr panel passes the surface conformance suite; setup still lets the user choose MCP or CLI
orchestration.

**Known risks.**

- **Codex has no mods,** so the in-session leg Claude Code has does not exist; delivery and
  interrupt go entirely through the app-server.
- **Herdr's plugin transport** may be poll-only, which step 3's polling transport covers.
- **`say` for Codex**: MCP and the `vox say` CLI must both work from a Codex session (parity), and
  `say` must carry a session identity Codex can supply.
