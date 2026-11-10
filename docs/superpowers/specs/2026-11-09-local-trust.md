# Local trust: pairing, device keys and signed approvals

Status: **draft design for Mike's review.** No code accompanies it, and approving it authorizes no
implementation. Each stage in "Delivery" is built only when scheduled.

Scope, from the decision log: D21 item 1 (local callers prove they are the user with a per-run
pairing code shown in the chat), D21 item 4 (pin the phone page; confirm a phone before it takes
the call; device trust later), D24 (permissions are approved by a signed tap on a paired device,
never by voice) and D26 (one trust design: device binding, a pinned phone page, the true command on
the tap screen). The brief named this file `2026-11-09-local-pairing.md`; the wider scope uses
`2026-11-09-local-trust.md` instead, and no pairing-only document exists.

It answers findings 1 and 2 of the 2026-11-09 security review, finding 4 for approvals, and the
page-swap half of finding 8. Findings 3, 5, 6, 7, 9 and 10, and the parts of 1 and 4 listed in
D20, are fixed elsewhere; this design assumes those fixes, in particular **exact-origin checks and
`127.0.0.1` as the only host (D20 item 1, PR #39)**, `0700`/`0600` permissions on `~/.agentvox`
(D20 item 4) and a validated `VOX_PORT` (D20 item 5, PR #42).

Paths are relative to the server package unless they say otherwise. **[Unverified]** marks a
claim about a platform, browser or host that was reasoned from documentation or code, not tried.

## The behavior, in one page

What a user sees once every stage has shipped:

1. **A URL is disposable.** Opening `http://127.0.0.1:7331/` in any browser, the user's own
   included, gives a page that shows nothing about the session and can do nothing: no state, no
   call, no link, no approvals. It says "Pair this page: type the code shown in Claude Code."
2. **Pairing is one code per bridge run.** When the user presses Call (or runs `/vox:voice`) and no
   page in this browser is paired to the running bridge, the Agent Vox bar in Claude Code shows
   `Pair the page: 482 913 · 2:58`. The user types the six digits into the page. The page makes a
   key pair that never leaves the browser, registers its public half with the code, and from then
   on proves itself by signing. Reloads, reconnects and new tabs in the same browser need no new
   code until the bridge restarts.
3. **Phone links stay single-use, and a link alone carries no authority.** Minting a link also
   shows a code in the bar. The phone page asks for it, and makes its own key pair. A leaked link
   is worth nothing without the code, and the code is worth nothing without the link.
4. **The phone page is pinned.** The link fetches the exact object version the bridge uploaded, so
   anyone with write access to the bucket cannot swap the page under a live link.
5. **Permissions are approved by a tap, never by voice.** During a call, a permission request
   appears on the page or phone holding the call with the real command, taken from Claude Code's
   hook payload. Approve and Deny each sign that exact request. The voice model says what is being
   asked and where to tap; nothing it says, and nothing the user says, approves or denies. With no
   tap before the hold ends, the request falls through to Claude Code's own terminal dialog, as
   unanswered requests already do.
6. **Stop and hang-up work by press and by voice.** They grant nothing, so they keep their spoken
   triggers, and gain buttons on the page and phone.
7. **Everything in the terminal reaches the bridge over a user-only socket.** The plugin's hooks
   and bar, `vox say`, `vox doctor`, `vox link` and the MCP server talk to
   `~/.agentvox/run/7331.sock`, which only the user's account can open. Nothing listening on TCP
   port 7331 receives a hook, a spoken request or a permission.

That matches the behavior D26 asked to confirm, with two refinements:

- The phone pairs with a code too, the same code mechanism as the laptop page. D26's "until it
  pairs with the code shown in chat" therefore holds for both browsers. D21 item 4's "phone
  joining, allow?" confirmation on the laptop becomes unnecessary once the phone types a code; see
  question 8.
- "A URL is disposable" is exactly true for the laptop page (the URL holds nothing). The phone link
  still holds the mailbox key, because the link is how the phone finds and decrypts its mailbox;
  what changes is that holding the key no longer lets anyone join or approve.

## Terms

- **Run:** one bridge process, from start to exit. The bridge has no idle shutdown today
  (`server.ts`), so a run usually spans many calls and lasts until a restart, a reboot or an
  upgrade.
- **Terminal callers:** everything that is not a browser: the plugin's hooks module (the bar, its
  polls and claims), the plugin's hook script, `vox` subcommands, the MCP server.
- **Surface pairing:** a browser page proving, once per run, that the person at Claude Code's chat
  sent it, by typing a code shown there.
- **Device key:** an ECDSA P-256 key pair the page or phone makes with WebCrypto, private half
  non-extractable, kept in that browser's IndexedDB for that origin.
- **Paired device:** a device key registered with the current run through a correct code.
- **Decision statement:** the exact bytes a paired device signs to approve or deny one permission
  request.

## Threat model

### Who the attackers are

| Attacker                                                       | Example                                                                  | In scope                                                                       |
| -------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| A hostile website                                              | any page the user visits                                                 | Yes. Already stopped by Host and Origin checks; this design must not reopen it |
| A page on another localhost port                               | a dev server previewing third-party HTML                                 | Yes (finding 1, browser variant)                                               |
| Another OS account, a container on the host network, a sandbox | a shared Mac, a Docker container with `--network host`                   | Yes (findings 1 and 2)                                                         |
| A process that listens on TCP 7331 while the bridge is not     | any of the previous row                                                  | Yes (finding 2)                                                                |
| Text that steers the voice model                               | a prompt-injected Claude, a hostile `say`, a crafted tool name           | Yes, for approvals (finding 4)                                                 |
| Someone who obtains a phone link                               | a shared screen with the QR code, a clipboard manager                    | Yes (finding 8, link holder)                                                   |
| A principal with write access to the bucket                    | another IAM user, a leaked AWS credential                                | Yes, for swapping the page (finding 8, bucket writer)                          |
| A process running as the user                                  | Claude itself via Bash, a malicious npm postinstall, a browser extension | No: it is the user (see "What remains open")                                   |
| Root, or physical access to the unlocked laptop                |                                                                          | No                                                                             |

The trust root is the OS account. Whoever can act as the user's account (read their files, open
their sockets, see their terminal) is the user. Every mechanism below either uses the OS to prove
that directly (the socket) or carries that proof to a party the OS cannot vouch for (the browser).

### What closes, mapped to the findings

| Exploit step in the review                                                 | Closed by                                                                                                              |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| 1.1 A localhost page opens the socket as `media` and reads the state       | Exact Origin (D20). And: an unpaired connection is sent no state at all (stage 4)                                      |
| 1.2 It sends `call.start` and takes the call                               | Commands from an unpaired connection are refused (stage 4)                                                             |
| 1.3 Its audio approves a permission                                        | Approvals need a signature from a paired device; speech approves nothing (stage 7)                                     |
| 1.4 A local process posts `say` with no Origin                             | `/api/tools/say` is served only on the user-only socket (stages 3, 5)                                                  |
| 1.5 A local process claims the user's spoken requests                      | `/api/requests/*` only on the socket (stages 3, 5)                                                                     |
| 1.6 A spoofed permission-request hook                                      | `/hooks/*` only on the socket (stages 3, 5)                                                                            |
| 1 (not run) `remoteLink.mint` as a launcher; `session.bind` to any session | Launcher and control roles only on the socket; on TCP only a paired page, as `media` (stages 4, 5)                     |
| 2.2 A squatter on 7331 receives every session's hooks                      | Hooks go only to the socket; the hook script never falls back to TCP (stage 3)                                         |
| 2.3 It answers a permission hook with "allow"                              | Same: the squatter is never asked                                                                                      |
| 2.4 It answers the bar's poll and claim, submitting prompts as the user    | The bar polls and claims only over the socket (stage 3)                                                                |
| 2.5 Call opens the browser on the squatter                                 | The bar decides "running" only from the socket, and opens the page only when the socket's bridge reports it holds 7331 |
| 2 variant: a listener on `[::1]:7331`                                      | D20: `127.0.0.1` only, and nothing we ship opens `localhost`                                                           |
| 4 Approval phrase steered by injected text                                 | No phrase approves anything (stage 7)                                                                                  |
| 8 Bucket writer replaces `index.html` under a live link                    | The link pins the object version (stage 1)                                                                             |
| 8 Link holder opens the link first and takes the call                      | Joining needs the code shown in the chat (stage 6)                                                                     |

