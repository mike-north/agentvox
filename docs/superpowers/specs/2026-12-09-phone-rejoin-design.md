# Phone rejoin after a drop (issue 293)

Read first:
`docs/superpowers/specs/2026-11-01-mailbox-remote-design.md` (the flow, steps 3 to 6),
`packages/server/src/mailbox/{link,mailbox,call-objects}.ts`, `packages/server/src/web/{mailbox-transport,mailbox-connection,voice-client,main}.ts`,
the call life cycle in `packages/server/src/server.ts` (`voice.ended`, `#publishStatus`, phone commit),
and the repo rules in `AGENTS.md` and `.claude/rules/`.

## Settled product decisions

- The rejoin window defaults to **60 minutes**, user-configurable. Warn only when it is set
  **above 24 hours**, in words like: "If you lose physical possession of your phone for that long,
  whoever holds it may be able to rejoin and talk to your agents."
- While the phone is gone the bridge keeps the call's state (claim, conversation timeline, bound
  session) but **no voice session**: nothing is billed. A fresh voice session opens only when the
  phone rejoins, briefed from the bridge's own retained conversation.
- The person can **revoke** a dropped call's resumability from the laptop at any time (a page
  control and a `vox` command); the phone's claim stops working at once. Agents do not get this
  ability in this change (if they ever do, it needs MCP/CLI parity).
- Only the phone that held the call can rejoin: continuation needs proof only that phone holds.
  A link holder without it cannot continue the call. Agents still cannot mint phone links.
- Passkeys are out of scope (issue 296).

## Design

### Proof of continuity

- When the bridge accepts a phone's offer it mints a 256-bit `claim` and returns it only inside
  the claimant answer (sealed under the reply key), next to the existing call key and routes.
  This closes #240.
- The claim rotates on every successful rejoin (the new one rides in the rejoin answer), so a
  stale copy cannot replay. Comparison is constant-time. Revoke and window expiry discard it.
- The phone keeps the claim, call key and routes as described in "Rejoin after a page reload" below.

### New call-time objects (own concern, not reusing `offer` or `control`)

The link's `offer`/`answer` URLs die after 15 minutes, so rejoin needs its own routes, presigned
with the call-time objects and returned in the claimant answer:

- `calls/<id>/rejoin`: phone PUTs `{ attempt, sdp, claim, replyKey }` sealed under the call key,
  AAD `"<id>/rejoin"`. `attempt` rises per rejoin try.
- `calls/<id>/rejoin-answer`: bridge PUTs, phone GETs. Outer seal under the call key (AAD
  `"<id>/rejoin-answer"`) naming `{ attempt, outcome }`; an accepted outcome's secret part
  `{ sdp, claim }` is sealed again under the attempt's reply key (AAD
  `"<id>/rejoin-answer/<attempt>"`). Refusals: `expired`, `revoked`, `bad-claim`, `busy`,
  `failed-start` (each with phone wording).
- The bridge erases a consumed `rejoin` object at once (it carries the reply key), as it does the
  offer.
- Call-time URL lifetime becomes `max(STATUS_URL_TTL_MS, window + margin)`, capped at the SigV4
  maximum (7 days) and the signing credential's life. If the credential's life cuts the window
  short, log a warning saying the effective window, and show the effective window in `doctor`.
  Cover both S3 and R2 stores.

### Bridge: the dropped phase

- When a phone-owned call's voice session ends by `connection_lost` / `disconnected` (not by
  the phone's stated hang-up, the laptop, a spoken hang-up, or `expired`), the call does not
  end. It enters a new **awaiting-rejoin** phase in the shared surface state, with `rejoinUntil`
  (epoch ms). The bridge makes sure the provider session is closed (sideband closed, no billing).
- While awaiting rejoin: keep the status heartbeat going (state shows the phase and deadline);
  poll `rejoin` every 1 s; keep the conversation timeline, bound session and held replies.
