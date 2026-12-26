<!-- Setup and security notes for the optional phone link. The README summarises it. -->

# Phone link through an S3 mailbox

This feature is optional: without a bucket the bridge stays local-only and everything else works
unchanged. The bridge only listens on `127.0.0.1`. To join a call from a phone, it can mint a disposable
link. The bridge uploads a self-contained copy of the companion page to a private bucket on
Amazon S3 or compatible storage such as Cloudflare R2. The phone and bridge exchange a sealed
WebRTC offer and answer through the bucket, then audio flows phone ⇄ OpenAI directly.
No server of yours runs anywhere, and the bucket never holds a secret or any audio.

## Choose storage

Both setups use a dedicated, long-lived credential scoped to one bucket, so making links needs
no daily sign-in. Choose the trade-off that suits you:

|                 | [Amazon S3](#amazon-s3)                              | [Cloudflare R2](#cloudflare-r2)                                   |
| --------------- | ---------------------------------------------------- | ----------------------------------------------------------------- |
| Page protection | Versioning pins each link to the page minted for it. | No object versioning: bucket write access amounts to call access. |
| Setup           | Bucket, policy, versioning and lifecycle setup.      | Fewer setup steps.                                                |

## Amazon S3

### Bucket setup

Create a private bucket once (Block Public Access stays on, which is the default). Pick a bucket
name without dots: the link uses the bucket's virtual-hosted HTTPS address
(`<bucket>.s3.<region>.amazonaws.com`), and a dotted name breaks that address's certificate
match, so the phone cannot load the page.

Create a dedicated IAM user for the bridge. Attach the following identity policy to that user,
replacing `<bucket>` with the bucket name, and grant it no other permissions. Use a separate
administrative identity for the bucket setup commands below. The bridge's policy has no delete
permission. The `GetObjectVersion` action covers only each call's `index.html`, so the phone can load the exact
page version its link was minted for (see "Pin the phone page"). `GetBucketVersioning` and
`GetLifecycleConfiguration` let `vox doctor` check that the bucket keeps versions and has the
lifecycle rules below. The `ListBucket` statement may let S3 answer 404 rather than 403 for an
object that does not exist yet, but S3 can still answer 403 (the `s3:prefix` condition may not
match on a read). It does not matter which: the bridge and the phone both treat either answer
as "not there yet".

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:GetObject"],
      "Resource": "arn:aws:s3:::<bucket>/calls/*"
    },
    {
      "Effect": "Allow",
      "Action": "s3:GetObjectVersion",
      "Resource": "arn:aws:s3:::<bucket>/calls/*/index.html"
    },
    {
      "Effect": "Allow",
      "Action": ["s3:GetBucketVersioning", "s3:GetLifecycleConfiguration"],
      "Resource": "arn:aws:s3:::<bucket>"
    },
    {
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::<bucket>",
      "Condition": { "StringLike": { "s3:prefix": ["calls/*"] } }
    }
  ]
}
```

If your existing policy grants `s3:GetObjectVersion` on `calls/*`, replace that grant with the
page-only statement above. Phone links keep working, and this policy no longer lets the bridge's
identity read past versions of offers. Remove any broader version-read grants from other policies
attached to that identity too.

Save this CORS rule as `cors.json` and apply it. Today it is not exercised: the page and the
offer and answer URLs all live on the bucket's own origin, so the page's requests are
same-origin. It is kept so a CDN or custom domain can later front the page without breaking the
mailbox requests.

```json
{
  "CORSRules": [
    {
      "AllowedMethods": ["GET", "PUT", "HEAD"],
      "AllowedOrigins": ["*"],
      "AllowedHeaders": ["content-type"],
      "MaxAgeSeconds": 300
    }
  ]
}
```

```bash
aws s3api put-bucket-cors --bucket <bucket> --cors-configuration file://cors.json
```

Save these lifecycle rules as `lifecycle.json` and apply them, so leftover call objects disappear
after about a day. The first rule expires current objects and, on a versioned bucket, the older
versions the bridge's overwrites leave behind. The second clears the delete markers that expiry
leaves on a versioned bucket. Both are harmless on a bucket without versioning.

```json
{
  "Rules": [
    {
      "ID": "expire-calls",
      "Status": "Enabled",
      "Filter": { "Prefix": "calls/" },
      "Expiration": { "Days": 1 },
      "NoncurrentVersionExpiration": { "NoncurrentDays": 1 }
    },
    {
      "ID": "remove-expired-delete-markers",
      "Status": "Enabled",
      "Filter": { "Prefix": "calls/" },
      "Expiration": { "ExpiredObjectDeleteMarker": true }
    }
  ]
}
```

S3 applies lifecycle rules in a daily pass, so "a day" can run a little longer.

```bash
aws s3api put-bucket-lifecycle-configuration --bucket <bucket> --lifecycle-configuration file://lifecycle.json
```

### Pin the phone page

The phone runs the page stored in the bucket, so a link is only as trustworthy as that page. On a
**versioned** bucket the bridge pins it: it uploads the page, reads the version id S3 returns, and
presigns the page's address with that version. A later write to the same key makes a newer version
and the link still loads the one it was minted for, so nobody who can write to the bucket can swap
the page under a link. Whoever holds `s3:DeleteObjectVersion` can still remove the pinned version,
which breaks the link (nothing is served instead); that is a denial of service, not a swap.

Turn versioning on once. It can later be suspended but never turned off:

```bash
aws s3api put-bucket-versioning --bucket <bucket> --versioning-configuration Status=Enabled
```

Then check these three things:

- The bridge's policy has `s3:GetObjectVersion` on `calls/*/index.html`. A presigned address that
  names a version is authorized as `GetObjectVersion`, not `GetObject`. Without that grant,
  minting can succeed but the phone's page fails to load with HTTP 403 (Access Denied); check the
  page-only statement in the signing identity's policy.
- The lifecycle rules above are applied, in particular `NoncurrentVersionExpiration`. The bridge
  rewrites the call's status and control objects every few seconds during a call, and on a
  versioned bucket each rewrite leaves a version behind; without the rule the bucket grows
  without bound.
- `vox doctor` reports the bucket whenever remote links are on: two lines, one for whether it keeps
  object versions and one for whether the lifecycle rules above are applied, naming any that are
  missing. It only reads, with one bounded attempt each (about three seconds), so its identity needs
  `s3:GetBucketVersioning` and `s3:GetLifecycleConfiguration` on the bucket; both are in the policy
  above. On a bucket that does not keep versions, phone links still work, unpinned, exactly as
  before.

Pinning covers the page only. The offer, answer and status objects are sealed under keys a bucket
writer does not hold, so a swapped one fails to open and is ignored. It does not cover the
bucket's other objects: every object in the bucket shares one web origin, so keep the bucket to a
single writer, as explained in [The link is a credential](#the-link-is-a-credential).

### Bridge credentials and configuration

Create an access key for the dedicated IAM user. Store its access key ID and secret access key in
a named profile in `~/.aws/credentials`:

```ini
[agentvox-s3]
aws_access_key_id = <access-key-id>
aws_secret_access_key = <secret-access-key>
```

Set the bucket, its region and the profile in your shell or `~/.agentvox/.env`:

```dotenv
VOX_MAILBOX_BUCKET=my-agentvox-mailbox
AWS_REGION=us-west-2
VOX_MAILBOX_PROFILE=agentvox-s3
```

This dedicated key avoids daily sign-in. A long-lived key is acceptable here because its policy
is limited to one bucket. Rotate it and never reuse it for anything else. Presigned links signed
with it are not cut short by a session expiry.

With an [IAM Identity Center profile that uses `sso-session`](https://docs.aws.amazon.com/sdkref/latest/guide/feature-sso-credentials.html),
the AWS SDK can refresh temporary credentials automatically. Run `aws sso login --profile <profile>`
again when the SSO session itself can no longer refresh, typically at the end of its configured
session length. Each phone link can last only as long as the credentials that signed it.

## Cloudflare R2

1. Create a dedicated private R2 bucket. Keep public access disabled and use a bucket name
   without dots so the virtual-hosted HTTPS address matches its certificate.
2. Create an R2 API token with **Object Read & Write** and scope it to that bucket only. Put the
   S3 access key ID and secret access key from the token in a dedicated profile in
   `~/.aws/credentials`. Replace the placeholders with the values Cloudflare gives you:

   ```ini
   [agentvox-r2]
   aws_access_key_id = <access-key-id>
   aws_secret_access_key = <secret-access-key>
   ```

   This long-lived, bucket-scoped credential avoids daily sign-in. Rotate it and do not reuse it
   for anything else.

3. With bucket administration access, add an expiration rule for the `calls/` prefix:

   ```bash
   npx wrangler r2 bucket lifecycle add my-agentvox-mailbox expire-calls calls/ --expire-days 1
   ```

   You can also set the rule using the [R2 lifecycle configuration API](https://developers.cloudflare.com/r2/buckets/object-lifecycles/).

4. Set the bucket, profile and S3 API endpoint in your shell or `~/.agentvox/.env`. Replace the
   bucket name and account ID with yours:

   ```dotenv
   VOX_MAILBOX_BUCKET=my-agentvox-mailbox
   VOX_MAILBOX_PROFILE=agentvox-r2
   VOX_MAILBOX_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
   AWS_REGION=auto
   ```

   For a bucket created in a jurisdiction, use its jurisdiction-specific S3 endpoint. For the EU,
   set `VOX_MAILBOX_ENDPOINT=https://<ACCOUNT_ID>.eu.r2.cloudflarestorage.com`. Pass the matching
   `--jurisdiction eu` to `wrangler r2 bucket create` and the `wrangler r2 bucket lifecycle add`
   and `list` commands. See [Cloudflare's R2 data location guide](https://developers.cloudflare.com/r2/reference/data-location/#jurisdictional-restrictions).

   The phone page and its signed offer and answer URLs use the bucket's HTTPS origin
   (for example, `<bucket>.<account-id>.r2.cloudflarestorage.com`). A bucket-scoped
   **Object Read & Write** token cannot read lifecycle rules. If `vox doctor` reports a refusal
   and phone links also fail, check that the bridge token is scoped to the configured bucket.
   To see the rules, run `npx wrangler r2 bucket lifecycle list <bucket>` with bucket administration
   access. For a jurisdiction-specific endpoint, `vox doctor` includes the matching
   `--jurisdiction` flag.

R2 cannot serve an object by version. The bridge treats R2 writes as unversioned even when an upload
returns a version ID, so the phone link reads the page by key. Any writer can replace the page behind
a link and gain access to the call. Keep the bucket dedicated to phone links and give write access
only to the bridge's bucket-scoped token. See Cloudflare's
[S3 credential setup](https://developers.cloudflare.com/r2/get-started/s3/) and
[S3 API compatibility](https://developers.cloudflare.com/r2/api/s3/api/).

## The link is a credential

Treat a phone link like a password for your agent session:

- **Whoever opens the link first can talk to your agent until hang-up.** They can speak requests
  to the bound session and answer its permission questions. A link shown on a shared screen,
  pasted into a chat or kept by a clipboard manager is as dangerous as a password in the same
  place. Mint it only when you are about to use it, open it yourself, and cancel it if it was
  exposed.
- **A link works only for the session it was made for.** If the bridge moves to another session
  before the link is used, the link stops working and the phone is asked to get a fresh one.
- **A conversation copy is a copy of the credential.** `/agentvox:link` deliberately puts the full
  link into persistent conversation history, remote synchronization and model context. Those
  copies can outlive the joining window. Use the local page or your own terminal when you do
  not want a link in the conversation.
- **Once your phone has joined, the link gives nobody else anything.** The link only lets a
  phone join. The call's status and controls go only to the phone that joined, inside the sealed
  answer only that phone can open. Someone else who opened the same link cannot see the call's
  state (your session's name, folder or permission questions), and cannot mute or hang up your
  call. A later call uses a new link and new keys.
- **Write access to the bucket is the same as call access.** The phone runs the page that is
  stored in the bucket. Anyone or anything that can write to `calls/*` can replace that page
  after the link is minted and take the link's key when you open it, unless the bucket is versioned
  and the link pins the page (see "Pin the phone page"). Sealing protects the offer and answer from
  people who can only read the bucket; it does not protect you from people who can write to it,
  and a pinned link still trusts the bucket's other objects, which share its web origin.
- **Read access to the bucket, together with the link, is also call access.** The phone's offer
  opens with the link's key and carries the key that protects the call's own channel. The bridge
  overwrites the offer as soon as it has read it, so the current object holds it only for the
  second or so before your call is answered. Someone who holds the link and can read the bucket
  at that moment can follow and steer your call. On a versioned bucket the overwritten offer
  stays as an older version until the lifecycle rule removes it, about a day, and anyone who can
  read object versions and holds the link can follow and steer the call for as long as it lasts.

So keep the bucket to yourself:

- Use a **dedicated bucket** for Agent Vox, not one that already holds other things, and let
  **only one identity write to it**, the one the bridge uses. Do not attach the
  bridge's policy to roles or users that other people or automation use.
- Turn on **object versioning** where supported (see "Pin the phone page"). It records every object written under
  `calls/`, so a replaced page can be spotted and restored, and it lets each link name the exact
  page version it was minted for, so the page under a link cannot be swapped.
- **With versioning on, an overwrite does not erase.** The bridge erases the phone's offer and
  the call's last status by overwriting them with an empty object. On a versioned bucket each
  overwrite only adds a new version: what was there before stays readable to anyone with
  `s3:GetObjectVersion` until the lifecycle rule's `NoncurrentVersionExpiration` removes it,
  about a day. Under the policy above, the bridge's identity can read past versions of the page
  only, so the phone can load its pinned page. An empty overwrite does not revoke historical
  reads by an identity with broader version access. Treat that broader access as trusted bucket
  access: together with the full link, a readable old offer can expose the accepted call's
  channel. Keep it to yourself.

## Bridge configuration

Set `VOX_MAILBOX_BUCKET` (the bucket name) and `AWS_REGION` in the bridge's environment
(for example in `~/.agentvox/.env`, the same file as the OpenAI key). The file is read even when
the shell already exports some of these; a variable set in the shell wins over the file. Without them the
bridge stays local-only and the remote-link controls are hidden. Set `VOX_MAILBOX_PROFILE` to use a
named AWS shared-config profile for the mailbox. With an empty or unset profile, the SDK uses its
default credential chain, which can use exported credentials, a shared profile or SSO. Put access
keys in `~/.aws/credentials` or export them in the shell. The bridge keeps the storage secret
access key local.

Set `VOX_MAILBOX_ENDPOINT` for a custom S3-compatible service. Use its HTTPS origin with an optional
trailing slash and no other path, query, fragment or user information. An invalid value leaves
remote links off and the local page available. A valid value takes precedence over
`AWS_ENDPOINT_URL_S3`, `AWS_ENDPOINT_URL` and endpoint settings in the AWS shared config. With a
mailbox profile and no explicit endpoint, the bridge uses the regional S3 endpoint. All mailbox
requests and presigned links require HTTPS. See [settings](configuration.md#settings) for how
the bridge selects mailbox settings and credentials.

For an R2 endpoint, `vox doctor` reports that phone pages are unpinned without reading bucket
versioning. When it can read the lifecycle rules, it checks current-object expiry only.

## Using it

Type `/agentvox:link` directly in the session you want to call, including when viewing it through
Remote Control. The command starts the bridge if needed, binds this session while it is idle,
and prints the link without opening a laptop page. If another session has a live or starting
call, the command names it and refuses to move it. Mailbox configuration is still needed; there
is no extra command setting or consent step on each call.

The command output is kept in conversation history, synced to remote viewers and visible to the
model. This includes the key in the link's `#m=` fragment. Before first use, a copied link is
enough to join and take over the call. The command explains that exposure in its own output.
It accepts only the engine's direct-user origins: a typed terminal command or a Remote Control
message. A spoken request relayed from the voice call, a model invocation, a scheduled message
or another program's command cannot mint through this path. Asking the voice call for a link
therefore does not create one.

`vox link` remains available in your own terminal, as does **New remote link** on the local
page. `vox link --user Ada` names you on the phone, as a named page does. Claude is refused
when it runs `vox link` or makes an explicit call to a mint route: the plugin blocks those Bash
calls, and the terminal command also refuses Claude Code's agent-tool environment. The refusal
points you to typing `/agentvox:link` yourself.

In a terminal, `vox link` also shows the link as a QR code to scan with your phone's camera.
Kitty, Ghostty, iTerm2 and WezTerm draw it in the terminal. Elsewhere, including inside tmux
or screen, `vox link` saves it as a PNG in a new private temporary folder (readable only by
you) and prints the path; the image holds the link, so delete it once the call has started.
Output sent to a pipe or a file is the link text alone, and `--no-qr` leaves the code out.
`vox session start` without `--json` shows the same code for a phone link when its output is a
terminal, and takes `--no-qr` too.

These checks recognize ordinary calls; they do not authenticate one process against another
running as the same user. Deliberately disguised code, for example code that clears the agent
marker or reconstructs a request at execution time, can still mint. That is a limit of
same-user processes, not a supported way to get a link. Text from a file or page remains
untrusted; these checks do not promise that every possible executable disguise can be detected.

Opening the link on your phone starts a call or takes over your current call. Scanning the local
page's QR code and opening the link does the same. A shell-session invitation waits for
**Start call**. Each
link works once and normally expires 15 minutes after it is minted; signing credentials can
shorten that window, so the command prints its actual expiry. Mint another for the next call.
The phone page tries a link once: after that attempt, whether it connected, failed or was hung
up while connecting, **Start call** stays disabled and the page asks for a fresh link.

The desktop and terminal bands show **Phone link ready · opening it takes the call** for an
unused link. It remains visible while you have a laptop call, while idle,
and after you close the QR window. Closing that window only hides the QR code. Use **Cancel link**
on desktop, or **❌** in the terminal (explained in Help), to disable the displayed link. Cancellation
does not end a call. Once a phone consumes the link, the pending line disappears and the existing
phone-call mark remains; a consumed link cannot be cancelled or used again. Expired links also
leave no cancel action. On the local page the link is text to copy, so a stray click cannot use it up.

The bridge disables the link locally before publishing a sealed cancellation notice in the existing
answer slot. A newly opening phone or one already connecting reads that notice on its next answer
poll, stops connecting, releases its media and asks for a fresh link. The existing single-use Start
restriction remains. The phone may capture its microphone and upload an offer before reading the
notice; cancellation does not add a preflight check. A late offer can still reach storage until its
signed URL expires, but the bridge will never accept it after retirement.

If storage rejects the notice, the link stays disabled locally and the command fails with a message
that the phone could not be told. There is no notification retry or pending-notification control.
A phone that cannot read a notice keeps the existing bounded network/no-answer behavior. Successful
publication means storage accepted the sealed notice; it does not prove that a phone has read it.

The phone page only sees what the call's data channel carries (the live transcript and the call's
own state); it shows no session, permission or hooks chips, and cannot use the hook,
bind or tool routes.

## Security model

- **The invitation carries temporary access.** Anyone with the URL can see the bucket host
  (including the bucket name and, for R2, the R2 account ID), the signing access key ID in
  `X-Amz-Credential` and, for temporary storage credentials, the session token in
  `X-Amz-Security-Token`. The storage secret access key and the OpenAI key and project ID stay
  with the bridge. The mailbox encryption key is in the link's `#` fragment, which the browser
  keeps out of the storage request. Printing the full link with `/agentvox:link` puts that fragment
  in conversation history, remote synchronization and model context too.
- **No server-side code.** The bucket holds static objects; nothing of yours executes in the
  cloud, so there is nothing to patch or to compromise there.
- **Audio is never relayed.** The media path is phone ⇄ OpenAI over WebRTC; the bucket carries
  only one sealed offer and one sealed answer per call.
- **The laptop acts on exactly one sealed offer.** It answers the first offer that decrypts
  and ignores any later one, so a replayed or forged upload cannot start a second call. It reads
  up to 64 KiB plus one byte of the offer object. The extra byte lets it reject an oversized
  upload and close the response.
- **The call belongs to the phone that joined, not to the link.** The bridge gives that phone,
  and only that phone, a fresh key for the call and the addresses of the call's status and
  controls, sealed under a key only its offer carried. The page copy every holder of the link
  can open has no route to them. The bridge ignores a control object that does not open under the
  call's key and logs that it did, without its contents. About 20 seconds after the call ends,
  the bridge overwrites the call's status with nothing, so its last state (session name, folder
  and id) can no longer be read through its address, which stays valid for 12 hours. On a
  versioned bucket the earlier states stay as older versions until the lifecycle rule removes
  them, about a day (see "The link is a credential"). A bridge you stop
  during a call, or in those 20 seconds, overwrites it before it exits, waiting up to 2 seconds.
  If the bridge crashes, the last status stays until the bucket's lifecycle rule removes it,
  sealed so only the phone that joined can open it.
- **Bucket write access is call access.** An attacker with write access to the bucket cannot read
  audio, or the offer or answer, from what is stored. They can, however, replace the page for a
  call that has been minted but not yet opened, and that page can take the link's key and with it
  the call. On a versioned bucket the link names the page's exact version, so that replacement is
  not what the link loads (see "Pin the phone page"). Read-only access without the link, or only the ability to withhold or delete
  objects, is limited to denial of service; read access with the link is call access while an
  offer waits to be answered (see "The link is a credential"). This is why the bucket should have a single writer (see "The link is a
  credential").
- **A leaked link is a taken call.** Whoever opens it first takes the call and can speak to your
  agent until hang-up; the bar then shows `remote page joined` and **Disconnect** ends it. Share
  links deliberately.
- **Loopback only locally.** The local API rejects requests whose `Host` is not a loopback name,
  so a hostile web page cannot reach it through DNS rebinding.
- **Your account only.** On macOS and Linux the bridge asks the operating system who holds the
  other end of each connection to its page port, and refuses other accounts on the same computer.
  It also refuses a connection it can't identify, such as one that a container's port forwarding
  makes as a different user. Programs you run yourself are not kept out.
