# Phone-link storage choices

## In plain terms

**The problem.** To join a call from your phone, you need your own private cloud storage (an
Amazon storage "bucket") that carries sealed messages between your laptop and your phone. Setting
it up is hard. The usual sign-in expires, so you sign in again and again, and only Amazon's storage
is supported. Anyone without a storage account cannot use the phone link at all.

**What changes for you.** Nothing changes yet: this is a plan. If it goes ahead, the setup guide
shows how to give Agent Vox one narrowly limited, lasting key, so you stop signing in repeatedly.
You can use other storage that works like Amazon's, such as Cloudflare's. The health check tells
you plainly what it could and could not confirm about your storage. Later, and only if you choose
it, you can skip storage entirely and pass the messages through a public message service (a
"relay") and a public web page. Your own private storage stays the recommended way.

The trade-offs: a lasting key works for whoever steals it until you cancel it, and replacing or
cancelling it can cut a phone call in progress. Some other storage cannot lock the exact phone page
the way Amazon's can, so anyone able to write to that storage could swap the page and take the
call. Public services see when you connect, message sizes and your network address, but not what
the messages say; they can keep copies, and the page's host could change the page to take over a
call.

**How it ships.**

1. Setup and key-replacement guidance: you can set up a lasting key and know how to replace it.
2. Support for other compatible storage: you can point Agent Vox at it, and the health check says
   what that storage can and cannot do.
3. Once the page-locking question below is settled: a tested step-by-step guide for a specific
   provider.
4. Separately, only after the public-service choices are made, a relay is shown to work and the
   take-over gap below is closed: the optional public relay and page.

**Decisions needed.**

Part 1, storage you bring:

- **Credential guidance:** should the main setup use the lasting key, or keep the expiring sign-in
  as main and offer the key as an alternative? The key ends repeated sign-in, but cancelling and
  replacing it becomes your job. The design suggests documenting the key while still accepting
  the expiring sign-in.
- **Configuration surface:** do you enter the storage's address and region in settings files that
  technical users already know, or through a guided setup? One is familiar; the other adds a
  visible setup step.
- **Unpinned stores:** for storage that cannot lock the phone page, allow it with a clear warning,
  or refuse phone links until locking is proven? The first allows more providers; the second
  blocks links on them.
- **Doctor wording:** how loudly should the health check show a missing page lock, checks it could
  not run, and an expiring key? Louder makes the risk visible but adds noise to routine checks.

Part 2, public relay and page:

- **Relay and host:** which public services, if any, are acceptable, or should this wait for a
  suitable one? They differ in terms, reliability, how long they keep messages, trust and cost.
  The design suggests not shipping until a service's terms, capacity and message-keeping are
  checked; the free services looked at so far each have limits not yet shown to fit.
- **Opt-in scope:** agree for each link, or once as a lasting preference with a clear indicator?
  The first repeats a step; the second is easier to forget.
- **Presentation and disclosure:** what warning, terms link, service name, and cost and
  message-keeping details appear before you agree? More detail helps you decide but makes joining
  slower.
- **Selection and failure:** offer only named services, or let you name your own? Your own gives
  choice but adds setup and compatibility risk. When the service is down, either stop or offer a
  clear retry or choice; it never quietly switches where your messages go.
- **Claimant isolation:** today, someone else holding the same link could, over a public service,
  read the phone's reply and take the call. The options are a one-way lock carried in the link, so
  only your laptop can open the phone's reply (no extra step, and it holds even if every message
  leaks); a service that lets only your laptop read the phone's first message (can need an account
  or payment, and protects the call only while the service keeps that message from others); or a
  separate pairing confirmation (adds a step to joining). The design suggests the one-way lock.

This proposal extends the [mailbox](2026-11-01-mailbox-remote-design.md) and its
[cancellation contract](2026-11-08-phone-link-cancellation-design.md); those remain governing
except where a change is identified below. It delivers no behavior by itself. The recommended
path remains a private bucket owned by the user; the public alternative is explicitly opt-in.

## 1. Easier storage you bring

### Recommendation and alternatives