## Part 1. Terminal callers: a user-only socket

### The choice

D21 item 1 offers two shapes for non-interactive callers: a credential the mod receives after
showing the code, or a user-only file the bridge writes. This design picks the second, in its
strongest form: **a Unix domain socket in a directory only the user can enter**. Every terminal
caller speaks the same HTTP it speaks today, to the same paths, through the socket instead of TCP.

| Option                                                      | Proves the caller is the user                                     | Proves the bridge to the caller (finding 2)                                                          | Secret on the wire or disk                                                         | Works from bash + curl                 |
| ----------------------------------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | -------------------------------------- |
| A. Socket in a `0700` directory (**chosen**)                | Yes: the OS refuses anyone else                                   | Yes: only the user can create a socket at that path                                                  | None                                                                               | Yes: `curl --unix-socket`              |
| B. Token in a `0600` file, sent as a bearer header over TCP | Yes                                                               | No, unless the bridge also answers a challenge with an HMAC; the caller's token goes to any squatter | A token on disk and in every request                                               | Needs `openssl` for the bridge's proof |
| C. A credential the mod receives after showing the code     | Only after the mod already trusts the bridge it got the code from | No: a squatter hands the mod a fake code and credential                                              | A credential the mod must pass to the CLI and MCP somehow, which is B's file again | No                                     |

C fails on its own terms: before the mod can show a code it must ask the bridge for one, and it
has no way to know it is asking the real bridge. B works, but needs a second mechanism for the
bridge's proof and puts a bearer secret in front of any squatter. A gives mutual authentication
by the operating system with no secret anywhere.

### Why it is equivalent to pairing

The pairing code rests on one claim: "whoever can read this session's chat is the user". The chat
is drawn by a Claude Code process running as the user, in the user's terminal, and its transcript
is stored `0600` in the user's home (checked: `~/.claude/projects/*/*.jsonl` are `-rw-------`). So
"can read the chat" means "is the user's OS account, or root". "Can connect to a socket in
`~/.agentvox/run`, a `0700` directory the user owns" means exactly the same set. The two proofs
admit the same principals.

The code exists for the one caller where that equivalence breaks: **a browser runs as the user but
does not act for the user**. Any site, and any page on another localhost port, runs inside the
user's browser. The code is how a human carries the OS-level proof across into one browser page.
Terminal callers need no such carrying, so asking them for a code would add a step without adding
a principal it excludes.

### Files and permissions

| Path                          | Mode                                     | Created by           | Holds                      |
| ----------------------------- | ---------------------------------------- | -------------------- | -------------------------- |
| `~/.agentvox/`                | `0700` (D20 item 4)                      | the bridge           | config, logs               |
| `~/.agentvox/run/`            | `0700`, owned by the user, not a symlink | the bridge           | sockets of running bridges |
| `~/.agentvox/run/<port>.sock` | created under `umask 077`                | the bridge, at start | nothing: an endpoint       |

No new file holds a secret. Pairing codes and registered public keys live only in the bridge's
memory; device private keys only in the browser.

`<port>` is the TCP port the run's page uses (7331 by default; another port for experiments, per
`live-bridge.md` rule 4), so `VOX_PORT` still selects one bridge for every caller. It is the
already-validated integer, so it cannot change the path's shape.

At start the bridge:

1. creates `~/.agentvox/run` if missing, with `mkdir` mode `0700`;
2. `lstat`s it and refuses to start if it is a symlink, is not owned by the current uid, or grants
   any group or other permission, with: `Agent Vox won't start: ~/.agentvox/run must belong to you
and be private (chmod 700 ~/.agentvox/run).` It never loosens or repairs ownership itself;
3. if `<port>.sock` exists, connects to it: an answer means a bridge is running (`Agent Vox is
already running.`, exit as today); a refused connection means a stale file, which it removes;
4. binds the socket, then the TCP port. If the TCP port is taken it keeps running on the socket,
   records `tcp: "port-in-use"` in its state, and serves no page (see failure modes);
5. on exit removes the socket file.

The directory's protection is what matters. macOS historically does not check a socket file's own
mode on `connect` **[Unverified on current macOS]**; Linux does. The directory's `0700` is checked
on both.

Socket paths are limited to about 104 bytes on macOS and 108 on Linux. A home path long enough to
exceed that makes the bridge refuse to start with the reason. **[Unverified]** whether any real
user hits this; there is no fallback location in this design, since one would need a preference.

### What each terminal caller changes

