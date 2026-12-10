# Remote pages through an S3 mailbox

Replaces the hosted relay (`packages/relay`, `voice-claude --relay`) with a design that has no
server-side code of ours anywhere on the public internet.

Explicit cancellation of an unconsumed link follows
[Cancelling an open phone link](2026-11-08-phone-link-cancellation-design.md). It supersedes the
original pending-link behavior here: a control band targets the public mailbox ID, retires local
acceptance before storage work, and publishes a strict sealed `{ "cancelled": true }` terminal
answer in the existing answer slot. Phone answer polls bypass caches and recognize this mailbox-wide
outcome before recipient/attempt selection. No IAM action or agent capability is added. A failed
notice write leaves the link retired and fails the command honestly; it does not schedule retries.

An accepted offer reserves the bound session as a starting call before call-channel presigning
or any other storage preparation yields. The bridge's shared Call/bind guard sees that reservation,
including when an earlier session lookup finishes after acceptance. Another session must use the
ordinary named busy/refusal flow rather than silently moving the accepted phone. Another phone receives the existing busy refusal
while the first accepted offer is preparing or opening its voice session. Preparation does
not open a voice session or hand over a laptop call until signing succeeds. Failure, hang-up,
shutdown or expiry releases the reservation and makes late preparation results ineligible to start
a call. Once voice setup succeeds, reservation release is a no-op: the live call's normal lifecycle
and answer-upload ownership checks decide whether that call ends. An agreed Call replacement also
cancels a phone offer accepted while its session lookup is pending, because hang-up cancels all
starting setups. That phone receives the existing bounded no-answer failure if its channel had not
yet been prepared; its delayed storage result cannot start the cancelled call.
Cancelling an unconsumed link still follows the cancellation contract above; cancellation
after consumption cannot end the accepted call. Voice setups retain their request order.

## Intent

A phone (or any second device) should be able to join a voice call to the laptop's Claude Code
session by opening one disposable link. Nothing on the internet may ever originate a message to
the laptop's agent. The only standing trust is in OpenAI (which already carries the audio and the
sideband) and in a storage bucket that holds ciphertext.

The relay was rejected because a long-running process that fans requests out to every connected
laptop is a single box whose compromise reaches hundreds of agents. Tailscale was rejected because
it is not available in every environment and still exposes an unencrypted channel into the agent.

GPT-Live has no browser-usable ephemeral token: `POST /v1/live/sessions` must be made with the
project API key, so the laptop must perform the SDP exchange. That exchange is one offer blob up
and one answer blob down, once per call. Everything after it is browser ⇄ OpenAI over WebRTC and
laptop ⇄ OpenAI over the sideband. The mailbox exists only to carry those two blobs.

## Goals

- A phone joins a call by opening a link; no account, no app, no typed code.
- The link is minted on the laptop: nobody without the laptop's AWS credential can produce a
  link the laptop will answer. (The phone cannot verify this itself; the property is that links
  cannot be forged, not that the phone can prove provenance.)
- Point-to-point encryption: the bucket, AWS, and anyone holding a signed URL see only ciphertext.
- The laptop acts on exactly one kind of inbound object: an encrypted SDP offer. It never reads
  instructions from the mailbox.
- Disposable: every object a call touches lives under one random prefix and is deleted by a
  lifecycle rule; every signed URL expires in minutes.
- The local page keeps working unchanged.

## Non-goals (this cut)

- Pairing devices with a long-lived keypair (QR code, named device cluster). The mailbox is the
  substrate for that; it is a later step.
- Showing the laptop-side state on the phone. In mailbox mode the page keeps the voice panel
  (start, mute, hang up), the transcript and the log, driven by the WebRTC data channel only; it
  hides the session, Claude, permission and hooks chips, the whiteboard, the duplicate-tab panel
  and the remote-link panel, and opens no event stream and fetches no `/api/state`. A pending
  permission still reaches the user because the bridge tells the voice model about it and the
  model says so aloud; the laptop's terminal bar remains the place to watch Claude.
