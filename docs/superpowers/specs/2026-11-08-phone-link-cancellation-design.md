# Cancelling an open phone link

## Standing and scope

This is the implementation contract for the maintainer's E8, E9 and E12 decisions. It follows
the merged `band-phone-call-look` styling change on main and retains its layout and controls.

The governing model is [Phone link through an S3 mailbox](../../phone-link.md) and
[Remote pages through an S3 mailbox](2026-11-01-mailbox-remote-design.md), especially the
single-use offer, claimant-bound answer, sealed storage and narrow IAM permissions. This change
supersedes the user guide's statement that a pending link cannot be cancelled. It does not
introduce pairing, a new call path, a preference or an agent capability.

## Decided behavior

- An unconsumed phone link has its own second line on both desktop and terminal bands, visible
  without hover. The line explains that whoever opens the link takes the call.
- Desktop offers **Cancel link**. Terminal offers an emoji control whose help names the action.
- Cancelling invalidates that link and removes its open-link line. Closing the QR window only
  hides the QR; it does not cancel the link.
- A consumed link cannot be used again. Cancelling an old link must never end a phone call or
  change the existing indication that the call is on the phone.
- A phone using a successfully cancelled link receives an explicit cancelled outcome and stops
  connecting. It must not wait for the normal no-answer timeout to discover a known cancellation.
- Cancellation is control-surface infrastructure, with no MCP twin. Secrets remain on the laptop;
  the link key remains in the fragment, and storage receives only sealed content.

## Observed implementation boundaries

`MailboxService` retains one pending mailbox in memory. Its poll checks the mailbox's `closed`
flag after storage reads and after offer decryption. It consumes a validated offer by closing
the pending mailbox **before** handing over a laptop call or creating the phone session. This
is the existing single-use boundary, including an attempt that ultimately fails or is refused.

The phone uploads its sealed offer and polls the sealed answer. Ordinary answers name one
client and attempt; accepted SDP is additionally sealed to the claimant's reply key. The phone
has a presigned GET for the answer, not a presigned PUT for it.

The storage interface and documented IAM policy provide GetObject and PutObject, with no
DeleteObject permission. Deleting an offer would neither revoke its still-valid upload URL nor
tell the phone why no answer arrives. Stopping the laptop poll alone also provides no cancelled
outcome to a phone.

## Operation and concurrency contract

`remoteLink.cancel` is added to the shared command schemas and the bridge's control-role allowlist.
Its strict `{ id }` argument names the **mailbox ID displayed by the band**, not a key, signed URL or an implicit
"whatever link is current" target. The rendered control captures that ID, so even an old mounted control cannot target a later remint.
Normal command deduplication, polling acknowledgements and revision reconciliation apply. There is no new route,
CLI subcommand or agent tool.

The mailbox service atomically compares that ID with the still-pending mailbox and retires it
before awaiting any storage operation. Retirement stops its timers and makes outstanding reads
and decryptions ineligible to consume an offer. The exact synchronous claim/retirement boundary
decides a cancellation-versus-offer race:

- If cancellation retires the pending mailbox first, no handover, OpenAI session creation or
  accepted answer may result from its outstanding offer work.
- If the validated offer consumed it first, cancellation is refused as no longer applicable.
  It must not invoke hang-up, abort the accepted call or publish a cancellation over its answer.
- A stale button for link A cannot cancel link B after a new mint. A repeated command cannot
  revive or repoll A, create another call or affect a replacement link.

No long-lived revoked-link database is needed. A restarted bridge does not restore pending
mailbox authority today. The bucket's ordinary lifecycle removes leftover objects.

## Sealed cancellation outcome

After local retirement, write an authenticated cancellation tombstone to the existing answer
slot using the link key and the existing mailbox-specific answer AAD. The strict plaintext
variant is `{ "cancelled": true }`. It is a mailbox-wide terminal disposition, not an SDP answer,
so it is independent of client ID, attempt and claimant reply key. The variant accepts no additional fields; ordinary claimant answers also reject unknown fields
so a mixed cancellation/claimant object cannot be mistaken for either terminal disposition.

The phone validates this variant before ordinary recipient/attempt matching and rejects with a
dedicated cancelled-link error. It releases temporary media, keeps the existing single-use Start
restriction, and asks for a fresh link. No SDP or other new secret is included. A tombstone from
another mailbox, plaintext bytes, an unreadable seal or a malformed object cannot establish a
cancellation and must fail through the existing invalid-answer path.