Document a dedicated, scoped, long-lived programmatic credential for a private bucket, while
continuing to accept temporary credentials through the SDK's default chain. This avoids repeated
interactive sign-in but a stolen long-lived key remains usable until revoked. Temporary roles
reduce that exposure but still need renewal; embedding a credential in Agent Vox configuration
would duplicate secret storage and is rejected. AWS recommends temporary credentials where
possible and [rotation for long-lived keys](https://docs.aws.amazon.com/IAM/latest/UserGuide/securing_access-keys.html).

For AWS, the setup guide should have the user create a dedicated IAM user and access key, attach
only the [existing setup policy](../../phone-link.md#bucket-setup), and remove broader grants:
`GetObject`/`PutObject` under `calls/*`, page-only `GetObjectVersion`, bucket versioning and
lifecycle reads, and the prefix-conditioned bucket list; no delete. Do not use root keys. Use a
dedicated bucket and single writer. Effective permissions also depend on all other policies and
explicit denies; the guide must not imply that attaching this policy alone removes existing grants.
Store the key via a named SDK shared-credentials profile or another default-chain provider, with
private local file permissions, and select it in the bridge's environment. Never place credentials
in `~/.agentvox/.env`, source, page, link or logs. Environment credentials can take precedence over
the selected profile: explain how to resolve conflicting sources without printing values.

For rotation, create a second key for the same identity, securely update the selected profile,
restart the bridge when convenient so it resolves the replacement, verify a new link and doctor,
then deactivate and delete the old key. Revocation invalidates URLs signed by that key, including
an active phone's call-time URLs; warn that a call can lose its control/status channel. Revoke a
compromised key promptly, rather than waiting for a convenient rotation. Never promise that a
resolved credential proves its effective permissions or future availability.

Support an S3-compatible endpoint using the same store boundary, not a provider name pretending
to be a region. Configuration needs meanings for bucket, signing region, optional S3 endpoint and
addressing style; preserve existing AWS configuration when the endpoint is absent. Pass the same
configuration to minting and doctor's bounded reads. Reject malformed/insecure remote endpoints;
allow an explicit loopback HTTP endpoint for local tests. Endpoint and region are configuration,
not credentials. Document provider-specific setup and scope rather than claiming all compatible
stores have AWS IAM semantics.

For example, [R2's S3 API](https://developers.cloudflare.com/r2/api/s3/api/) uses its account
endpoint and `auto` region; a bucket-scoped object read/write API token is broader than the AWS
prefix- and page-version-scoped policy **[Unverified: an R2 credential can enforce the exact
existing object-prefix and operation restrictions]**. Configure a private dedicated bucket,
its endpoint, region and required addressing mode, and supply the token's S3 access-key pair
through the default chain. Test path-style and virtual-hosted signing explicitly rather than
assuming either works with every endpoint. R2 [presigned URLs](https://developers.cloudflare.com/r2/api/s3/presigned-urls/)
use its S3 API host, not a custom domain; GET and PUT are supported. A page loaded from another
origin needs CORS for its actual origin, GET/PUT/HEAD and the signed content-type header; R2
[may omit CORS headers on expired signatures](https://developers.cloudflare.com/r2/buckets/cors/),
so the browser may see a network error rather than 403. Do not diagnose every such error as expiry.
Configure expiry for `calls/` after approximately a day using the provider's lifecycle facilities;
verify its actual lifecycle support and timing **[Unverified: R2's lifecycle API and credential
scope support every existing doctor check]**.

**Security difference:** R2 documents `GetBucketVersioning` as unsupported, so the current
version-pinned page cannot simply be assumed. Without equivalent immutable page pinning, a bucket
writer can swap the executable page under an outstanding link and steal its fragment and call;
the dedicated single-writer bucket is essential, and this is weaker than versioned AWS S3. Do not
silently claim equal protection. Investigate an immutable, integrity-verifiable page mechanism;
until proven, report the downgrade and require the product choice below. Encryption, link secrecy,
claim isolation, bounded reads, cancellation and call-state semantics remain as specified. The
provider and network see object names, request timing, sizes and IP addresses, and can deny service.
A leaked signing credential additionally gives the access granted by its policy.

Doctor remains one inspector shared by CLI and MCP. The bridge's readiness route reports whether
its own credential resolves and any known expiry or classified failure; a resolved key does not
prove bucket access. Doctor's separate bounded, read-only bucket checks use the caller's
configuration and credentials, which may differ from the bridge's: identify that distinction. Say
when version pinning is absent or unknown, when lifecycle is missing, unsupported or unreadable,
and when permissions or connectivity could not be checked; do not translate unsupported into
safe, or include provider messages, secrets, signed URLs or bucket names. Use provider-neutral
failure meanings and preserve sanitized actionable guidance. Credential rotation and endpoint
configuration must not make readiness promise a successful future mint.

### Product decisions

- **Credential guidance:** make a long-lived scoped key the primary setup, or retain temporary
  sign-in as primary and offer it as an alternative? The former avoids repeated login but makes
  revocation and rotation the user's responsibility.
- **Configuration surface:** environment/profile settings or a guided setup for endpoint, region
  and addressing? One is familiar to operators; the other adds a visible setup step.
- **Unpinned stores:** permit them with an explicit warning, or require proven page pinning? The
  former enables more providers; the latter blocks links on stores without equivalent protection.
- **Doctor wording:** how prominently should missing pinning, unsupported checks and credential
  expiry appear? Stronger warnings make the risk visible but add noise to routine diagnostics.

## 2. Opt-in public relay and static page

### Recommendation and alternatives

Explore a separate public-relay transport with a versioned static page and explicit opt-in; do not
ship it until a relay's terms, capacity, browser connectivity and retention are validated. The
private bucket remains recommended and there is no automatic fallback. The relay and page host
are distinct choices: one can fail or change independently of the other. A public relay avoids a
storage account but introduces shared infrastructure, metadata exposure and less control over
retention. A self-hosted relay or private bucket offers more control but requires setup.

The present protocol does more than exchange offer and answer: sealed status and desired-state
control continue throughout a call, and cancellation publishes a sealed terminal answer. A link
accepts one attempt and cannot be reused after consumption; reconnect is outside this design. A
relay adapter must carry call-time traffic and cancellation, not just SDP. Preserve sealing, role
binding, per-attempt reply and call keys, claim isolation, size limits, sequencing, expiry,
cancellation race and local retirement semantics. Only authenticated, decryptable offers can start
setup; controls remain authenticated desired state from the claimed phone, never arbitrary commands.
Use separate random per-link routing identifiers and sealed payloads, bound to mailbox and role;
no keys, SDP, state or signed capabilities in relay-visible plaintext. Define bounded replay,
deduplication and stale-message rules before implementation; lost or reordered messages
must not resurrect a cancelled link, roll state backward or mistake an old answer for a new one.
Failure to publish cancellation still retires locally and is reported honestly. A relay may retain
or replay ciphertext indefinitely; erasure cannot be promised. Traffic and cadence must fit the
chosen relay rather than blindly copying bucket polling.

**Claimant isolation is a prerequisite:** the current offer puts the reply key under the shared
link key. A second link holder who can subscribe to or retrieve that offer can open the claimant
answer and take the call channel. Random topics and disabling caching cannot prevent a live
subscriber recording it. Recommend a reviewed public-key encryption scheme: the laptop generates
an ephemeral key pair per link, includes the public key in the link and keeps the private key
local. The phone generates a fresh reply key and encrypts it to that public key; the offer remains
sealed under the link key. Bind the encrypted reply key to the link, offer role and attempt, and
bind the accepted answer to that same offer. The laptop decrypts the reply key and seals the
claimant answer under it; the phone retains the reply key only in memory. The call key and routes
travel only inside that answer. Neither the relay nor another holder of the full link and all
traffic can derive the reply key or accepted call channel. A link holder can still race to claim
the link or disrupt delivery; this does not authenticate a particular person. Specify and review
the exact cryptographic protocol and reject invalid keys and bindings before implementation.

An alternative is a relay with enforced write-only offer access and laptop-only read access;
it preserves the existing envelopes but may require an account or paid service, and it gives a
weaker guarantee. The offer still carries the reply key under the link key, so isolation holds
only while the relay keeps the offer from every other link holder: an access-control mistake, a
retained copy or the relay operator handing it over lets a link holder open the answer and take
the call channel. A separate out-of-band secret or pairing confirmation
could establish phone-specific authority but adds a user step and needs its own authenticated
protocol. Neither random routing identifiers nor shared-link encryption alone provides isolation.

A static HTTPS page cannot contain mint-specific sealed routes as today's per-link uploaded page
does. Put the minimum relay routing information and key in the link fragment; the page removes it
from the address bar and keeps it in memory, as today. Version the page/protocol and reject
incompatible links. The public host can see page requests, IP, timing and user agent, but not the
fragment in the HTTP request; its executable page can nevertheless read the fragment. Unlike a
version-pinned private bucket page, a compromised host, deployment account or mutable release can
serve hostile code and steal the link and call. A versioned URL alone does not cryptographically
pin what the host serves. No browser integrity scheme here eliminates trust in the initial HTML;
release access controls and immutable deployment practices reduce, but do not remove, that trust.
No Agent Vox server runs publicly. Audio remains phone to OpenAI, not through the relay.

Candidate public relays (not approved selections):

- [ntfy.sh](https://docs.ntfy.sh/terms/) permits account-free use under its terms and documented
  limits; its [public topics](https://docs.ntfy.sh/publish/) expose ciphertext to subscribers,
  with 4,096-byte messages and 250 messages per day. Its documented cache and possible push
  infrastructure can retain or forward messages. A five-second heartbeat alone would exceed that
  limit quickly, and SDP may exceed the size cap; it is not a viable drop-in for today's traffic.
  Relay/browser suitability, terms for this application and a compliant traffic design are
  **[Unverified]**.
- [HiveMQ's public MQTT broker](https://www.hivemq.com/mqtt/public-mqtt-broker/) is account-free
  and shared, but explicitly intended for temporary tests, not private or production data. Treat
  it as a prototype only; production use and its limits/retention for this use are **[Unverified]**.
  Both operators can observe IPs, routing identifiers, message sizes, timing and connection patterns;
  public subscribers may observe ciphertext and identifiers. Neither should see plaintext or keys.

Candidate static hosts: [Cloudflare Pages](https://developers.cloudflare.com/pages/platform/limits/)
free tier has 500 builds/month and deployment retention limits; old deployment URLs can disappear.
Assess the [Self-Serve Subscription Agreement](https://www.cloudflare.com/terms/), including free
services, and applicable service-specific terms; the agreement for this deployment is **[Unverified]**.
[GitHub Pages](https://docs.github.com/en/pages/getting-started-with-github-pages/github-pages-limits)
has a 100 GB/month soft bandwidth limit and restrictions on commercial SaaS and sensitive
transactions; suitability for a page carrying a link credential is **[Unverified]**. Both can
throttle, suspend, change terms or be unavailable, and observe page-request metadata. The chosen
host's applicable terms and a sustainable operator must be confirmed before release.

At opt-in, explain the named relay and host, their operators, ciphertext and metadata exposure,
that the host can alter executable code and thereby gain call access, uncertain retention,
availability and possible limits or charges. Say the bucket alternative remains available; obtain
explicit consent before a link is minted, and do not switch to public infrastructure after a
bucket failure without another explicit choice. A link is still a credential.

### Product decisions

- **Relay and host:** which operators, if any, are acceptable, or should this wait for a suitable
  service? The options differ in terms, reliability, retention, trust and cost.
- **Opt-in scope:** consent for each link or a persistent preference with a clear indicator? The
  former repeats a step; the latter is easier to forget.
- **Presentation and disclosure:** what warning, terms link, provider identity and cost/retention
  detail appear before consent? More detail supports informed choice but makes joining slower.
- **Selection and failure:** offer a named service only or allow a user-specified relay/host? The
  latter offers choice but adds configuration and compatibility risks. Fail closed or offer an
  explicit retry/choice when unavailable; never silently change the storage path.
- **Claimant isolation:** use a public-key exchange in the link, a relay with restricted offer
  reads, or separate pairing confirmation? The first needs no extra user step and holds even if
  every relayed message leaks. Restricted reads may require an account or payment and protect the
  call only while the relay withholds the offer from other link holders. Confirmation adds a step
  to joining.

## Verification, delivery and invariants

Deliver in small steps, Part 1 first: (1) credential/setup documentation and rotation guidance;
(2) endpoint and addressing support with provider-aware diagnostics; (3) only after resolving the
page-pinning choice, a tested provider guide; (4) separately, after the public choices and relay
feasibility and claimant isolation prerequisite are resolved, the public transport and static page.
Each user-visible implementation ships its own docs and appropriate 0.x changeset.

Write specification-derived unit tests first for configuration, presigning, credential expiry,
redacted failure classification and provider-specific unknown/unsupported checks. Exercise actual
router readiness and cancellation with injected local storage, including mismatched caller/bridge
configuration; assert identical doctor reports via CLI and MCP. Integration tests use fake
credentials and a local S3-compatible endpoint to exercise actual SDK PUT/GET, presigned browser
requests, addressing, CORS, lifecycle reporting and page-version behavior where supported. Run
Tier A `phone-link` against the existing local S3-compatible endpoint with a disposable bucket and
no real cloud contact; report unsupported capabilities rather than treating emulation as proof of
R2 interoperability. Public transport tests need a local relay and static host, actual phone page,
replay/reordering, claim, cancellation, single-use, overload and unavailable-host cases. With a public-key
exchange, a local adversarial test gives a second holder the full link and every relayed
ciphertext, including the accepted offer and answer, and proves it cannot recover the reply key or
accepted call channel. With restricted reads, that property does not hold; the test instead proves
that a second holder using the relay's access path cannot read the offer. Either way, also test a
competing offer, substituted keys and bindings, and retained or replayed messages.
No public service is needed for automated tests. **[Unverified]** A compatible local endpoint proves the
protocol subset it implements, not any particular provider's policy or availability.

Loopback-only remains: the bridge listens locally and makes outbound connections; no bridge route
is exposed publicly. Secrets stay on the laptop: provider credentials and OpenAI secrets never
leave it; the link's independent encryption key travels only in the fragment. MCP/CLI parity for
`doctor` remains mandatory, with one shared inspector and schema. The public host's ability to
read the link key is a new trust exposure, not an exception to keeping provider credentials local.