- A valid rejoin (opens under the call key, claim matches, window open): open a fresh voice
  session with the new SDP through the normal phone setup path (same 30 s budget, media
  acknowledgement and commit), briefed from the retained conversation plus a short note that the
  call dropped and the user is back, so the voice model says it reconnected. Answer with the new
  SDP and a rotated claim. The call keeps its identity for summaries and the event log
  (`call.phone-dropped`, `call.phone-rejoined`, `call.rejoin-expired`, `call.rejoin-revoked`,
  `call.rejoin-refused` with reason; never log the claim, keys or URLs).
- A valid rejoin that arrives while the bridge still thinks the old session is live (phone saw
  its peer fail before the provider did) replaces the old session: close it, then proceed.
- Window passes: end the call with a distinct reason (`phone-rejoin-expired`), write the ended
  status (kept `ENDED_STATUS_KEPT_MS`, then erased), discard the claim.
- Revoke: end the call with reason `ended-from-laptop`, same ending path. Triggered by:
  - laptop page: while awaiting rejoin the page shows "Phone disconnected, can rejoin until
    <local time>" and an **End call** button that sends `call.hangUp` (check the allow-list
    lets the laptop page hang up a phone-owned call in this phase);
  - `vox hang-up` (new, a terminal command for people like `vox link`: refuses the agent-tool
    environment the way `vox link` does; ends the current call whether live or awaiting rejoin;
    talks only to the private socket). It is surface infrastructure, not an agent capability, so
    no MCP twin; document it as such in AGENTS.md's parity list.
- Laptop presses Call, or someone mints a new phone link, during the window: that ends
  rejoinability (revokes the claim) and proceeds as today; the conversation carries over through
  the normal briefing. The phone, on its next status read or rejoin, says the call continued
  elsewhere.
- Agent `say` while awaiting rejoin: no voice session is up, so follow the existing
  "held for the next call" path (the reply is kept for the rejoined session) if one exists;
  otherwise return the existing no-live-call result. Don't invent a new delivery path.
- The band / status line shows "phone reconnecting".
- Bridge stop (`vox stop`) while awaiting rejoin: treat as a call that is up (refuse without
  `--hang-up`), since a person may be about to rejoin.

### Phone page

- On peer `failed` (and on `disconnected` lasting more than ~5 s), on a status showing
  awaiting-rejoin, or on `online` after `offline`: show **Reconnecting…** (not the ended
  screen), keep the microphone stream (avoid a new permission prompt; send no audio), and try
  to rejoin: new RTCPeerConnection, new offer, new reply key, PUT `rejoin`, poll
  `rejoin-answer`. Retry with backoff (1, 2, 4, 8, 15 s, then every 15 s) until `rejoinUntil`
  or a terminal refusal.
- Keep a visible **End call** button during reconnecting. On any terminal ending the page stops
  retrying, releases capture and states `call: "ended"` on a best-effort basis.