This needs one PutObject and no new signed URL, polling loop or IAM action. A late offer PUT
cannot overwrite the answer slot. The local retirement rule prevents the bridge from replacing
the tombstone with an accepted answer. S3 reads of the answer must not reuse a cached pre-terminal
response; the fake transport and HTTP-request tests must cover the cache policy explicitly.

AWS documents [presigned URLs](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html)
as reusable until expiry, with a PUT replacing the object at its signed key. Revocation therefore
belongs in the bridge's local acceptance boundary, rather than in an assumption that the phone's
upload URL has stopped working. S3's [consistency model](https://docs.aws.amazon.com/AmazonS3/latest/userguide/Welcome.html#ConsistencyModel)
provides atomic writes to one key and fresh reads after an acknowledged PUT, but no transaction
across offer and answer keys. The service must prevent competing terminal writers itself; browser
caching is a separate concern. These guarantees do not promise notice delivery during an outage.

A phone that opens a cancelled link may initially obtain microphone permission and upload an
offer under the existing flow, then read the tombstone on its first answer poll. Avoiding that
capture entirely would require a separate preflight design; it is not an implicit change here.
Expired or unavailable signed URLs retain their existing explicit expiry/network outcomes.

## Decided storage-failure treatment (E9, 2026-11-08)

Cancellation cannot guarantee delivery of a phone notice when storage is unavailable. E9 accepts
fail-closed local retirement even if tombstone publication fails: return a failed command
explaining that the link is disabled locally but the phone could not be notified, and never
claim a completed remote notification. Do not restore acceptance of the link after a cancellation
request. There is no pending-notification row, retry control or automatic retry policy.

This leaves a phone unable to read a cancellation notice during a storage outage; its existing
bounded exchange reports a network/no-answer failure. The accepted trade-off prioritizes making
the link unable to take a call over delivering its phone notice, with the failed command stating
the gap honestly. No additional shared notification lifecycle is introduced. The existing rejected-command toast
shows the failure even after shared state removes the pending-link row.

## Band integration and preserved behavior

Use the public pending ID/expiry from shared state. Do not copy the link or key into band state,
hover text, help, events or command arguments. Reconcile pending actions through the existing
command result/state mechanism. Both surfaces keep the first line's call/session controls;
the phone-link line is additional and disappears on consumption, expiry or successful cancellation.
Its presence does not depend on whether a laptop call is currently up.

Preserve the merged styling layout and the supported
old-engine plain-control fallback. Keep existing terminal spacing protections. Do not choose an
emoji or remove controls to satisfy an invented total-width constraint.

## Tests before implementation

1. Shared schema/authorization tests accept the exact new ID-bearing control command and reject
   wrong shapes, unknown fields and non-control callers. Existing say/doctor MCP/CLI parity stays
   unchanged; no agent tool is added.
2. Fake-store mailbox tests cancel before any offer, during an outstanding GET and during
   asynchronous decryption. Late completions must not call handover, answerOffer or abortCall.
   The competing consumed-offer case must preserve the active phone call and its sealed answer.
3. Test remint A-to-B, stale A cancellation and command replay. B remains usable. Test expiry,
   absent links and duplicate cancellation without restoring retired authority.
4. Inspect the exact stored answer through real seal/open helpers. Both a newly opened phone
   and an already-polling phone get the cancelled error promptly, release media and do not
   apply an SDP. Wrong-key/AAD and malformed tombstones fail closed. Use the real phone exchange
   and fake fetch/storage, not only a formatter stub.
5. Inject a rejected tombstone PUT and prove the approved failure treatment: no successful
   notification claim, no restored poll or new call, and an honest control-surface error.
6. Test second-line visibility, action targeting and disappearance on both supported band
   surfaces/engine boundaries. Closing QR leaves it visible; consumption retains the phone-call
   mark and removes only the pending-link action. Validate the actual engine tree.
7. Exercise the complete mint/cancel/open path across shared command dispatch, fake S3 and the
   real phone transport. No actual bucket, credentials, microphone or bridge on 7331 is used.

Before readiness, carry this design and the accepted failure decision in the same reviewed
revision as the implementation, update the user guide/mailbox design, add the appropriate 0.x
changesets, and run build/check/test plus separate Codex adversarial review. The PR must explain
how the sealed tombstone enforces revocation without extra IAM permissions, and distinguish local
revocation, successful storage publication and phone observation.