- Multiple simultaneous remote pages for one call.
- Any non-AWS object store. The code uses S3's presigned PUT/GET; S3-compatible stores that
  support SigV4 presigning will likely work but are not tested.

## Anti-goals

- Any component that holds the OpenAI key other than the laptop.
- Any public (unsigned) read or write path on the bucket. Block Public Access stays on.
- Any path by which the laptop acts on mailbox content other than the one offer.
- A link that works for more than one call.

## Threat model, briefly

- **Bucket compromised** (AWS credential leaked, or AWS itself): the attacker can withhold or
  delete blobs (denial of service), and can replace the page object with a hostile page for
  future calls. They cannot read audio (never stored), cannot read the offer or answer (encrypted
  under a key only in the link fragment), and cannot make the laptop do anything but attempt one
  Live session whose offer they cannot forge without the key. The hostile-page risk is the same
  ceiling as any static host; it is bounded by the page being uploaded fresh per call by the
  laptop, so a swap must race the call start.
- **Link leaked**: whoever opens it first takes the call (the laptop answers one offer per
  mailbox); the laptop's bar shows that a remote page joined, and Disconnect ends it. Sharing the
  link is the user's choice.
- **Signed URL leaked without the fragment**: the attacker can PUT a garbage offer (the laptop
  fails to decrypt and ignores it) or read ciphertext. Fragments never leave the browser.
- **Replay** of a PUT within its lifetime: the laptop ignores any offer after it has answered.

## The flow

Actors: laptop bridge (`voice-claude`, holds the OpenAI key and an AWS credential), the phone's
browser, S3, OpenAI.