- Window passed or revoked: the ended screen says why ("The call ended: you were disconnected
  for longer than <window>." / "The call was ended from the laptop.").
- Status staleness (`STATUS_STALE_MS`) while reconnecting must not end the page; it means the
  network is still down.

### Configuration

- `VOX_PHONE_REJOIN_MINUTES` (env or `~/.agentvox/.env`, same resolution as other settings):
  default 60, `0` turns rejoin off (a drop ends the call as today), maximum 10078 (seven days
  minus the two-minute margin for setup and ending delivery). Invalid values: refuse at
  start-up with a clear message, like other settings. Above 1440: start-up warning with the
  wording above, also in `vox doctor`. Document in README and the mailbox design doc.

### Docs and release

- Update the mailbox design doc (steps 3 to 6, a new "Rejoin" step) and README's phone section.
- `minor` changeset for `agentvox` (project stays on 0.x).
- PR body follows `.github/pull_request_template.md`, including "User-facing ramifications and
  trade-offs" (cost: S3 polling for up to the window, ~3.6k GETs/hour; risk: the claim is a
  credential for the window; the rejoin secret persists in the tab's session storage for the window).

### Tests (per `.claude/rules/testing.md`)

- Unit: claim mint/compare/rotate; the dropped phase state machine with fake timers (drop,
  rejoin, expiry, revoke, rejoin-while-live, wrong claim, link holder with the link key only,
  replayed old claim, `0` disables).
- Integration through real routes: hang-up of an awaiting-rejoin call from the laptop surface.
- Mailbox store fake: full drop then rejoin round trip; erasure of the consumed rejoin object;
  URL TTL vs window vs credential life.
- UAT `test/cli/vox.test.ts`: `vox hang-up` output, exit codes, agent-environment refusal.
- Page: structural test for the reconnecting state markup if the page gains markup.
- Tier A `pnpm e2e:call`: add a `phone-rejoin` scenario next to `phone-link` (LocalStack only)
  if feasible, for verification on a Mac with LocalStack.

## Findings from phone drops (Dec 9 event logs)

Five phone calls in a week, none ended by a bridge restart. Three ended with OpenAI's
`connection_lost` (the phone's WebRTC to OpenAI went away: network change, screen lock or
backgrounding; the bridge cannot tell which, because phone peer state never reaches it). One ended
with the bridge's sideband closing 1006 while the phone was probably still connected. One ended
with a `close_requested` from the phone 3 minutes after the call-time URLs had expired.

The bridge signs with short-lived AWS credentials (SSO, 5 to 15 minutes left), and the call-time
URLs are cut to the credential's life, so every phone call loses its channel to the bridge 5 to 15
minutes in. Therefore this change also:

1. **Refreshes the phone's routes during the call.** Before the call-time URLs (status, control,
   media, rejoin, rejoin-answer, page) have less time left than the configured window plus the
   setup and delivery margin, or when the signing credential has been refreshed, the bridge
   presigns a fresh set and publishes it in the sealed
   status (field `routes`, sealed under the call key as the rest of the status) with their
   `expiresAt`. The phone switches to the newest routes it has read. A phone that reads its status
   regularly therefore never loses its channel, whatever the credential's life.
2. **States the effective window.** During a drop the phone cannot read new routes, so a rejoin
   works only until its last routes expire. The effective `rejoinUntil` is the earlier of the
   configured window and two minutes before the phone's last confirmed routes expire, leaving
   room for setup and delivery of the ending. The bridge publishes that cutoff,
   and the laptop page, the band and `vox doctor` say when the window is cut short by the signing
   credential, with the fix (long-lived credentials such as an IAM user key or Cloudflare R2).
3. **Treats a lost sideband as a drop too.** A sideband close (1006 or any abnormal close) of a
   phone-owned call enters awaiting-rejoin like `connection_lost`. The phone, reading the
   awaiting-rejoin status while its own peer still looks fine, closes that peer and rejoins.
   A provider close the phone did not request can arrive before that status. The phone uses
   its continuity channel to check the bridge's disposition in either case.
4. **Makes drops diagnosable.** The rejoin offer carries `reason` (`peer-failed`,
   `peer-disconnected`, `offline`, `hidden`, `status-awaiting-rejoin`, `reload`) and the last few
   phone peer/ICE/visibility transitions with phone-relative times (no content), logged by the
   bridge as `call.phone-dropped` detail when the rejoin lands.

## Rejoin after a page reload (decided)

iOS Safari often discards background tabs. Build the rejoin state (link id, call key, routes,
claim, `rejoinUntil`) in one small page module, `web/rejoin-store.ts`, that keeps it in memory
and mirrors it to `sessionStorage` (tab-scoped) under a key named by the mailbox id. It is
cleared on a terminal ending and ignored once past `rejoinUntil`. Busy and failed-start
refusals leave the proof available for the next attempt. On load
with no `#m` fragment but a stored, unexpired entry, the page goes straight to reconnecting.
A reload re-requests the page's address, and the link's page URL is presigned for only 15
minutes, so the claimant answer also carries a `page` GET URL for the page copy presigned with
the call-time lifetime; once joined, the page `history.replaceState`s to it (no fragment), so a
reload within the window loads. The tab-scoped mirror is enabled and remains behind one
constant so deployments can remove it cleanly if the policy changes.
Call this out in the PR's ramifications section.