| Caller                                                | Today                                             | Under this design                                                                                                                                                 |
| ----------------------------------------------------- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plugin hook script (`scripts/bridge-hook.sh`, PR #40) | `curl … http://127.0.0.1:7331/hooks/<name>`       | `curl --unix-socket "$HOME/.agentvox/run/$PORT.sock" … http://127.0.0.1/hooks/<name>`. No socket, or a refused connection: silent exit 0, as with no bridge today |
| Plugin hooks module (`register.tsx`)                  | `$.http.fetch("http://127.0.0.1:7331/…")`         | `$.http.fetch("http://127.0.0.1/…", { socketPath })`; the `curl` fallback adds `--unix-socket`                                                                    |
| `start-bridge.sh`                                     | "running" = anything answers `/api/health` on TCP | "running" = `/api/health` answers on the socket                                                                                                                   |
| `bin/vox say`, `vox doctor`, `vox link`               | `curl` to TCP                                     | `curl --unix-socket`                                                                                                                                              |
| MCP server (`src/mcp/voice-tools.ts`)                 | HTTP to `127.0.0.1:<port>`                        | `node:http` with `socketPath` (the global `fetch` needs an undici dispatcher for this)                                                                            |

The URL host stays `127.0.0.1`, so the router's Host guard needs no special case; socket callers
send no `Origin`, as today. **No caller falls back to TCP.** A fallback would hand finding 2 back
to any squatter, so a missing socket means "Agent Vox isn't running", exactly as a refused TCP
connection means today.

The hooks module gets the home directory from `$.env.get("HOME")`. It cannot check the directory's
owner itself (`$.fs.stat` reports no mode or uid); it relies on the bridge's start-up check and on
other accounts being unable to create anything in the user's home. The hook script and `bin/vox`
can and do check, with `[ -O "$dir" ]`.

`$.http.fetch`'s `socketPath` is documented in the engine's types for 2.1.322. **[Unverified]**:
that it works on 2.1.316 (CI's pinned version), and whether a session with nonessential traffic
disabled refuses it; the `curl` fallback covers the second either way.

### The plugin authenticating the bridge (finding 2)

Reaching the socket is the bridge's proof: no other account can create a listening socket at a
path inside the user's private directory. So:

- the bar trusts a poll answer, a claimed request, a notice (#38) or a `call.place` answer only
  when it came over the socket;
- the hook script returns a `PermissionRequest` decision only from the socket;
- nothing in the plugin reads TCP 7331 for anything. The bar opens the page only after the socket's
  bridge reports `tcp: "listening"` on its port;
- the bar treats a TCP-only bridge (an old version) as not running, and `vox doctor` names it (see
  Migration).

### MCP/CLI parity and the setup choice

Parity holds: `say` and `doctor` keep one schema in `tools.ts`, and both surfaces move to the socket
in the same change, with the same results and exit codes. The setup choice (MCP tools or `vox` via
Bash) is unchanged: neither path needs a token, a new variable or a new permission rule. The
existing permission rule (`Bash(vox say:*)`) should stay that narrow; it must never be widened to
`vox *`, since `vox link` prints a credential.

## Part 2. Pairing a browser to a run

### Minting a code

A code is minted only by an act of the person at Claude Code, never by a browser connecting:

- **Call** or `/vox:voice` when no page in this run is paired (the bar presses `call.place` over the
  socket; its answer carries the code);
- **Pair a page** in the bar, offered whenever an unpaired page is connected or the user wants
  another browser;
- **minting a phone link** (`vox link` or a paired page's link button), which mints a code for that
  link (Part 4).

A code is six decimal digits from a CSPRNG, shown as `482 913`. It is valid for **3 minutes**
(Mike's figure), for **one successful pairing**, and for **5 wrong attempts** across all
connections. Only one laptop code is open at a time: minting another withdraws the previous one.

Because minting is always a user's act, an attacker can only guess while the user has a code open,
and gets at most 5 guesses per code. The chance of guessing one code is 5 in a million, and every
wrong guess is visible to the user (see below).

### Showing it

The code appears **in the Agent Vox bar** of the session that asked, with a countdown, and
disappears when used, withdrawn or expired:

`🔗 Pair the page: type 482 913 · 2:41 · only on the Agent Vox page at 127.0.0.1:7331`

Why the bar and not a transcript line: a bar line goes away when the code is spent, so a stale code
does not sit in scrollback or screenshots; `$.ui.log` text is mirrored into Claude Code's debug log
(noted in #38's spec), and a code should not reach a file at all. The code is never model-visible:
the bar is display only, and the code never enters a spoken request, a `say`, the voice model's
instructions, state, an event-log line or `doctor`'s output (MCP or CLI). Outcomes do leave one dim
transcript line each, without the code: `🔗 A page paired with Agent Vox at 14:02.` and the warnings
below.

The code travels from the bridge to the bar only in the answer to the press that asked for it,
answered on the request (`call.place`, `pairing.offer`), and both join `SECRET_RESULT_COMMANDS` so
no stored transport ever holds a code. State carries only `{ open: true, expiresAt, attemptsLeft }`
so other bars can say "a code is open" and the asking bar can count down. A plugin reload loses the
bar's copy; the user presses **Pair a page** again, which withdraws the old code.

### Entering it on the page

The page asks for the code in a form field and nowhere else:

- No query, fragment, path or GET route carries a code. The page never reads one from `location`.
- The code travels only in a `pair` frame on the surface WebSocket, which only a page on the exact
  bridge origin can open (D20). A hostile site can navigate a tab to the page; it cannot fill in or
  submit the field, and the page it opens is the unpaired one.
- The field is `inputmode="numeric" autocomplete="one-time-code"`, six digits, and submits itself on
  the sixth.
- The page refuses to be framed (`Content-Security-Policy: frame-ancestors 'none'` and
  `X-Frame-Options: DENY` on every page response), so a hostile site cannot overlay the field and
  steer the user's typing or clicks.

### What pairing registers

On first load the page makes its device key, if it has none:
`crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"])`.
The private key is non-extractable; the key pair is stored as a `CryptoKey` in IndexedDB under the
page's origin. The public key is exported as SPKI.

The `pair` frame carries `{ code, publicKey, proof }`, where `proof` is a signature over a
statement binding the run id, the connection's challenge nonce and the code. The bridge checks the
code (constant-time), then the proof against the public key, then registers the public key as a
paired device for this run and marks the connection paired. The device id is the SHA-256 of the
SPKI, base64url.

ECDSA P-256 rather than Ed25519: every browser the page supports implements P-256 in WebCrypto;
Ed25519 arrived later in Safari and Firefox. Node 24 verifies either. A later change could switch.

### Proving itself afterwards

Every surface connection now starts with a challenge:

1. The page opens `/api/surface` and sends `hello` with its device id.
2. The bridge sends `challenge { nonce, run }`.
3. The page signs `{ kind: "agentvox.surface-login", run, nonce, device }` and sends it.
4. If the device is registered in this run, the connection is paired and gets state. Otherwise the
   bridge sends `unpaired { offer }` and the page shows the code form.

So no bearer credential is stored anywhere. Reloads and reconnects within a run are free; any tab
in the same browser profile shares the key and needs no code. A tab whose key the page cannot read
(private window closed and reopened, site data cleared) is a new device and pairs again.

The one exception is leaving: today the page posts `call.hangUp` with `keepalive` as it unloads,
and a signature cannot be awaited during `pagehide`. After login the bridge gives the page a
**leave ticket**: a random value good only for `call.hangUp` of this page's call, only while that
call is up, sent as `Authorization: Bearer` on that one POST. Stolen, it can only hang up a call.

### What an unpaired connection gets

Nothing but the pairing exchange. It is sent no state (not the session's label, directory, call
phase or a permission), no events, no captions; its only accepted frames are `hello`, the login
answer and `pair`; any `command` is refused `unpaired`. At most 8 unpaired connections are kept;
more are closed. An unpaired connection stays open while the user types, and is closed 30 seconds
after any code it could use has gone.

### Expiry, wrong codes and lockout

| Event                            | Page                                                                              | Bar and transcript                                                                                                            |
| -------------------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| No code open                     | "Pair this page: press Call in Claude Code, or Pair a page in its Agent Vox bar." | When an unpaired page is connected: `A page is waiting to pair · Pair a page`                                                 |
| Wrong code                       | "That code didn't match. 4 tries left."                                           | Countdown shows tries left                                                                                                    |
| 5 wrong codes                    | "Too many wrong codes. Press Pair a page in Claude Code for a new one."           | Line: `⚠ 5 wrong pairing codes were tried. If that wasn't you, another program on this computer is trying to join your call.` |
| Expired after 3 minutes          | "That code expired. Press Pair a page in Claude Code for a new one."              | Code line goes; `Pairing code expired` for a few seconds                                                                      |
| Paired                           | The call screen                                                                   | `🔗 A page paired with Agent Vox at 14:02. Not you? Unpair all`                                                               |
| A second device pairs in one run | The call screen                                                                   | The same line, with `This is the 2nd device paired since Agent Vox started.`                                                  |
| Bridge restarted                 | "Agent Vox restarted. Press Pair a page in Claude Code for a new code."           | `A page is waiting to pair · Pair a page`                                                                                     |

There is no time-based lockout beyond the per-code limit: the per-code limit already bounds
guessing, and every new code needs a press. A local attacker can burn every code the user opens by
guessing wrong five times; that is a denial of service, it is loud, and it is listed under "What
remains open".

**Unpair all** (`pairing.revoke`, from the bar over the socket) drops every device registered in
the run and closes their connections, ending a call a paired page holds. It does not touch the
phone's mailbox link; **Cancel link** and **Hang up** already do that.

### What a reconnect, a reload and a restart cost

| Event                                                | Costs the user                                                                                        |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Page socket reconnect (network blip, sleep)          | Nothing: the page signs the new challenge                                                             |
| Page reload, a new tab, the same browser             | Nothing                                                                                               |
| Another browser, a private window, cleared site data | One code                                                                                              |
| Plugin reload, `/clear`, resume                      | Nothing: the bar reaches the socket again. A code it was showing is lost; Pair a page shows a new one |
| Bridge restart                                       | One code on the page. The call ended with the old run, as today. Terminal callers: nothing            |
| Bridge upgrade                                       | As a restart                                                                                          |
| Phone call drop                                      | The rejoin link (no-screen decision 6) is claimed by the same device key: no code (Part 4)            |

### Why pairing lasts for the run, and not longer

A device key could be remembered across runs so the page never asks again. This design does not,
by default, because of what a port squatter can do to a loopback origin (question 2):

- Storage on `http://127.0.0.1:7331` belongs to whoever serves that origin. A squatter that holds
  the port between runs and gets the user's browser to load it (a stale tab reloaded, a bookmark)
  runs its own script on the bridge's origin. A non-extractable key cannot be copied, but it can be
  **used** by any script on its origin.
- Worse, `127.0.0.1` counts as a secure context, so that script can install a **service worker**
  that keeps serving the squatter's page on later loads, even once the real bridge is back.
  **[Unverified]** whether the real bridge's 404 for that worker's script on the browser's update
  check removes it; the safe assumption is that it does not.

Per-run registration does not stop a service worker either. It does limit what a squatter gains
from the storage alone: a registration dies with the run, so a squatter cannot present an old key
to a new run without the user typing a fresh code into a page the squatter controls. The service
worker risk is the same with or without remembering devices, and is listed under "What remains
open" with its options (question 3).

## Part 3. The pinned phone page

D21 item 4 asked for this now, and D26 makes it part of the trust design. It stands alone and is
**stage 1** of the delivery plan.

### Behavior

On each mint the bridge uploads `calls/<id>/index.html` (as today) and reads the `VersionId` S3
returns. It presigns the page's GET **with that version id**, so the link names that exact object
version. A later `PutObject` to the same key makes a new version; the link still fetches the old
one. The documented IAM policy has no delete permissions, so a writer cannot remove the pinned
version either.

Only the page needs pinning. The other objects (offer, answer, status, control, and the decision
slot of Part 5) are sealed with AES-GCM under keys a bucket writer does not hold, so a swapped
object fails to open and is ignored, as today.

### Required bucket settings

- **Versioning enabled** on the bucket.
- **`s3:GetObjectVersion`** on `calls/*` added to the policy: a presigned GET with a version id is
  authorized as `GetObjectVersion`, not `GetObject` **[Unverified against a real bucket]**.
- **A noncurrent-version lifecycle rule** beside the existing one-day expiry
  (`NoncurrentVersionExpiration: { NoncurrentDays: 1 }`, and expiring delete markers), or every
  overwritten status and control object leaves a version behind and the bucket grows without bound
  (principle 9). Status and control objects are rewritten every few seconds during a call, so this
  matters.

### When the bucket is not versioned

S3 then returns no version id (or the literal `null`). Stage 1 **keeps minting**, unpinned, and says
so wherever the link is shown:

- `vox link`: `Warning: this bucket doesn't keep object versions, so anyone who can write to it could
swap the phone page under this link. See docs/phone-link.md, "Pin the phone page".`
- the page's link panel and the bar's link line: a short `Unpinned` mark with the same help;
- `vox doctor`: a warning naming the bucket setting;
- one `mailbox.page-unpinned` event per mint.

That keeps every existing phone-link setup working when stage 1 ships. Whether minting should
**refuse** an unversioned bucket from stage 6 on, when the phone page starts holding a device key,
is question 1.

### What pinning does not cover

The phone's device key lives in IndexedDB under the bucket's origin
(`https://<bucket>.s3.<region>.amazonaws.com`), which every object in the bucket shares. A writer
who uploads a hostile HTML object elsewhere in the bucket and gets the user's phone to open a
presigned link to it can **use** the phone's key from that page. It still cannot join a call
without the link's key and a code, and its signatures bind request ids it can only learn from a
live, sealed mailbox. The documented answer is a dedicated bucket with a single writer (D21 item
4); `docs/phone-link.md` must say that the bucket's write access is part of the phone's trust.

## Part 4. Pairing a phone

### At mint

Minting a link (`vox link` over the socket, or a paired page's link button) also mints a phone code
with the same rules as the laptop's (six digits, 3 minutes, 5 wrong attempts, single success). It
is shown where the link was asked for: in the bar of the session (with the link's existing line) and
on the paired page's link panel, never inside the QR code or the link. `vox link` prints it beside
the link only when its output is a terminal; piped or run by Claude through Bash, it prints the
link and tells the user to read the code from the bar, so the code does not land in a transcript
the model reads.

### On the phone

The phone page reads the link as today, makes or loads its device key, and asks for the code before
it starts the microphone. The sealed offer gains `{ code, publicKey, proof }`, the proof signing
the mailbox id, the attempt and a digest of the SDP offer. The laptop checks the code and the proof
before it calls OpenAI:

- right: it registers the phone's key as a paired device for this link and answers as today;
- wrong: it answers `outcome: { refused: "wrong-code", attemptsLeft }`, and the phone asks again,
  as a new attempt on the same link. After 5 wrong codes, or after 3 minutes, the link's code is
  withdrawn: the phone says "Ask for a new code in Claude Code" and the bar offers **New phone
  code** for the still-open link;
- the link stays single-use: one accepted offer, ever. A wrong code is not an accepted offer.

So the link alone carries no authority (D26). This replaces D21 item 4's laptop confirmation
("phone joining, allow?"): the code is the confirmation, made by the person at the chat, and it
binds the specific phone that typed it. If that confirmation ships first, stage 6 retires it
(question 8).

### Afterwards

Every phone action that matters is signed with the phone's key: the permission decisions of Part 5,
and the offer of a rejoin link (no-screen decision 6), which the bridge accepts only from the device
key that joined the call. That gives the rejoin link no authority of its own, and makes a drop
recoverable without a code, which matters most away from the screen. The phone's control object
(mute, hang-up, and the new stop) is signed too. Those grant nothing, but today anyone holding the
link key can write a control object, so a leaked link could still hang up the user's call or stop
Claude's work; with the key already on the phone, signing them costs one signature per change and
leaves a link holder nothing to write that the bridge will act on.

Lasting phone trust across links (D21 item 4's "later: pairing for trust") is not designed here. It
would be a device registry in `~/.agentvox` that lets a known key skip the code on a new link, with
a list and revoke surface. The key format and the signed-offer step above are what it would build
on (question 6).

## Part 5. Signed approvals

### When the bridge holds a permission request for a tap

As today, only while a call is up on the bound session. Then every paired device of the run that is
connected (the page or phone holding the call, and any other paired laptop page) shows the request,
and the hold lasts the existing 60 seconds inside the hook's 70-second timeout. Outside a call
nothing is held: Claude Code's own dialog asks, as today (question 9).

The bar gains **Answer in the terminal** while a request is held. It releases the hold at once to
Claude Code's own dialog. It approves nothing; it saves someone at the desk from waiting 60 seconds.

### The tap screen: the true command

The bridge sends paired devices the request as the hook payload has it, not as anyone describes it:

```text
permission: {
  id, run, nonce, expiresAt,
  session: { label, cwd },          // from the binding, not from Claude
  tool: "<tool_name>",              // from the payload
  input: <tool_input, verbatim>,    // from the payload, size-bounded
  inputDigest,                      // SHA-256 of the canonical (tool, input)
  shownInFull: boolean
}
```

The page and phone render `input` with per-tool views, every one built with `textContent`:

| Tool                    | Shown                                                                         |
| ----------------------- | ----------------------------------------------------------------------------- |
| `Bash`                  | the full `command`, monospaced, wrapped, never cut; the working directory     |
| `Edit`, `MultiEdit`     | the file path, then each `old_string` → `new_string` as a removed/added block |
| `Write`                 | the file path and the whole content                                           |
| `NotebookEdit`          | the notebook path, cell and new source                                        |
| `WebFetch`, `WebSearch` | the full URL or query                                                         |
| MCP tools (`mcp__s__t`) | server and tool name, then every argument, pretty-printed JSON                |
| Anything else           | the tool name and the whole input as pretty-printed JSON                      |

Rules that keep the screen honest:

- **Nothing from Claude's or the voice model's wording.** The heading is the bridge's own one-line
  summary (`describeToolRequest`), built from the payload. Fields that are only Claude's commentary
  on the call (Bash's `description`) are not shown; fields the tool acts on are always shown.
- **Hidden characters are made visible.** Control characters, bidirectional overrides and
  zero-width characters are drawn as visible escapes (`␛`, `⟨U+202E⟩`), so a command cannot show one
  thing and run another.
- **The page signs what it shows.** The page computes `inputDigest` itself from the `input` it
  rendered, with the same canonical form as the bridge (one function in `@agtvox/contracts`), and
  signs that. The bridge compares it with its own digest of the payload. A display that drifted from
  the payload, for any reason, fails verification instead of being approved.
- **Too large to show in full means no Approve.** Above a display limit (64 KiB of input), the
  screen shows what fits, says `Shown in part: 64 KB of 310 KB`, and offers only **Deny** and
  **Answer in the terminal** (question 4).
- **One request at a time.** A second request while one is held is released to the terminal, as
  today.
- **No "always allow".** A tap approves this call once. Changing permission rules stays in Claude
  Code.

### The decision statement

The page or phone signs, with its device key, the UTF-8 bytes of this canonical JSON (keys sorted,
no whitespace, built by the shared function):

```json
{
  "decision": "allow",
  "device": "<device id>",
  "expiresAt": 1762700000000,
  "inputDigest": "<base64url>",
  "kind": "agentvox.permission-decision",
  "nonce": "<base64url, per request>",
  "request": "<request id>",
  "run": "<run id>",
  "session": "<bound session id>",
  "tool": "Bash",
  "v": 1
}
```

`decision` is `allow` or `deny`. The bridge accepts a decision only if all of these hold, and
answers the held hook with it:

1. the signature verifies under a device key registered **in this run** and not revoked;
2. it arrived on that device's own paired connection (the page's socket, or the phone's mailbox);
3. `run`, `request`, `nonce`, `session`, `tool` and `inputDigest` equal the held request's;
4. the request is still held and `expiresAt` has not passed on the bridge's clock;
5. no decision has been accepted for this request yet: the first valid one wins, later ones are
   acknowledged and ignored.

That binds each tap to one request: it cannot be replayed (single acceptance, a per-request nonce,
a run id), moved to another request (id, tool, digest), carried to another session or run, or used
after the hold. A refused decision tells the device why (`expired`, `already-decided`,
`not-this-request`) and the screen says so.

### How decisions travel

- **Laptop page:** a `permission.decide` command with `{ statement, signature }` on its paired
  socket. Its role, `media`, gains that command; it is answered on the connection.
- **Phone:** a new sealed slot, `calls/<id>/decision` (a presigned PUT, AAD `"<id>/decision"`),
  written with the same two fields. It is its own slot because a decision is not part of the phone's
  desired state, and `control` is documented as "a statement of facts, never a command". The bridge
  reads it every second **only while a request is held**, so an idle call adds no requests
  (principle 9); the phone learns the pending request from the sealed status object, which now
  carries `permission` for the `remote-media` role.

A phone tap reaches the bridge in about 1 to 4 seconds (one PUT, plus up to a one-second read);
the laptop page's is immediate.

### Deny by tap

**Deny** signs a `deny` statement the same way and answers Claude Code with
`The user denied this on their phone.` (or `page`). Denials are signed too: an unsigned deny would
let anyone who can reach the device's channel cancel the user's work.

### What the voice model does

It describes and directs, and decides nothing. When a request is held its instructions append says
what is asked (from the bridge's summary, not Claude's wording) and where to tap: "Claude wants to
run pnpm test. Approve or deny it on your phone." After the tap it plays the decision back in a few
words ("Approved on your phone."), which is the consequence-graded playback of D15 for a permitted
tool use; the tap screen itself showed what will run before the act. If the user says "yes", it
answers "Tap Approve on your screen; I can't approve by voice."

### Stop and hang-up

Both grant nothing (stop interrupts Claude; hang-up ends the call), so a press is enough and no
signature is needed. The page and phone gain a **Stop Claude** button beside **Hang up**, sent as a
command on the paired connection (the phone's in its control object). Both **keep their spoken
triggers**: away from a screen, "stop" by voice is the fastest safety valve there is, and the worst
an injected phrase can do with them is end work or a call. D20 item 7's refusal of `say` text that
contains a trigger phrase stays for exactly that reason. The mode-switch phrases of the no-screen
design are unchanged.

## What this changes in settled guidance

### `AGENTS.md` invariants

- **Consent** today: "Consent comes only from the voice model's trigger phrases. The user's raw
  speech is never parsed to approve a permission, stop Claude or hang up." Proposed: **"Consent
  comes only from a signed tap on a paired device, bound to the exact request. Nothing spoken
  approves or denies: the voice model's phrases can only stop Claude, hang up or switch mode, and
  the user's raw speech is still never parsed for any of them."**
- **Loopback only** today: "The bridge listens on `127.0.0.1` …". Proposed: **"The bridge listens on
  `127.0.0.1` for the page only, and on a socket in the user's private `~/.agentvox/run` for every
  other caller. An unpaired page can do nothing. Remote access goes only through the sealed S3
  mailbox."**
- **The bridge never blocks Claude Code** holds: a missing socket fails at once, and a held request
  still falls through within the hook's timeout.
- **MCP and CLI parity** and **the setup choice** hold, as above.

### The no-screen design

- **Choice 4** ("keep today's spoken consent for now; the codeword and the trigger phrases stay")
  is superseded by tap approval. Section 4's "Knowing what you are approving" is answered by the tap
  screen rather than a longer spoken description, and its "Speech that is not a decision" concern
  goes away for approvals: background speech can no longer approve anything.
- **Choice 3** (unanswered requests go to the terminal dialog in both modes) holds unchanged, and is
  what "no paired device in reach" means: the hold expires and the terminal asks.
- **The gaps table** gains a row: pairing needs a screen once per run.
- **Decision 6** (rejoin link) is strengthened: the rejoin offer is signed by the device that joined.

### The codeword machinery

The interim hardening in flight (D20 item 7, D21 item 3, D23; the `sec-consent` work) still ships
first and protects spoken consent until it is retired. Its retirement path:

| Piece                                                                                    | After stage 7                                                           |
| ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Approve and deny phrases, codewords (`codewords.ts`), the codeword's instructions append | Deleted in stage 7, with their tests                                    |
| "Approval counts only after user speech" (D20 item 7)                                    | Deleted with the approve phrase: nothing left to gate                   |
| Hold `say` while a request is pending (D21 item 3)                                       | **Kept**: it stops injected `say` text from talking the user into a tap |
| Refuse `say` containing a trigger phrase (D20 item 7)                                    | **Kept** for stop and hang-up                                           |
| Only the main session may speak (D23)                                                    | Kept, unaffected                                                        |
| Bounded, sanitized tool name in the instructions append                                  | Kept: the voice model still describes the request                       |

The verbatim spoken question and approval read-back floated by voice are not built (D24).

## What remains open

Honest about what a design on a single OS account cannot do.

**Anything running as the user can do everything the user can.** It can open the socket and act as
any terminal caller, read the user's browser profile, type into the terminal, and drive a paired
browser. That includes Claude itself: in a session with permissive Bash rules or bypass mode, a
prompt-injected Claude can reach the socket, and it can use browser automation (Claude in Chrome) to
tap Approve on a paired page. Agent Vox cannot defend against its user's own processes; Claude
Code's permission rules are the control there. A browser extension with access to all sites is in
the same position for the page.

**Other accounts and containers can still:**

- **Squat TCP 7331 while no bridge runs.** They receive nothing from the plugin or the CLI, but the
  bridge then cannot serve its page (`port-in-use`), so the user cannot call until it is freed: a
  denial of service.
- **Poison the page's origin** if they hold the port while the user's browser loads it (a stale tab
  reloaded, a bookmark): their script runs on `http://127.0.0.1:7331`, can use the stored device key,
  and can install a service worker that keeps serving their page after the real bridge returns. A
  user who then types a fresh code into that page has paired the attacker's script. The
  preconditions are narrow (the port held between runs, and the user loading the page outside the
  bar's own Call), and the bar never opens the page unless the socket's bridge holds the port. The
  options that would close it change setup or friction, so they are question 3.
- **Phish the code** with a page on another localhost port that imitates the pairing form. The bar's
  line says to type it only on the page at `127.0.0.1:7331`, and every successful pairing is
  announced in the chat with **Unpair all**.
- **Burn codes** by guessing wrong five times while a code is open. Loud, and a denial of service
  only.
- **Hold more than 8 unpaired connections**, delaying a real page's pairing until they close.

**Bucket writers** can still serve hostile HTML at another key on the bucket's origin and use the
phone's key from it if the phone opens that link (Part 3). **Link holders** can still read the
sealed status (the call's state and a held request's command) for the link's life; they can no
longer join, decide, mute, hang up or stop.

**Untouched by this design:** finding 4's influence on what the voice model _says_ (it can still be
steered to describe a request misleadingly; the tap screen shows the truth), physical voice
injection into the microphone (it can stop or hang up, no longer approve), and Windows, where Unix
sockets, `curl --unix-socket` and `$.http.fetch`'s `socketPath` are **[Unverified]** (question 7).

## Wire changes

### Listeners and routes

| Route                                        | TCP `127.0.0.1:<port>` (from stage 5)                                                   | Socket `~/.agentvox/run/<port>.sock`           |
| -------------------------------------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `GET /`, page assets                         | Yes, with `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `Cache-Control: no-store`  | No                                             |
| `GET /api/health`                            | Yes: `{ version, run }` only, so `vox doctor` can tell a foreign listener from this run | Yes                                            |
| `/api/surface` (WebSocket)                   | Yes: challenge, then pairing or login; unpaired connections get nothing else            | Yes, for terminal surfaces (`vox watch` later) |
| `POST /api/surface/commands`                 | Only with a leave ticket, only `call.hangUp`                                            | Yes, as today                                  |
| `GET /api/surface/snapshot`                  | No (404)                                                                                | Yes                                            |
| `/hooks/*`                                   | No (404)                                                                                | Yes                                            |
| `/api/tools/*`                               | No (404)                                                                                | Yes                                            |
| `/api/requests/*`                            | No (404)                                                                                | Yes                                            |
| `GET /api/surface/say-notice` (#38, if kept) | No (404)                                                                                | Yes                                            |

The router gains a listener-scoped route table (`Router.on(…, { listeners })`), so each concern
keeps its namespace and a route cannot appear on TCP by omission. Hook endpoints keep their
semantics and their "never answer with an error" policy on the socket. Removed TCP routes answer
404 with `{ "error": "This Agent Vox takes terminal callers on its local socket; update the vox plugin." }`
so an old plugin's request fails visibly in `vox doctor`.

### `@agtvox/contracts`

- `SURFACE_PROTOCOL` becomes `2`. Envelopes, as strict zod schemas:
  - surface → bridge: `hello { protocol: 2, surface, device? }`, `login { signature }`,
    `pair { code, publicKey, proof }`;
  - bridge → surface: `challenge { run, nonce }`, `paired { device, leaveTicket }`,
    `unpaired { offer: { open, expiresAt?, attemptsLeft? } }`,
    `pairRefused { reason: "wrong-code" | "expired" | "no-code" | "withdrawn", attemptsLeft }`.
- Commands: `pairing.offer` (control; answer `{ code, expiresAt }`), `pairing.revoke` (control),
  `permission.decide` (media; args `{ statement, signature }`), `agent.stop` (media, remote-media,
  control). `call.place`'s answer gains an optional `pairing: { code, expiresAt }`. `pairing.offer`
  and `call.place` join `SECRET_RESULT_COMMANDS`.
- State: `pairing: { open, expiresAt?, attemptsLeft?, devices: number }` for control and launcher;
  `tcp: "listening" | "port-in-use"`; `permission` widened to the tap-screen record above, for
  media and remote-media only, and only on paired connections. The control role keeps today's
  one-line summary.
- Shared functions: `canonicalJson`, `permissionInputDigest`, `decisionStatement`,
  `surfaceLoginStatement`, `bridgeSocketPath(home, port)`.
- Mailbox (link version 4): the offer gains `{ code, publicKey, proof }`; the answer gains
  `refused: "wrong-code"`; the phone's routes gain `decision`; the phone's control object gains
  `stop` and is carried as `{ statement, signature }` under the phone's device key, the statement
  binding the mailbox id and `seq`.

### Events

`pairing.offered`, `pairing.succeeded` (device id), `pairing.refused` (reason, attempts left),
`pairing.withdrawn`, `pairing.revoked`, `permission.decided` (device id, decision, digest),
`permission.decision-refused` (reason), `mailbox.page-unpinned`. None carries a code, a signature,
a leave ticket or a nonce; the sink's redaction gains their shapes as a backstop.

### New files

`~/.agentvox/run/` and its sockets, above. In the browser: one IndexedDB database
`agentvox-device` per origin (laptop page; bucket origin on the phone), holding one key pair. No
other file, setting or environment variable.

## Failure modes and what the user is told

| What happened                                   | Where                         | Message                                                                                                 |
| ----------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------- |
| `~/.agentvox/run` not private or not the user's | bar, log                      | `Agent Vox won't start: ~/.agentvox/run must belong to you and be private (chmod 700 ~/.agentvox/run).` |
| Socket path too long                            | bar, log                      | `Agent Vox won't start: the socket path in your home folder is too long for this system.`               |
| Port taken by another program                   | bar, doctor                   | `Port 7331 is in use by another program, so the call page can't open. Close it, then press Call.`       |
| An older bridge holds the port, with no socket  | bar, doctor                   | `An older Agent Vox is running and this plugin can't reach it. Restart it to update.`                   |
| New bridge, old plugin                          | doctor                        | the 404 body above                                                                                      |
| Code wrong, expired, burned, bridge restarted   | page, bar                     | the pairing table                                                                                       |
| Device key cannot be made (storage blocked)     | page                          | `This browser won't let the page keep a key, so it can't pair. Try a normal window.`                    |
| Decision expired or already decided             | page, phone                   | `Too late: this request already went to the terminal.` / `Already answered.`                            |
| Request too large to show                       | page, phone                   | `Shown in part. To approve, answer in the terminal.`                                                    |
| Unversioned bucket                              | `vox link`, page, bar, doctor | the warning in Part 3                                                                                   |

## Migration

- **One release per stage, server and plugin together.** Both carry minor changesets (0.x). The
  release notes say: after updating, restart Agent Vox; the page asks for a code once; phone links
  ask for a code from stage 6; spoken approvals stop working from stage 7.
- **Mixed versions fail closed and say so.** A new plugin finds no socket on an old bridge and
  treats it as not running; `vox doctor` reads the old bridge's TCP health and names it. Stage 3's
  `start-bridge.sh` must not start a second bridge while TCP 7331 answers an old one; it reports the
  older version instead. An old plugin against a new bridge gets 404s from stage 5. Nothing is
  stopped or restarted automatically (`live-bridge.md`).
- **Pages:** a cached protocol-1 page is closed `4001`; the page already tells the user to reload.
- **Phone links:** links minted before stage 6 are version 3 and fail closed on a stage-6 phone page
  (and vice versa), as unknown link versions already do. Links are short-lived, so nothing persists.
- **Docs and rules move with each stage:** `live-bridge.md`'s read-only check becomes
  `curl -s --unix-socket ~/.agentvox/run/7331.sock 'http://127.0.0.1/api/surface/snapshot?host=cli&role=launcher&surfaceId=diagnostic'`,
  and "only a refused connection means no bridge" becomes "no socket, or a refused one, and nothing
  on TCP 7331"; the `run-agentvox-locally` skill, `README.md`, `docs/phone-link.md` (versioning,
  `GetObjectVersion`, the noncurrent-version rule, "the link is a credential", the dedicated
  bucket), `AGENTS.md`, and the no-screen design's choice 4.

## Delivery

Small PRs in order. Each ships alone and leaves the product working; the security closure lands at
the stage named.

1. **Pin the phone page.** `mailbox/mailbox.ts` and `mailbox/s3-store.ts`: read `VersionId` from the
   page upload and presign the GET with it; the unversioned warning everywhere the link is shown;
   `vox doctor`'s check; `docs/phone-link.md` (versioning, `GetObjectVersion`, the noncurrent-version
   lifecycle rule, "the link is a credential"). No contract, page or plugin change: the phone page
   is unchanged, only its URL gains a version. **Closes finding 8's page swap for versioned buckets.**
   Can ship before or alongside anything else.
2. **The bridge listens on its socket too.** The private directory, the start-up checks, stale-socket
   handling, both listeners on one router, `doctor` reporting both. All routes still on TCP. No
   user-visible change except the new start-up refusals.
3. **Terminal callers move to the socket, with no TCP fallback.** `bridge-hook.sh` (after #40),
   `register.tsx`'s `fetchBridge` and `curl` fallback, `start-bridge.sh`, `bin/vox`, the MCP server,
   `vox link`, `vox doctor`, the mixed-version messages. **Closes finding 2.** Needs stage 2 in the
   same or an earlier release.
4. **Laptop page pairing and device key.** Protocol 2, challenge and login, the code in the bar,
   `pairing.offer` and `pairing.revoke`, the page's code form and IndexedDB key, the leave ticket,
   frame refusal, unpaired connections get nothing. **Closes finding 1's browser path.**
5. **TCP serves the page only.** The listener-scoped route table removes every terminal route from
   TCP. **Closes finding 1.** Updates the Loopback invariant.
6. **Phone pairing.** Link version 4, the phone code at mint, the phone's code form and key, signed
   offers and control objects, wrong-code retries, signed rejoin offers when decision 6 is built. Retires the interim
   "phone joining, allow?" confirmation if it shipped. **Closes finding 8's link-holder path.**
7. **Signed tap approvals.** The tap screen and its renderers, `permission.decide`, the phone's
   decision slot and status `permission`, the hold policy and **Answer in the terminal**,
   **Stop Claude** buttons, the voice instructions, deletion of codewords and approve and deny
   phrases, the Consent invariant and the no-screen design's choice 4. **Closes finding 4 for
   approvals.** Needs stages 4 and 6: before 6, a phone call would have no way to approve.

Stage 7 is the only one that removes something users can do today (approve by voice). Stages 4 and
6 add a step (a code). Stages 1, 2, 3 and 5 change nothing users do, except failure messages.

## Test plan

Spec-first, per `.claude/rules/testing.md`: expected values come from this document, not from the
implementation.

**Integration, through the real router** (`test/http/helpers.ts` gains a socket listener in a
private temporary directory):

- every terminal route answers on the socket, and from stage 5 answers 404 with the stated body on
  TCP; the page and `/api/surface` answer on TCP;
- start-up refuses a directory that is a symlink, another uid's, or `0755`; removes a stale socket;
  refuses when a live bridge answers on it; reports `port-in-use` when TCP is taken;
- an unpaired WebSocket receives `challenge` and `unpaired` and nothing else (no state, events or
  captions over a full state change), and every command it sends is refused `unpaired`;
- pairing: right code pairs; wrong code decrements to 0 and withdraws; expiry at 3:00 with fake
  timers; one success spends the code; a second `pairing.offer` withdraws the first; 8 unpaired
  connections cap; login with a key from another run fails; a reconnect signs and gets state;
  `pairing.revoke` drops devices and closes their connections;
- the code never appears in a state frame, an event-log line (captured sink), a stored poll answer,
  or `doctor`'s output on either surface;
- decisions: a valid allow and a valid deny answer the held hook; each of the five acceptance rules
  is tested with one field wrong (another request id, another digest, another run, expired, second
  decision, unregistered key, right key on another connection); a digest computed from a display
  that differs from the payload is refused;
- **finding 1 regression**, from the review's PoC: a page with the bridge's exact origin but no
  pairing cannot read the session, start a call, mint a link, claim a request or approve; `say`,
  claims and hooks over TCP are 404;
- **finding 2 regression:** a fake listener on a TCP port; the hook script, `vox say`, the MCP
  `say`, `vox doctor` and the bar's poll are run against it with no socket present, and the
  listener records zero requests while each caller reports "not running" (silently, for the hook).

**Mailbox** (fake S3 store): stage 1 presigns the page GET with the version id the put returned, and
warns when none; stage 6's wrong-code answers, retry on the same link, single acceptance, signed
offer verification, and a decision slot read only while a request is held.

**UAT** (`test/cli/vox.test.ts`, the real script against a bridge on a private socket via
`VOX_PORT`): `vox say` and `vox doctor` succeed over the socket; with no socket they print the
not-running result and exit codes unchanged; with only a TCP listener present they never contact it;
`vox link` prints the code only on a TTY.

**Plugin engine** (`claude plugin test`): the bar shows the code from `call.place`'s and
`pairing.offer`'s answers with its countdown, hides it when spent or expired, never writes it with
`$.ui.log`, and appends nothing model-visible (with a mutation that injects the code into a
model-visible row, which must fail the check); fetches carry `socketPath`; the `curl` fallback's
argv carries `--unix-socket`; the warnings and **Answer in the terminal** draw on terminal and
desktop.

**Page** (structural tests on `public/` and unit tests on `src/web/`): the code field's attributes;
no code read from `location`; frame refusal headers; the key is generated non-extractable; the
per-tool renderers show the whole command and make control, bidi and zero-width characters visible;
the page's digest equals the contracts' digest for the same payload; Approve is absent when
`shownInFull` is false.

**Not provable in CI, stated in each PR:** a real browser's IndexedDB key survival and service
worker behavior, `$.http.fetch` `socketPath` on CI's pinned engine, a real versioned bucket and its
IAM action, iOS Safari's storage eviction of the phone key, and Windows.

## Principles and tensions

**Principle 1, no-screen calls.** Two costs, stated plainly:

- **Pairing needs a screen once per run.** Codes are read from the chat. A no-screen call still
  starts at the laptop today (Call, or minting a link), so the code fits where the user already is.
  What it costs is recovery: if the bridge restarts while the user is away, the laptop page cannot
  rejoin until they are back. A phone drop within the rejoin window costs no code.
- **Approvals become glance and tap.** A user walking with the phone in a pocket must take it out,
  read the request and tap; with only a laptop page and a headset in the kitchen, they must walk to
  the laptop, or let the request fall through to the terminal and stall. Hands-free approval is gone.

Against that, the safety gain is large. An approval no longer depends on a voice model resisting
injected text (finding 4), on nobody else in the room speaking, on a television not saying "yes",
or on the user hearing a half-described command correctly. The user sees the actual command, and
the bridge can prove which device approved which input. This design recommends accepting the cost,
as D24 directs.

**Principle 10, two minutes to a first call.** One more step: type six digits, once. Nothing to
configure, no file to make, no token to copy. Perhaps 10 to 15 seconds. The phone link adds the same
step. A versioned bucket adds two settings for people who use the phone link, which is already an
optional, documented setup.

**Principle 7, a secure path always available.** This is that path, and it is the default and only
path. No option here trades it away. Question 2 and question 3 would each add a convenience with a
stated cost.

**Principle 5, conservative defaults.** Pairing per run, a code per phone link, no remembered
devices, no Approve for a request shown only in part.

**Principle 4, trust what you are told.** The tap screen shows the payload, not anyone's summary of
it, and every pairing is announced in the chat. The voice model is told it cannot approve, so it
says so instead of pretending.

**Principle 6, deliberate surface.** New: a code field, **Pair a page**, **Unpair all**, **Answer
in the terminal**, **Stop Claude**, three socket-transport changes and a protocol bump. No new
setting, no new `vox` subcommand, no new MCP tool.

**Principle 9, nothing wasted.** The phone's decision slot is read only while a request is held.
Versioned objects need the noncurrent-version rule, or storage grows.

**Principle 11, a tight security core.** Pairing, device keys and decision verification belong in
one bridge module (`bridge/trust.ts` or similar) with the shared statement functions in contracts,
and nothing else verifies signatures.

**Invariants.** MCP/CLI parity and the setup choice are unaffected. The Consent and Loopback
invariants change as written above; those changes are the maintainer's.

## Reading this as an attacker

A pass over this spec looking for ways in, with what it added:

- **Framing the page to steer the code field or clicks:** added frame refusal headers.
- **A cached or stale page:** added `Cache-Control: no-store`, and protocol 2 closes old pages.
- **Racing codes into existence from a browser:** only presses at Claude Code mint codes.
- **The code reaching a file:** the bar line instead of `$.ui.log`; `vox link` prints it only to a
  TTY; codes kept out of state, events and `doctor`.
- **Claude seeing the code:** kept out of the transcript, the envelope and every tool result; the
  permission rule must stay `Bash(vox say:*)`.
- **A stolen browser credential:** there is none to steal; the page proves itself by signing, and a
  key cannot be copied out. The leave ticket can only hang up.
- **Squatter storage and service workers:** named, with question 3, rather than claimed solved.
- **Approving something other than what was shown:** the page signs its own digest of what it
  rendered, and the bridge checks it against the payload; hidden characters are drawn.
- **Approving a huge input nobody read:** no Approve when shown in part.
- **Claude's wording on the tap screen:** Bash's `description` is left out.
- **Replaying or moving a tap:** run, request, nonce, session, tool, digest, expiry and single
  acceptance.
- **A rejoin link as a free credential:** it is accepted only with a signature from the device that
  joined.
- **A leaked link holder writing the phone's control object** to hang up or stop work: control
  objects are signed by the phone's key.
- **Guessing two codes at once** (a laptop code and a phone code open together): each code has its
  own 5 attempts, so the bound is 10 guesses while both are open, still loud.
- **Logging in with someone else's device id:** the id is only a lookup; login needs a signature
  over a fresh nonce, which only the key can make.
- **A writer swapping the phone page:** version pin; the residual of another object on the same
  origin is named.
- **Unversioned buckets silently losing the pin:** a warning everywhere, and question 1.
- **A deny forged to cancel work:** denials are signed too.
- **The socket's own permissions on macOS:** the design relies on the directory, not the file.
- **Symlink games on `~/.agentvox/run`:** `lstat`, owner and mode checks, refuse rather than repair.
- **Unpaired connection floods:** a cap of 8, and closing idle ones.

## Questions for Mike

Each changes what a user can do or what they risk; none is settled here.

1. **An unversioned bucket.** (a) Stage 1 mints unpinned with a warning; from stage 6 minting
   refuses until versioning is on. _Existing phone-link users keep working now and must change one
   bucket setting before stage 6._ (b) Refuse from stage 1. _Safest now; phone links stop working
   for anyone without versioning the day stage 1 ships._ (c) Always allow unpinned with a warning.
   _No breakage ever; a bucket writer can swap the page for those users indefinitely._
   Recommendation: (a).
2. **How long a laptop pairing lasts.** (a) For the bridge run, in this browser. _One code after
   every bridge restart or upgrade._ (b) Remember the device across runs. _No code after restarts;
   a port squatter who loads the origin between runs can use the key, so on a shared machine a
   poisoned page could pair without a code._ (c) Per tab. _A code whenever a tab is closed and
   reopened._ Recommendation: (a).
3. **Port squatting and origin poisoning.** (a) Accept the residual, documented. _No new cost; on
   a shared machine the narrow attack stays._ (b) A random port per run. _A new origin each run, so
   a poisoned origin is never reused; the browser asks for the microphone on every run._ (c) Let
   the OS hold the port (launchd on macOS, a systemd user socket on Linux) and start the bridge on
   demand. _Closes squatting entirely; adds an install step and a background agent._
   Recommendation: (a) now, (c) considered for the "someone else can use it" milestone.
4. **A request too large to show in full.** (a) No Approve; Deny or answer in the terminal.
   _Large writes stall to the terminal on no-screen calls._ (b) Approve with "shown in part".
   _Hands-free for large writes; approves what was not read._ Recommendation: (a).
5. **Spoken stop and hang-up.** (a) Keep them, with buttons added. _Injected text can still end work
   or a call; away from the screen, stop stays one word._ (b) Press only. _No spoken off switch on
   a no-screen call._ Recommendation: (a).
6. **Lasting phone trust ("pairing for trust").** (a) Defer: each link needs a code; a rejoin within
   the window needs none. _A code per new phone call._ (b) Design a device registry next, so a known
   phone skips the code on new links. _Faster phone calls; adds a list and revoke surface and a
   long-lived key the bucket's origin can use._ Recommendation: (a), with (b) as its own design.
7. **Windows.** (a) The secure path covers macOS and Linux; Windows stays untested and is said to
   be. _No change for Windows users, who are untested today._ (b) A TCP token fallback on Windows.
   _Windows works sooner; a second mechanism with finding 2's squatter weakness._ Recommendation:
   (a).
8. **D21 item 4's "phone joining, allow?" confirmation.** (a) Skip it and go straight to phone
   codes (stage 6). _Link holders can take a call until stage 6 ships._ (b) Build it now and retire
   it at stage 6. _Closes the leaked-link path sooner; the confirmation is built and then removed._
   Recommendation: (b) if stage 6 is more than one release away, otherwise (a).
9. **Approvals outside a call.** (a) Only during a call; otherwise Claude Code's own dialog, as
   today. _A paired page open at the desk is not an approval surface between calls._ (b) Whenever a
   paired device is connected. _Approve from the phone without a call; the bridge then holds every
   permission for up to 60 seconds in every bound session, even at the desk._ Recommendation: (a).