1. **Mint.** The local page (or the terminal bar) asks the bridge for a remote link. The bridge:
   - picks a random mailbox id (128 bits, base64url);
   - generates a 256-bit AES-GCM key;
   - signs five URLs, each valid for `MAILBOX_URL_TTL_MS` (15 minutes): GET `index.html`,
     PUT `offer`, GET `offer`, PUT `answer`, GET `answer` (the laptop keeps GET offer and
     PUT answer; the phone gets the other three). When the resolved AWS credential carries an
     expiry earlier than that, the TTL is shortened to it and a warning is logged, since a
     presigned URL dies with the credential that signed it. No credential at all fails the mint
     with a clear error. The call-time URLs are not signed at mint: they belong to the phone
     whose offer is accepted, and are signed when the bridge answers it (step 4);
   - seals the phone's set-up URLs, JSON `{ "offer": <PUT url>, "answer": <GET url> }` (both
     required, nothing else allowed),
     under the key with AAD `"<id>/routes"`, and uploads the self-contained companion page to
     `calls/<id>/index.html` (`Content-Type: text/html`) with the sealed routes in a
     `<meta name="voice-mailbox-routes">` tag. Each mint uploads its own page copy, so the
     routes can live there instead of in the link. When the minting page names its user
     (`?user=<name>`, sent as `{ user }` in the mint request), the copy also carries JSON
     `{ "user": <name> }` sealed with AAD `"<id>/caller"` in a `<meta name="voice-mailbox-caller">`
     tag, so the phone's call addresses the same person;
   - builds the link: the signed GET of `index.html` with a fragment
     `#m=4.<id>.<base64url 32-byte key>` (version 4 since the call-time routes and the call key travel only in the claimant answer; a page copy of another version fails closed). Keeping the URLs out of the fragment shrinks the link
     from about 1,800 to about 500 characters, so its QR code can be scanned off a screen;
   - starts polling GET `offer` once a second until the link expires;
   - returns the link to the caller, which shows it (text + copy button on the local page, a
     line in the log, the terminal bar's relay slot). There is at most one pending mailbox: a
     new mint cancels the previous poll and link. Minting during a laptop call is allowed: opening
     the link moves that call to the phone (step 4). Minting while a phone holds the call is
     refused (409), since the bridge carries one call at a time.
2. **Open.** The phone opens the link. The HTML is a single object with scripts and styles
   inlined; the browser never sends the fragment to S3. The page reads `#m`, clears the fragment
   from the address bar (`history.replaceState`) and keeps the values in memory only. It opens
   the sealed routes from its `<meta>` tag with the key; routes that do not open under this
   mailbox's key fail the attempt ("This link could not be read").
3. **Offer.** The page captures the microphone, builds the WebRTC offer, makes a fresh 32-byte
   AES `replyKey` for this attempt, encrypts `{ attempt, sdp, clientId, user?, replyKey, rejoin? }`
   under the key with AAD `"<id>/offer"` (`attempt` counts the page's tries at this link from 1;
   `user` is the sealed caller's name, omitted when the copy has none or it does not open.
   `rejoin: true` advertises continuation support), and PUTs the
   ciphertext to the offer URL with `Content-Type: application/octet-stream`. A link accepts one
   attempt, and the page sends one offer per attempt.
4. **Answer.** The laptop's poll sees the object, decrypts, calls OpenAI as it does for a local
   page (`createVoiceSession({ sdpOffer, clientId, userName })` with the owner recorded as the mailbox rather than an
   event-stream client), signs the call-time URLs, GET `status`, PUT `control` and PUT `media`, for
   `STATUS_URL_TTL_MS` (12 hours, cut to the credential's life like the others, since the phone
   uses them for the whole call), mints a fresh 256-bit call key, seals
   `{ sdp, call: { key: <call key>, status: <GET url>, control: <PUT url>, media: <PUT url> } }` under the offer's
   `replyKey` with AAD `"<id>/claimant-answer/<attempt>"`, wraps it as `{ attempt, to: <clientId>, outcome: { accepted:
<base64url> } }` sealed under the link key with AAD `"<id>/answer"`, PUTs that to the answer URL,
   and stops polling. For a phone that advertised rejoin, the claimant answer also includes
   its claim, the configured window and the signed route set described in step 7.
   It overwrites the offer with an empty object as soon as it has read it:
   the offer opens under the link key and carries the reply key, so, left in the bucket, it would
   give anyone who holds the link and can read the bucket the call's channel. Any further offer
   object is ignored. Every holder of the link can open the
   outer layer and see which phone and attempt it answers; only the phone that sent the offer can
   read the SDP and the call's channel. The link is therefore a credential for joining only: once
   a phone has joined, no other holder of the link has a URL to the call-time objects or a key that
   opens or forges them. If a laptop page holds a call when the offer arrives, the bridge opens
   the phone's GPT-Live session first. Once the phone sideband connects, the bridge publishes the
   sealed SDP while the laptop still owns the call. The phone acknowledges its media by PUTting
   `{ mediaReady: true }`, sealed under the call key with AAD `"<id>/media"`, to
   `calls/<id>/media`, once it has applied the SDP, connected its peer, opened its data channel,
   heard the provider's start and received a remote audio track. That object is separate from the
   desired state, so a hang-up the phone states is never overwritten by a late acknowledgement.
   The bridge looks for it every `MEDIA_POLL_MS` (250 ms), reading the desired state after it on
   each look; a desired `call: "ended"` always wins and refuses the phone, leaving the laptop's
   call up. Otherwise the bridge commits the call to the phone: it writes the phone's first
   `status` at once and starts closing the laptop session. The phone keeps its microphone silent
   from the moment its media is up until it can open a `status`, polling for one every 250 ms.
   At the commit the bridge also mutes the laptop's voice model before closing it. Each spoken
   request therefore reaches the agent once: until the commit only the laptop's voice model hears
   the user, and from it only the phone's. What the laptop's model hands off while it closes was
   heard before the commit and is still routed; the phone's requests are held until the phone
   owns the call, then delivered. Between the laptop's mute and the phone reading the committed
   status (one status write plus at most one 250 ms poll) neither voice model hears the user; a
   failed committed write is retried every 250 ms until the phone owns the call, whose own
   publications then keep trying. Once its acknowledgement lands the phone waits
   `PHONE_COMMIT_WAIT_MS` (the bridge's whole 30 s setup budget, which began before the
   acknowledgement could land, plus 10 s to deliver the committed status) instead of its own start
   deadline: the bridge decides, committing or closing the phone's session by its setup deadline.
   The phone gives up only on a bridge that is gone, or one whose status writes keep failing for
   at least 10 s past the commit. Its acknowledgement is never final on the phone's side: a send
   that fails or loses its response may still have landed, so it is sent again with each status
   poll rather than ending the attempt, and each send or read is abandoned after 5 s so one
   stalled request cannot use up the wait. The user is not heard on the phone for that short gap, typically under a
   second. If the phone still holds its sideband when the close finishes,
   the bridge gives it call ownership and the outgoing laptop tab leaves “Call moved to your phone”
   visible. Both sessions can be billed during the 30-second setup budget and up to 15 seconds of
   local waiting for close. Billing can continue if the provider does not receive a close. Both
   devices can briefly have media connected. Conversation the
   phone's voice model produces before it owns the call is held and delivered in order once it
   does; delegations are never dropped, transcript fragments past 1,024 are, and any drop is
   logged. The phone's session is briefed with the
   retained conversation like any new session. A failed write, failed SDP application or expired
   setup before commit preserves the laptop call. A phone drop during the final laptop close can
   end both calls, and the laptop sees an ordinary ending. Spoken hang-up cancels existing phone
   reservations and refuses new ones during playout. The laptop's Hang up button stops local
   capture immediately and asks the bridge to cancel setup before ending the call. The accepted
   offer has one 30-second budget for preparation, queueing, voice creation, sideband readiness,
   answer delivery and phone media acknowledgement, including for a call started from idle.
   The budget stops at commit. A phone that can still read a failed-start refusal
   sees an explanation and asks for a fresh link. If another
   phone holds the call, the laptop answers with `outcome: { refused: "busy" }` and the phone
   says another phone has this call. A phone that
   reads an answer addressed to another `clientId` knows another holder of the link took it, and
   says "This link is already in use on another phone. Ask for a new link on the laptop." Moving a call back from the phone to the laptop is not supported yet.
5. **Connect.** The page polls GET `answer` once a second (for up to 60 seconds), decrypts,
   applies the answer, and the call proceeds exactly as a local call: audio over WebRTC, captions
   over the data channel, mute and hang-up over the data channel (`session.input_audio.mute`,
   `session.close`). The laptop attaches the sideband by session id as today.
   Failure wording on the phone: a 403 on the PUT means the link has expired ("this link has
   expired; ask the laptop for a fresh one"); no answer within 60 seconds means the laptop is not
   polling (restarted, asleep, or past the TTL) and the page says so and stops.
   **The call-time objects.** While the phone holds the call the mailbox is its surface
   transport, a `stored` one, carrying the shared state and answers through two objects
   overwritten in place, both sealed under the call key from the claimant answer, never the link
   key (the one-time `media` acknowledgement, above, is a third, erased once the bridge stops waiting
   for it; one still in flight then can land after the erasure, and opens only under that call's
   key). No command is ever read from the bucket.
   - The bridge rewrites `calls/<id>/status` with `{ run, rev, state, acks }` sealed under AAD
     `"<id>/status"` whenever its state changes and at least every `STATUS_HEARTBEAT_MS`
     (5 seconds), and once more after the call ends. `state` is the shared bridge state as the
     `remote-media` role may see it (no `remoteLink`). Each seal draws a fresh nonce, so even a
     heartbeat changes the bytes. The phone polls it every 3 seconds and follows it as the laptop
     page follows its socket: the first state, then a newer `rev`; a new `run` means the bridge
     restarted. It judges freshness by the object changing on its own clock, so the two clocks
     need not agree: no object yet reads as connecting, and no change for 15 seconds reads as the
     bridge lost. A reconnecting phone keeps waiting through stale status until its rejoin
     deadline. Freshly signed routes are carried in the status as described in step 7.
   - The phone PUTs its desired state `{ seq, muted, call, microphoneLost }` sealed under AAD `"<id>/control"` to
     `calls/<id>/control`, rewritten whole with a rising `seq` on every change. It is a statement
     of facts (its mic's mute, `call: "ended"` once its user hung up, and `microphoneLost` while
     its microphone is gone), never a command. The bridge reads it every `CONTROL_POLL_MS`
     (2 seconds); for a newer `seq` it compares it with the last object it applied and dispatches
     the difference, `call.setMuted`, then `call.reportMicrophone`, then `call.hangUp`, as the phone's own surface `{ host: "phone", role: "remote-media", id:
<mailbox id> }`, so a mute and a hang-up written between two polls are both applied. A
     command the bridge rejects stays unapplied, so stating it again retries it. An object that
     does not open under the call key as a desired state (one sealed under the link key, or a
     command envelope) is ignored and logged once, by why it failed, never by its contents. A
     replayed object of the phone's own, with a `seq` at or below the last applied, does nothing.
   - `acks` answers the newest applied object: `{ seq, rev, outcomes }`, where the state at `rev`
     reflects everything the phone stated up to `seq`, and `outcomes` holds by command name the
     shared ack or rejection of each command it gave rise to (none when it changed nothing). The
     phone settles each command it stated from the first ack covering its `seq`.

   **Mute.** The page holding the microphone is where mute happens: audio never leaves a muted
   page. The phone, like the laptop page, acts on a press at once and syncs it in the background
   until an ack shows the bridge recorded it; its syncing cue lasts about one poll. A mute set
   elsewhere (the terminal's band) reaches the phone in the bridge's state.

6. **End.** The call ends when the phone states `call: "ended"` (its End call button, which also
   sends `session.close` while media is live), on an explicit hang-up from the laptop, or when
   the rejoin window expires. A drop ends the call immediately when rejoin is disabled. The
   bridge captures the ended call's state at once, before anything can rebind it, and only that
   snapshot is ever published to this phone afterwards. A call that ends while its first
   committed status is still uploading waits for that upload at most
   `COMMITTED_STATUS_PUT_DEADLINE_MS` (5 seconds, each attempt's own deadline), then publishes
   the snapshot; meanwhile it holds no invitation, so the bridge may be rebound. The
   bridge writes the status once more with the ended call, keeps it for `ENDED_STATUS_KEPT_MS`
   (20 seconds, enough for the phone's 15-second bounded read of how its call ended plus one
   poll), then overwrites it with an empty object, so the call's last state (session label,
   directory and id) does not stay readable through its URL for the hours that URL lives. On a
   versioned bucket an overwrite only adds a version: the earlier ones stay readable with
   `s3:GetObjectVersion` until the lifecycle rule's `NoncurrentVersionExpiration` removes them,
   about a day. The same holds for the consumed offer. The bridge's signing identity has
   version-read access on page objects only, so a phone can load its pinned page version; it
   cannot read historical offers or status under the documented policy. A bridge that stops
   overwrites it at once and waits up to `STOP_ERASE_WAIT_MS` (2 seconds) for that, and for an
   offer erasure still in flight, to land before its `close()` resolves; a bridge that crashes
   leaves the last status, sealed under the call key, to the lifecycle rule. A failed erasure is
   logged as `mailbox.erase-failed` with its slot. The other mailbox objects expire by lifecycle
   rule (one day) and are not touched again.

7. **Rejoin.** A continuation-capable phone receives a random 256-bit claim inside the reply-key
   layer of the claimant answer. It also receives signed routes for status GET, control PUT,
   media PUT, rejoin PUT, rejoin-answer GET, and the pinned page GET. The invitation remains
   single-use. The signed set lasts for the larger of 12 hours and the configured window plus
   two minutes, bounded by the signing credential and the seven-day SigV4 limit on S3 and R2.

   The status carries fresh routes and their expiry when a signing credential refreshes or the
   previous routes approach the time needed for a full drop window plus the setup and delivery
   margin. The phone switches when it reads them, including on a heartbeat
   with the same state revision, and acknowledges delivery in desired state through
   `routesRevision`. Its signed page address is updated without a navigation or invitation fragment.

   After a connection drop or a lost sideband, the bridge closes the old media and keeps the same
   call, binding and conversation in `awaiting-rejoin` with an effective `rejoinUntil`. The
   deadline is the earlier of the configured window and two minutes before the phone's last
   confirmed routes expire. If the phone requests replacement media before the bridge detects a drop, the bridge
   closes the old session before opening another one.

   A reconnecting phone puts `{ attempt, sdp, claim, replyKey, reason?, transitions? }` to
   `calls/<id>/rejoin`, sealed under the call key with AAD `"<id>/rejoin"`. The bridge polls
   every second and erases a consumed offer. It returns `{ attempt, outcome }` in
   `calls/<id>/rejoin-answer` under the call key with AAD `"<id>/rejoin-answer"`. For an acceptance,
   the fresh SDP and rotated claim are sealed under that attempt's reply key with AAD
   `"<id>/rejoin-answer/<attempt>"`. The claim rotates at media commit. The `media` acknowledgement
   names this attempt, and the phone keeps its microphone silent until status confirms that exact
   commit. A busy bridge or failed media start ends that attempt and the phone tries again with
   backoff. Invalid proof can stop retries on that phone without ending the retained call.
   Every ending writes a disposition at attempt zero before status erasure, so a reloaded page
   can learn whether the call ended, expired, was revoked, or continued elsewhere.

   The phone tab mirrors its call key, proof, routes, and deadline in session storage scoped by
   mailbox id. A reload of the signed page can resume from that entry while it is valid.
   The laptop can end a dropped call or replace it by starting a call or minting a new link.
   Endings clear the phone's entry as soon as the phone learns of them. Polling rejoin adds
   up to about 3,600 GET requests per hour while the bridge watches for the phone.

Mailbox mode is selected by a valid `#m` fragment or by a remote page with an unexpired
tab entry for its mailbox id.

## Ciphertext format

AES-256-GCM via WebCrypto (available in both the browser and Node 24, so one module serves both).
Object body = 12-byte random nonce ‖ ciphertext ‖ 16-byte tag. AAD is the UTF-8 string
`"<mailbox id>/<role>"` with role `routes`, `caller`, `offer`, `answer`, `status`, `control` or
`media`, plus the continuation roles `rejoin` and `rejoin-answer`. An offer cannot be replayed
as an answer or across mailboxes. `routes`, `caller`, `offer` and `answer` are sealed under the
link key. `status`, `control`, `media` and the outer continuation slots use the call key.
The answer slot may instead
contain the strict mailbox-wide cancellation variant `{ "cancelled": true }`, sealed with the same
link key and answer AAD. This variant carries no SDP or claimant fields. The inner layer of an accepted
answer is sealed under the offer's reply key with AAD `"<mailbox id>/claimant-answer/<attempt>"`,
and carries the call key and the call-time URLs, so it cannot be moved to another mailbox or replayed as another attempt's. Plaintext is UTF-8 JSON;
a sealed layer inside another is carried as base64url text.

## Bridge configuration

- `VOX_PHONE_REJOIN_MINUTES` accepts a non-negative whole number of minutes (default 60,
  0 disables rejoin, maximum 10078). The maximum leaves a two-minute margin within the
  seven-day signing limit. Values above 1440 warn that whoever holds the phone may rejoin the
  call. A storage lifecycle that expires page objects early limits reload even when the signature
  is still valid.

- `VOICE_CLAUDE_MAILBOX_BUCKET` (bucket name) and `AWS_REGION` enable mailbox mode. Absent, the
  bridge is local-only and the "remote link" affordances are hidden.
- AWS credentials come from the SDK's default chain (environment, shared config/profile, SSO).
  The bridge never prints or logs them.
- Object access is `s3:PutObject` and `s3:GetObject` on `arn:aws:s3:::<bucket>/calls/*`, with
  `s3:GetObjectVersion` limited to `arn:aws:s3:::<bucket>/calls/*/index.html` for pinned page reads.
  Bucket inspection and missing-object handling use the additional permissions in the
  [setup policy](../../phone-link.md#bucket-setup); no delete permission is granted.
- Bucket setup (documented in the README, done once by the user): Block Public Access on; a CORS
  rule allowing `GET`, `PUT`, `HEAD` with `*` origins (the page's origin is the bucket's own
  presigned URL host, and the fetches carry no credentials); lifecycle rules expiring `calls/`
  after one day, including noncurrent versions (`NoncurrentVersionExpiration`) and the expired
  delete markers a versioned bucket keeps (`ExpiredObjectDeleteMarker`).
- New constants in `packages/server/src/mailbox/`: `MAILBOX_URL_TTL_MS = 15 * 60_000`,
  `OFFER_POLL_MS = 1000`, `ANSWER_POLL_MS = 1000`, `ANSWER_WAIT_MS = 60_000`.

## Code shape

- `packages/server/src/mailbox/crypto.ts`: isomorphic AES-GCM seal/open, key generation,
  base64url helpers, fragment encode/decode. Pure; unit-tested both ways.
- `packages/server/src/mailbox/mailbox.ts`: laptop side. `MailboxService` with an injected
  `S3Signer` interface (`putObject`, `getObject` returning null on 404, `presign`) so tests use a
  fake; the real implementation wraps `@aws-sdk/client-s3` and
  `@aws-sdk/s3-request-presigner`. `mint()` returns `{ id, link, expiresAt }` and starts the
  offer poll; the poll calls an injected `answerOffer(sdp, clientId)` and uploads the sealed
  answer.
- `packages/server/src/http/api.ts`: new local-only route `POST /api/mailbox/link` → the link.
  Remove `handleRelayRequest` and `/api/relay`.
- `packages/server/src/server.ts`: own a `MailboxService | null`; the offer path reuses
  `createVoiceSession` with owner `mailbox:<id>`; no page-gone watchdog for mailbox calls;
  `endVoice` from the terminal still ends them. Status gains `mailbox: { enabled, pendingLink }`
  in place of `relay`.
- `packages/server/src/web/`: `relay-transport.ts` becomes `transport.ts` with modes
  `local | mailbox`; a `mailbox-transport.ts` implements the page side (PUT offer, poll answer).
  `voice-client.ts` takes a `exchange(sdp, clientId) => Promise<answerSdp>` instead of posting to
  `/api/session` directly, so local and mailbox differ only in that function. The relay panel in
  `index.html` becomes a "remote link" panel (link text, copy button) shown only when the bridge
  reports mailbox enabled; the phone page hides the chips the data channel cannot drive.
- Build: a second esbuild step produces `public/remote.html`, the self-contained page (HTML with
  `main.js` and `style.css` inlined) the bridge uploads per call. The local page keeps using the
  split assets.
- Plugin bar (`packages/plugin/hooks/register.tsx`): the relay-code slot shows "remote link
  ready" / "remote page joined" instead.
- Delete `packages/relay`, `packages/server/src/relay/`, the relay tests, `fly.toml`,
  `Dockerfile`, the `@voice-claude/relay` dependency, the `--relay` flag and `relayUrl` config.
- README: replace the "Hosted relay" section with "Remote link through an S3 mailbox" (setup,
  IAM policy, CORS and lifecycle JSON, security model). Design doc 2026-10-30 gets a pointer here.

## Left to the builder

- Exact JSON for the CORS and lifecycle rules in the README.
- Whether `index.html` upload happens per mint or is skipped when an object with the same content
  hash already exists (per mint is correct and simple; dedupe is an optimisation).
- Log lines and bar wording.
- Test layout, following the existing `test/` tree; the mailbox service and page transport each
  get unit tests with fakes, the crypto module gets a round-trip test, and `api.test.ts` covers
  the new route and the removed ones.

## Later

- Device pairing: a long-lived keypair per phone, exchanged once through a mailbox slot shown as
  a QR code; the laptop keeps a named roster and can revoke; a paired phone can mint its own call
  without a fresh link, and the bar shows which device joined.
- Shorter links (presigned URLs are long; a QR for a per-call link is dense but possible).
- Auditability on the laptop side: an append-only local log of every mint (id, time, expiry)
  and every answered offer (id, time, OpenAI session id, remote clientId), so a user or an
  organisation can see which links were issued and which were used. Nothing else in the design
  needs to change for it; the log lives beside `~/.voice-claude/server.log`.
