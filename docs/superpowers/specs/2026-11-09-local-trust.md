# Local trust: pairing, device keys and signed approvals

Status: **a design, partly approved.** Each stage is built only when it is approved and scheduled.

| Stages  | What                                                                                                 | Status                                                                                                                                                                                                               |
| ------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1, 2, 3 | The pinned phone page; the bridge's private socket; terminal callers moved onto it                   | **Approved, being built.** This document does not redesign them; it records only the corrections below (Windows unsupported, no compatibility shims, the unversioned bucket)                                         |
| 6, 7    | Phone pairing; remembered phones                                                                     | **Wait for approval.** Remembered phones (Part 5, stage 7) is **urgent**: a code on every phone call is meant to be brief. Stages 6 and 7 need only stages 1 to 3, so they can be approved together, before the rest |
| 4, 5, 8 | Laptop page pairing with the lingering-tab defences; TCP serving only the page; signed tap approvals | **Wait for approval**                                                                                                                                                                                                |

Scope: one trust design for everything that talks to the bridge. Terminal callers prove they are the
user through a private socket. A browser page proves it with a per-run pairing code shown in Claude
Code. A phone joins with a typed code, or without one once the user has chosen to remember it. The
phone page is pinned to the version the bridge uploaded. Permissions are approved by a signed tap on
a paired device, never by voice, and the tap screen shows the true command, in full, on the phone
too. A username and password were weighed and not taken. Screen observation is out of scope, and
every secret a screen shows dies within minutes.

It answers findings 1 and 2 of the 2026-11-09 security review, finding 4 for approvals, and the
page-swap and leaked-link halves of finding 8. The review's other findings are fixed elsewhere; this
design assumes those fixes, in particular **exact-origin checks and `127.0.0.1` as the only host
(#39)**, `0700`/`0600` permissions on `~/.agentvox`, a validated `VOX_PORT` (#42), silent command
hooks (#40), a phone call's status and control bound to the phone that joined (#52), and the reply
token that limits spoken replies to the call's main agent (#55).

There is one user today. Releases therefore break cleanly: no compatibility shims, no staged
migration, and no effort spent keeping an older plugin or bridge working. Each release's changelog
says what changed and what to restart. That does not relax security or the honesty of any message.

Paths are relative to the server package unless they say otherwise. **[Unverified]** marks a
claim about a platform, browser or host that was reasoned from documentation or code, not tried.
**[Tried]** marks one that was run, with where.

## The behavior, in one page

What a user sees once every stage has shipped:

1. **A URL is disposable.** Opening `http://127.0.0.1:7331/` in any browser, the user's own
   included, gives a page that shows nothing about the session and can do nothing: no state, no
   call, no link, no approvals. It says "Pair this page: type the code shown in Claude Code."
2. **Pairing is one code per bridge run, while the page is in use.** When the user presses Call (or
   runs `/vox:voice`) and no page in this browser is paired to the running bridge, the Agent Vox bar
   in Claude Code shows `Pair the page: 482 913 · 2:58`. The user types the six digits into the
   page, which brings up a numeric keypad on a phone. The page makes a key pair that never leaves
   the browser, registers its public half with the code, and from then on proves itself by signing.
   Reloads and reconnects need no new code until the bridge restarts, or until 15 minutes pass with
   no call (the idle pause).
3. **One tab carries a call.** When a page pairs, and when a call starts, every other Agent Vox tab
   in that browser is closed for Agent Vox without a prompt, and the bridge admits no other page
   connection until the call ends unless it is paired with a fresh code.
4. **A phone link joins one phone, with a typed code or none.** Minting a link shows the QR code
   and, beside it and in the bar, a six-digit phone code; the phone page asks for it before the call
   starts. A link that leaks without the screen (a clipboard manager, a pasted message) is worth
   nothing without the code. Once a phone has joined, the call belongs to that phone's key: nobody
   else holding the link can follow or steer it. A phone the user chose to **remember** joins later
   links without the code, until it is forgotten in the Phones list or goes 30 days unused.
5. **The phone page is pinned.** The link fetches the exact object version the bridge uploaded, so
   anyone with write access to the bucket cannot swap the page under a live link.
6. **Permissions are approved by a tap, never by voice.** During a call, a permission request
   appears on the page or phone holding the call with the real command, taken from Claude Code's
   hook payload: its start and size first, the whole of it one tap away, full screen. Approve and
   Deny each sign that exact request. The voice model says what is being asked and where to tap;
   nothing it says, and nothing the user says, approves or denies. With no tap before the hold ends,
   the request falls through to Claude Code's own terminal dialog, as unanswered requests already do.
7. **Stop and hang-up work by press and by voice.** They grant nothing, so they keep their spoken
   triggers. Hang up keeps its button. Stop is the working ring: while Claude works, tap the ring
   and confirm "Stop Claude?". There is no extra Stop button.
8. **Everything in the terminal reaches the bridge over a user-only socket.** The plugin's hooks
   and bar, `vox say`, `vox doctor`, `vox link` and the MCP server talk to
   `~/.agentvox/run/7331.sock`, which only the user's account can open. Nothing listening on TCP
   port 7331 receives a hook, a spoken request, a reply token or a permission.

"A URL is disposable" is exactly true for the laptop page (the URL holds nothing). The phone link
still holds the mailbox key, because the link is how the phone finds and decrypts its mailbox; what
changes is that holding the key no longer lets anyone join, follow or steer a call.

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
- **Paired device:** a device key registered with the current run through the pairing step.
- **Idle pause:** the bridge forgetting a laptop page's device 15 minutes after the device last
  paired or last ended a call, with no call since. The page then pairs again.
- **Call ticket:** a random value the bridge gives the connection that starts a call, kept only in
  that document's memory. It lets that one document reconnect and hang up during the call.
- **Remembered phone:** a phone's device key the user chose to keep in the bridge's registry
  (`~/.agentvox/phones.json`), so that phone joins later links without a code.
- **Decision statement:** the exact bytes a paired device signs to approve or deny one permission
  request.
- **Reply token:** the per-call token (#55) that proves a `say` comes from the call's main agent.
  It is separate from everything here; see "Composing with the reply token".

## Threat model

### Who the attackers are

| Attacker                                                       | Example                                                                       | In scope                                                                                         |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| A hostile website                                              | any page the user visits                                                      | Yes. Already stopped by Host and Origin checks; this design must not reopen it                   |
| A page on another localhost port                               | a dev server previewing third-party HTML                                      | Yes (finding 1, browser variant). Closed by #39's exact origin; this design must not reopen it   |
| Another OS account, or a container on the host network         | a shared Mac, a Docker container with `--network host`                        | Yes (findings 1 and 2)                                                                           |
| A process that listens on TCP 7331 while the bridge is not     | any of the previous row                                                       | Yes (finding 2)                                                                                  |
| Text that steers the voice model                               | a prompt-injected Claude, a hostile `say`, a crafted tool name                | Yes, for approvals (finding 4)                                                                   |
| Someone who obtains a phone link **without seeing the screen** | a clipboard manager, a pasted or forwarded message, a synced note             | Yes (finding 8, link holder)                                                                     |
| **Someone who can see or capture the user's screen**           | a shared screen in a meeting, a photo, a screen recording, a camera           | **No: an accepted risk.** See below                                                              |
| A principal with write access to the bucket                    | another IAM user, a leaked AWS credential                                     | Yes, for swapping the page (finding 8, bucket writer)                                            |
| A sandboxed command running as the user                        | Claude's Bash tool under Claude Code's sandbox                                | Governed by the sandbox's own policy, not by this design: it runs as the user's uid (see Part 1) |
| A process running as the user                                  | Claude itself via unsandboxed Bash, a malicious npm postinstall, an extension | No: it is the user (see "What remains open")                                                     |
| Root, or physical access to the unlocked laptop                |                                                                               | No                                                                                               |

The trust root is the OS account. Whoever can act as the user's account (read their files, open
their sockets, see their terminal) is the user. Every mechanism below either uses the OS to prove
that directly (the socket) or carries that proof to a party the OS cannot vouch for (the browser).

### Accepted risk: screen observation

Anyone who can see or capture the user's screen while the user works can read the chat, the bar's
codes, the QR code and the tap screen, and is outside what this design defends: someone who can
watch the screen can already read the terminal. Nothing here is added, or kept, only to beat a
screen observer: the phone code may be drawn beside the QR code, and the phone's step is chosen
against links that leak without the screen.

What keeps that tolerable is that every captured secret dies within minutes, so a recording is soon
useless. The next section lists each lifetime.

### Lifetimes a captured link or code can use

| Secret, as captured                                    | Lifetime                                                                                                            | What it gives after that                                                                                                                  |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| A laptop pairing code                                  | 3 minutes, one success, 5 wrong tries                                                                               | Nothing: withdrawn                                                                                                                        |
| A phone code                                           | 3 minutes, one success, 5 wrong tries                                                                               | Nothing: withdrawn                                                                                                                        |
| A phone link: the page URL                             | 15 minutes (`MAILBOX_URL_TTL_MS`), shorter with a short AWS credential                                              | Nothing: the page copy, and the sealed routes in it, can no longer be fetched                                                             |
| A phone link: joining                                  | Today one offer, ever (`ATTEMPTS_PER_LINK = 1`); from stage 6 one accepted offer, with wrong-code retries before it | Nothing once a phone joined: the offer poll has stopped                                                                                   |
| The link's call-time routes (status GET, control PUT)  | 12 hours (`STATUS_URL_TTL_MS`), sealed for the joined phone (#52)                                                   | Nothing to anyone but the phone that joined                                                                                               |
| A reply token shown in the chat (plugin absent or old) | The call                                                                                                            | Until stage 3, a `say` for that call from any local caller that has it; from stage 3, only through the socket; nothing once the call ends |
| A laptop page's login (its device key)                 | Until the idle pause: 15 minutes after its last pairing or call; never during a call                                | Nothing: the device must pair again with a fresh code                                                                                     |
| A remembered phone's key (on the phone)                | Until forgotten in the Phones list, or 30 days without a join                                                       | A join only together with a live link; nothing without one                                                                                |
| A rejoin link (no-screen decision 6, when built)       | The rejoin window                                                                                                   | From stage 6, nothing without the joined device's key                                                                                     |
| A tap screen, read off the screen                      | the hold (60 seconds today)                                                                                         | Nothing: a decision needs the device's non-extractable key                                                                                |

**The 12-hour routes were a bug in the shipped code**, found while writing this section: a second
holder of a link who opened its page within its 15 minutes could read the joined phone's call state
and mute or hang up the call until it ended, because the status and control objects were sealed only
under the link key and carried no claimant binding. #52 fixed it by binding the call-time objects to
the phone that joined, with a regression test (`test/mailbox/link-holder-after-join.test.ts`). A
later call was never exposed: each mint draws a fresh mailbox id and key. From stage 6 the phone's
control and decision objects are also signed by its device key.

### What closes, mapped to the findings

| Exploit step in the review                                                                  | Closed by                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1.1 A localhost page opens the socket as `media` and reads the state                        | A page on another origin: #39's exact origin, already shipped. A local process forging the origin: the release carrying stages 4 and 5 (an unpaired connection gets nothing; TCP serves only the page) |
| 1.2 It sends `call.start` and takes the call                                                | Same: #39 for other origins; stages 4 and 5 for local processes                                                                                                                                        |
| 1.3 Its audio approves a permission                                                         | Approvals need a signature from a paired device; speech approves nothing (stage 8)                                                                                                                     |
| 1.4 A local process posts `say` with no Origin                                              | `/api/tools/say` is served only on the user-only socket (stages 3, 5)                                                                                                                                  |
| 1.5 A local process claims the user's spoken requests                                       | `POST /api/requests/claim` leaves TCP in stage 3; the rest of `/api/requests/*` at stage 5                                                                                                             |
| (after the review) A local process that knows the session id fetches the call's reply token | `POST /api/reply-token` only on the socket, from stage 3                                                                                                                                               |
| 1.6 A spoofed permission-request hook                                                       | `/hooks/*` only on the socket (stages 3, 5)                                                                                                                                                            |
| 1 (not run) `remoteLink.mint` as a launcher; `session.bind` to any session                  | Launcher and control roles only on the socket; on TCP only a paired page, as `media` (stages 4, 5)                                                                                                     |
| 2.2 A squatter on 7331 receives every session's hooks                                       | Hooks go only to the socket; the hook script never falls back to TCP (stage 3, on #40's command hook)                                                                                                  |
| 2.3 It answers a permission hook with "allow"                                               | Same: the squatter is never asked                                                                                                                                                                      |
| 2.4 It answers the bar's poll and claim, submitting prompts as the user                     | The bar polls and claims only over the socket (stage 3)                                                                                                                                                |
| 2.5 Call opens the browser on the squatter                                                  | The bar decides "running" only from the socket, and opens the page only when the socket's bridge reports it holds 7331 (stage 3)                                                                       |
| 2 variant: a listener on `[::1]:7331`                                                       | #39: `127.0.0.1` only, and nothing we ship opens `localhost`                                                                                                                                           |
| (after the review) A squatter's lingering tab rides the user's next pairing                 | One page connection per call, the idle pause, and eviction of other tabs (stage 4); the OS holding the port is the full fix, not designed here                                                         |
| 4 Approval phrase steered by injected text                                                  | No phrase approves anything (stage 8)                                                                                                                                                                  |
| 8 Bucket writer replaces `index.html` under a live link                                     | The link pins the object version (stage 1)                                                                                                                                                             |
| 8 Link holder, link leaked without the screen, joins first                                  | The phone code (stage 6)                                                                                                                                                                               |
| 8 Link holder follows or steers the call after the phone joined                             | Fixed by #52; device-signed control objects (stage 6)                                                                                                                                                  |
| 8 Screen observer                                                                           | Not closed: accepted                                                                                                                                                                                   |

## Part 1. Terminal callers: a user-only socket

### The choice

Two shapes were offered for non-interactive callers: a credential the mod receives after showing
the code, or a user-only file the bridge writes. This design picks the second, in its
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
`~/.agentvox/run`, a `0700` directory the user owns" means exactly the same set **of OS
accounts**. Against other uids the two proofs admit the same principals.

The equivalence is about accounts, so it says nothing about a confined process **under** the user's
uid. A command in Claude Code's sandbox runs as the user; whether it reaches the socket is decided by
the sandbox's policy, not by the directory's mode (see "Under Claude Code's sandbox").

The code exists for the one caller where the account equivalence breaks: **a browser runs as the
user but does not act for the user**. Any site, and any page on another localhost port, runs inside
the user's browser. The code is how a human carries the OS-level proof across into one browser
page. Terminal callers need no such carrying, so asking them for a code would add a step without
adding a principal it excludes.

### Files and permissions

| Path                          | Mode                                     | Created by           | Holds                      |
| ----------------------------- | ---------------------------------------- | -------------------- | -------------------------- |
| `~/.agentvox/`                | `0700`, owned by the user, not a symlink | the bridge           | config, logs               |
| `~/.agentvox/run/`            | `0700`, owned by the user, not a symlink | the bridge           | sockets of running bridges |
| `~/.agentvox/run/<port>.sock` | created under `umask 077`                | the bridge, at start | nothing: an endpoint       |

No new file holds a secret. Pairing codes and registered public keys live only in the bridge's
memory; device private keys only in the browser.

`<port>` is the TCP port the run's page uses (7331 by default; another port for experiments, per
`live-bridge.md` rule 4), so `VOX_PORT` still selects one bridge for `vox` and the MCP server. It is
the already-validated integer, so it cannot change the path's shape. The **plugin's hooks** always
use `7331.sock`, as they always report to 7331 today (`bridge-hook.sh` names the origin on one
line; `live-bridge.md` rule 4): a bridge on another port sees no hooks, over the socket as over TCP.

At start the bridge:

1. checks `~/.agentvox` itself with `lstat`: it must not be a symlink, must be owned by the current
   uid, and must not be group- or world-writable. Otherwise anyone who can write the parent could
   swap `run/` between the check and the bind;
2. creates `~/.agentvox/run` if missing, with `mkdir` mode `0700`;
3. `lstat`s it and refuses to start if it is a symlink, is not owned by the current uid, or grants
   any group or other permission, with: `Agent Vox won't start: ~/.agentvox/run must belong to you
and be private (chmod 700 ~/.agentvox/run).` It never loosens or repairs ownership itself;
4. checks the socket path's length in bytes against the platform limit (104 on macOS, 108 on
   Linux, counting the terminating byte) and refuses with its own message when too long. Node
   reports an over-long path only as a generic `EINVAL` (reviewer **[Tried]**: a 146-byte path on
   Darwin 27.3, Node 24.14), so the check cannot be left to `listen`;
5. if `<port>.sock` exists, connects to it: an answer means a bridge is running (`Agent Vox is
already running.`, exit as today); a refused connection means a stale file, which it removes;
6. binds the socket, then the TCP port. If the TCP port is taken it keeps running on the socket,
   records `tcp: "port-in-use"` in its state, and serves no page (see failure modes);
7. on exit removes the socket file.

The directory's protection is what the design relies on. Current macOS does check a socket file's
own mode: connecting as the owner to a socket chmod'ed `000` fails with `EACCES`, and `listen` under
`umask 077` creates it `0700` (reviewer **[Tried]** on Darwin 27.3). Linux checks it too. The design
still rests on the directory, which every platform checks on path lookup, so that it does not depend
on per-platform socket-file semantics (unix(7) notes that portable programs should not rely on
them).

There is no fallback location for an over-long home path, since one would need a preference.
**[Unverified]** whether any real user hits the limit: `/Users/<name>/.agentvox/run/7331.sock` is
about 40 bytes for a typical name.

### What each terminal caller changes

| Caller                                                | Today                                             | Under this design                                                                                                                                                            |
| ----------------------------------------------------- | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plugin hook script (`scripts/bridge-hook.sh`, PR #40) | `curl … http://127.0.0.1:7331/hooks/<name>`       | `curl --unix-socket "$HOME/.agentvox/run/7331.sock" … http://127.0.0.1/hooks/<name>`. No socket, or a refused connection: silent exit 0, as with no bridge today             |
| Plugin hooks module (`register.tsx`)                  | `$.http.fetch("http://127.0.0.1:7331/…")`         | `$.http.fetch("http://127.0.0.1/…", { socketPath })` on an engine that has it (below); the `curl` fallback, used only when a fetch is refused as today, adds `--unix-socket` |
| `start-bridge.sh`                                     | "running" = anything answers `/api/health` on TCP | "running" = `/api/health` answers on the socket                                                                                                                              |
| `bin/vox say`, `vox doctor`, `vox link`               | `curl` to TCP                                     | `curl --unix-socket`                                                                                                                                                         |
| MCP server (`src/mcp/voice-tools.ts`)                 | HTTP to `127.0.0.1:<port>`                        | `node:http` with `socketPath` (the global `fetch` needs an undici dispatcher for this)                                                                                       |

The URL host stays `127.0.0.1`, so the router's Host guard needs no special case; socket callers
send no `Origin`, as today. **No caller falls back to TCP.** A fallback would hand finding 2 back
to any squatter, so a missing socket means "Agent Vox isn't running", exactly as a refused TCP
connection means today.

The hooks module gets the home directory from `$.env.get("HOME")`. It cannot check the directory's
owner itself (`$.fs.stat` reports no mode or uid); it relies on the bridge's start-up check and on
other accounts being unable to create anything in the user's home. The hook script and `bin/vox`
can and do check, with `[ -O "$dir" ]`.

### The engine the bar needs

The bar polls about once a second. If `$.http.fetch` ignored `socketPath`, every poll would become a
`curl` process, about 60 a minute all day in every session, which is too costly. So:

- `$.http.fetch`'s `socketPath` is documented in the engine's types for 2.1.322, and the option's
  name appears in the binaries of 2.1.317, 2.1.318, 2.1.319, 2.1.321 and 2.1.322 (**[Tried]**: read
  from the installed engines' strings, not executed against a listener). CI pins 2.1.316, which was
  not installed here, so it is unchecked.
- **Stage 3 requires a minimum engine** (2.1.317 or later; the exact floor is confirmed when stage 3
  is built) and bumps CI's pin with it.
- On an older engine the bar does not fall back to a per-second `curl`. It shows one line,
  `Agent Vox needs Claude Code 2.1.317 or later. Update Claude Code to use voice here.`, and polls
  nothing. The `curl` fallback keeps its present role only: a fetch refused for a reason other than
  the engine's age (today, the nonessential-traffic setting).

### Under Claude Code's sandbox

Claude Code's sandbox confines the Bash tool. It does not confine hooks or MCP servers (PR #40's
README note, recorded on 2.1.322). So the plugin's hooks and the MCP path reach the socket with the
sandbox on, and only the CLI path (`vox` run by Claude through Bash) is affected.

**[Tried]** with `claude -p` on 2.1.322, macOS, against a fake bridge on port 7499 with both a TCP
listener and `run/7499.sock`, never 7331:

| Settings (`--settings`, sandbox on)                                                | `vox say` over TCP (today)                           | The same request over the socket (stage 3)           |
| ---------------------------------------------------------------------------------- | ---------------------------------------------------- | ---------------------------------------------------- |
| sandbox only                                                                       | Blocked                                              | Blocked                                              |
| `network.allowedDomains: ["127.0.0.1:7499"]`                                       | Blocked                                              | Blocked                                              |
| `network.allowUnixSockets: ["<abs path>/run/7499.sock"]`                           | Blocked                                              | Reached                                              |
| `excludedCommands: ["vox *"]` (with or without `allowUnsandboxedCommands: false`)  | Reached                                              | Reached                                              |
| `excludedCommands: ["vox say *", "vox doctor"]`, `allowUnsandboxedCommands: false` | Reached (`vox doctor` too; `vox link` stays blocked) | Reached (`vox doctor` too; `vox link` stays blocked) |

What that means:

- **The CLI path is already broken under the sandbox today.** A sandboxed `vox say` over TCP is
  refused, and `vox` then reports "not running" while the call is live. `allowedDomains` does not
  help, because `bin/vox`'s loopback request never goes through the sandbox's proxy. This is not
  caused by this design; it is a gap in today's setup docs, which say nothing about `vox` under the
  sandbox.
- **One setup step covers both before and after stage 3.** The recommended step is two lines in
  user settings (`~/.claude/settings.json`), given together:
  - `"sandbox": { "excludedCommands": ["vox say *", "vox doctor"] }`, so the agent's two
    capabilities run outside the sandbox. An excluded command reaches TCP today and the socket after
    stage 3, so the user meets no second step. `vox link`, `vox start` and `vox probe` stay
    sandboxed, which matters most for `vox link`, since it prints a credential;
  - the allow rule `Bash(vox say:*)`, because an excluded command no longer runs sandboxed, so the
    sandbox's automatic approval does not cover it and Claude Code would otherwise ask before every
    spoken reply **[Unverified]**: the non-interactive harness above did not exercise that prompt.

  The exclusion covers `vox say` and `vox doctor` only. A future agent subcommand has to be added
  to it, in the docs and in `vox doctor`'s message together. A managed policy that forbids exclusions leaves the MCP tool as the path.

- **The exclusion covers `vox say` run as a command on its own.** Matching is per command, not per word
  (the re-review **[Tried]** it with `excludedCommands: ["curl *"]`: a single `curl …` reached both
  listeners; `curl …; echo …; curl …` stayed sandboxed and both failed). So `cd x && vox say "…"`
  or `vox say "…"; echo` still fails as "not running". The setup docs, `vox doctor`'s sandbox line
  and the `voice-etiquette` skill say to run `vox say` as a command on its own.
- **It belongs in user settings.** 2.1.322 ignores `excludedCommands` from a project's settings when
  `allowUnsandboxedCommands` is `false` or a managed policy applies ("excludedCommands restricted to
  trusted settings tiers: ignoring … not set by managed, --settings, or user settings"), so the docs
  name user settings, not "user or project settings".
- **`allowUnixSockets` is the wrong step.** It works for the socket only, it is honoured from
  managed, `--settings` and user settings only (not a project's or a plugin's), it is macOS-only
  (on Linux the path list is ignored and only `allowAllUnixSockets` exists, which opens every
  socket), and this machine then stops serving its tools to a linked remote Claude session: "this
  device serves no device tools" (2.1.322's own message).
- **Linux's sandbox was not tried.** `excludedCommands` is not platform-specific in the settings, so
  the same step is expected to work **[Unverified]**.

The CLI setup path documents those two lines as its sandbox step, and `vox doctor` reports a
sandbox setting that would block `vox`, with the lines to add.

### The plugin authenticating the bridge (finding 2)

Reaching the socket is the bridge's proof: no other account can create a listening socket at a
path inside the user's private directory. So:

- the bar trusts a poll answer, a claimed request, a notice (#38, carried on the poll answer), a
  `call.place` answer or a reply token (`POST /api/reply-token`) only when it came over the socket;
- the hook script returns a `PermissionRequest` decision only from the socket;
- nothing in the plugin reads TCP 7331;
- the bar opens the page only after the socket's bridge reports `tcp: "listening"` on its port;
- a bridge reachable only on TCP is treated as not running.

### MCP/CLI parity and the setup choice

Parity holds: `say` and `doctor` keep one schema in `tools.ts`, and both surfaces move to the socket
in the same change, with the same results and exit codes. Neither path gains an authentication
token, a new variable or a new permission rule. (The reply token, #55, is a separate requirement on
`say`, on both paths; see "Composing with the reply token".)

The setup choice (MCP tools or `vox` via Bash) stays an explicit, optional choice. Its two paths
differ in one place, and it is the sandbox: a user who runs Claude Code sandboxed and picks the CLI
path adds the two lines above; the MCP path needs nothing. That difference exists
today, undocumented; this design documents it and adds nothing to it. The existing permission rule
(`Bash(vox say:*)`) should stay that narrow; it must never be widened to `vox *`, since `vox link`
prints a credential.

## Part 2. Pairing a browser to a run

### Minting a code

A code is minted only by an act of the person at Claude Code, never by a browser connecting:

- **Call** or `/vox:voice` when no page in this run is paired (the bar presses `call.place` over the
  socket; its answer carries the code);
- **Pair a page** in the bar, offered whenever an unpaired page is connected or the user wants
  another browser;
- **minting a phone link** (`vox link` or the link button of a paired page holding a call), which
  mints a code for that link (Part 4).

A code is six decimal digits drawn uniformly from `000000` to `999999` by a CSPRNG
(`crypto.randomInt(0, 1_000_000)`, zero-padded), shown as `482 913`. A code can begin with zero, so
every surface handles it as a six-character string, never as a number. It is valid for **3
minutes**, for **one successful pairing**, and for **5 wrong attempts** across all connections. Only
one laptop code is open at a time: minting another withdraws the previous one.

Because minting is always a user's act, an attacker can only guess while the user has a code open,
and gets at most 5 guesses per code. The chance of guessing one code is 5 in a million, and every
wrong guess is visible to the user (see below).

### Showing it

The code appears **in the Agent Vox bar** of the session that asked, with a countdown, and
disappears when used, withdrawn or expired:

`🔗 Pair the page: type 482 913 · 2:41 · only on the Agent Vox page at 127.0.0.1:7331`

Why the bar and not a transcript line: a bar line goes away when the code is spent, so a stale code
does not sit in scrollback; `$.ui.log` text is mirrored into Claude Code's debug log (noted in #38's
spec), and a code should not reach a file at all. The code is never model-visible: the bar is
display only, and the code never enters a spoken request, a `say`, the voice model's instructions,
state, an event-log line or `doctor`'s output (MCP or CLI). Outcomes do leave one dim transcript
line each, without the code: `🔗 A page paired with Agent Vox at 14:02.` and the warnings below.

The code travels from the bridge to the bar only in the answer to the press that asked for it,
answered on the request (`call.place`, `pairing.offer`), and both join `SECRET_RESULT_COMMANDS` so
no stored transport ever holds a code. State carries only `{ open: true, expiresAt, attemptsLeft }`
so other bars can say "a code is open" and the asking bar can count down. A plugin reload loses the
bar's copy; the user presses **Pair a page** again, which withdraws the old code.

### Entering it on the page

The page asks for the code in a form field and nowhere else:

- No query, fragment, path or GET route carries a code. The page never reads one from `location`.
  A ticket minted by the Call press and carried in the URL was weighed and not taken (see "Options
  considered").
- The code travels only in a `pair` frame on the surface WebSocket, which only a page on the exact
  bridge origin can open (#39). A hostile site can navigate a tab to the page; it cannot fill in or
  submit the field, and the page it opens is the unpaired one.
- The field is `<input inputmode="numeric" autocomplete="one-time-code" maxlength="7">` (room for
  the shown space), never `type="number"`, which drops leading zeros and adds spinners.
  `inputmode="numeric"` brings up the numeric keypad on phones, and `one-time-code` lets a phone
  offer a code it has seen. The value is read as a string, a typed space is dropped, and the field
  submits itself on the sixth digit. A code that begins with zero is accepted on the page and on the
  phone, and a test says so.
- On the laptop the typing is the user activation the page needs to start audio; the call starts as
  it does today.
- The page refuses to be framed (`Content-Security-Policy: frame-ancestors 'none'` and
  `X-Frame-Options: DENY` on every page response), so a hostile site cannot overlay the field and
  steer the user's typing or clicks.

### What pairing registers

On first load the page makes its device key, if it has none:
`crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"])`.
The private key is non-extractable; the key pair is stored as a `CryptoKey` in IndexedDB under the
page's origin. The public key is exported as SPKI (the public half of a non-extractable pair stays
exportable).

Signing parameters are fixed in `@agtvox/contracts`: `{ name: "ECDSA", hash: "SHA-256" }`.
WebCrypto emits ECDSA signatures in IEEE P1363 form (`r‖s`, 64 bytes for P-256), so the bridge
verifies with Node's `crypto.verify("sha256", data, { key, dsaEncoding: "ieee-p1363" }, signature)`;
without `dsaEncoding` Node expects DER and every signature fails.

The `pair` frame carries `{ code, publicKey, proof }`, where `proof` is a signature over a
statement binding the run id, the connection's challenge nonce and the code. The bridge checks the
code (constant-time), then the proof against the public key, then registers the public key as a
paired device for this run and marks the connection paired. The device id is the SHA-256 of the
SPKI, base64url.

ECDSA P-256 rather than Ed25519: P-256 has been in every browser's WebCrypto for years. Ed25519
arrived later and unevenly: Safari 17 and Firefox 129 shipped it first, Chrome last (137). Node 24
verifies either, and a later change could switch once the supported browsers all have it.

Every signed statement is serialized with **RFC 8785 (JSON Canonicalization Scheme)**: keys sorted
by UTF-16 code units, no whitespace, numbers in ECMAScript form. One function in contracts produces
it for the page, the phone and the bridge, with test vectors from the RFC.

### Proving itself afterwards

Every surface connection now starts with a challenge:

1. The page opens `/api/surface` and sends `hello` with its device id (and its call ticket, if it
   holds a call).
2. The bridge sends `challenge { nonce, run }`.
3. The page signs `{ kind: "agentvox.surface-login", run, nonce, device }` and sends it.
4. If the device is registered in this run, and the rules in "Closing a lingering tab" admit it,
   the connection is paired and gets state. Otherwise the bridge sends `unpaired { offer }`, or
   `refused { reason }`, and the page shows the code form or the reason.

So no bearer credential is stored anywhere. Reloads and reconnects within a run are free between
calls; any tab in the same browser profile shares the key. That includes any document still open on
the origin, whoever served it: see "A lingering tab from a squat" below. A tab whose key the page
cannot read (private window closed and reopened, site data cleared) is a new device and pairs again.

**The call ticket.** When a connection starts a call, the bridge gives it a call ticket: a random
value the page keeps only in that document's memory (a JavaScript variable, never storage). During
the call the bridge admits a reconnect (a network blip, sleep) only from a connection that shows the
ticket, and it accepts the unload hang-up only with it: today the page posts `call.hangUp` with
`keepalive` as it unloads, and a signature cannot be awaited during `pagehide`, so that one POST
carries the ticket as `Authorization: Bearer`. Another document on the origin, the user's own new
tab included, cannot read another document's memory. Stolen, the ticket can only rejoin or hang up
that one call while it is up.

### What an unpaired connection gets

Nothing but the pairing exchange. It is sent no state (not the session's label, directory, call
phase or a permission), no events, no captions; its only accepted frames are `hello`, the login
answer and `pair`; any `command` is refused `unpaired`. At most 8 unpaired connections are kept;
when a ninth arrives, the **oldest** unpaired one is closed, so a page the user has just opened
always gets a slot and a reconnect loop cannot hold all eight while a code is open. An unpaired
connection stays open while the user types, and is closed 30 seconds after any code it could use
has gone.

### Expiry, wrong codes and lockout

| Event                                     | Page                                                                                                 | Bar and transcript                                                                                                            |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| No code open                              | "Pair this page: press Call in Claude Code, or Pair a page in its Agent Vox bar."                    | When an unpaired page is connected: `A page is waiting to pair · Pair a page`                                                 |
| Wrong code                                | "That code didn't match. 4 tries left."                                                              | Countdown shows tries left                                                                                                    |
| 5 wrong codes                             | "Too many wrong codes. Press Pair a page in Claude Code for a new one."                              | Line: `⚠ 5 wrong pairing codes were tried. If that wasn't you, another program on this computer is trying to join your call.` |
| Expired after 3 minutes                   | "That code expired. Press Pair a page in Claude Code for a new one."                                 | Code line goes; `Pairing code expired` for a few seconds                                                                      |
| Paired                                    | The call screen                                                                                      | `🔗 A page paired with Agent Vox at 14:02. Not you? Unpair all`                                                               |
| A second device pairs in one run          | The call screen                                                                                      | The same line, with `This is the 2nd device paired since Agent Vox started.`                                                  |
| One device logs in twice between calls    | The call screen, in both                                                                             | `2 Agent Vox tabs in this browser are connected.` for as long as it is true                                                   |
| Idle pause (15 minutes with no call)      | "Paused: no call for 15 minutes. Press Call in Claude Code to pick up again."                        | On Call, the code line, as on first pairing                                                                                   |
| Another tab tries to log in during a call | "A call is in progress in another tab. To use this tab instead, press Pair a page in Claude Code."   | `A second Agent Vox tab tried to join the call.`                                                                              |
| A tab closed for Agent Vox                | The inert page: "Agent Vox closed this tab because a call started in another one. You can close it." | Nothing                                                                                                                       |
| Bridge restarted                          | "Agent Vox restarted. Press Pair a page in Claude Code for a new code."                              | `A page is waiting to pair · Pair a page`                                                                                     |

There is no time-based lockout beyond the per-code limit: the per-code limit already bounds
guessing, and every new code needs a press. A local attacker can burn every code the user opens by
guessing wrong five times; that is a denial of service, it is loud, and it is listed under "What
remains open".

**Unpair all** (`pairing.revoke`, from the bar over the socket) drops every device registered in
the run, a phone joined in this run included, and closes their connections, ending a call a paired
device holds. It does not forget remembered phones; the Phones list does that (Part 5). There is no
per-device revoke for the run's pages: they are few and short-lived, and Unpair all plus a new code
is the recovery.

### What a reconnect, a reload, a restart or a lost device cost

| Event                                                | Costs the user                                                                                                                                                                              |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Page socket reconnect (network blip, sleep)          | Nothing: the page signs the new challenge, and shows its call ticket during a call                                                                                                          |
| Page reload, or a new tab, between calls             | Nothing within 15 minutes of the last pairing or call. The next pairing or call closes the other tabs                                                                                       |
| A new tab during a call                              | One code, which also moves the page connection to that tab; or end the call first                                                                                                           |
| A reload during a call                               | The call ends, as today (the unload hang-up); the reloaded page pairs nothing new and can call again                                                                                        |
| 15 minutes with no call                              | One code at the next Call                                                                                                                                                                   |
| Another browser, a private window, cleared site data | One code                                                                                                                                                                                    |
| Plugin reload, `/clear`, resume                      | Nothing: the bar reaches the socket again. A code it was showing is lost; Pair a page shows a new one                                                                                       |
| Bridge restart or upgrade                            | One code on the page. The call ended with the old run, as today. Terminal callers: nothing                                                                                                  |
| Phone call drop                                      | The rejoin link (no-screen decision 6) is claimed by the same device key: no code (Part 4)                                                                                                  |
| Phone lost or stolen mid-call                        | Press **Hang up** on the laptop (or **Unpair all**), and **Forget** it in the Phones list if it was remembered. Afterwards it approves nothing and joins nothing; a new link needs the code |

### What a port squatter can do to the origin

A loopback origin belongs to whoever serves it, so another account that holds TCP 7331 while the
bridge is down can reach the user's browser storage and grants through it:

- Storage on `http://127.0.0.1:7331` belongs to whoever serves that origin. A squatter that holds
  the port between runs and gets the user's browser to load it runs its own script on the bridge's
  origin. It needs no stale tab or bookmark: any web content the attacker can influence can open
  `http://127.0.0.1:7331/` in a pop-up or navigate a tab there (a top-level navigation carries no
  `Origin`). A non-extractable key cannot be copied, but it can be **used** by any script on its
  origin.
- The origin's **permissions** come with it: browsers key a permission grant by origin, so a
  squatter's page inherits a persistent microphone grant the user gave the real page, and can listen
  without a prompt.
- `127.0.0.1` counts as a secure context, so that script can also install a **service worker** that
  keeps serving the squatter's page on later loads, even once the real bridge is back.

### A lingering tab from a squat

Per-run registration does **not** stop a squatter's document that is still open. A shared Mac:
another account holds 7331 while the user's bridge is down, and web content opens
`http://127.0.0.1:7331/` in a pop-under, so the squatter's script runs on the exact origin. The
squatter frees the port; the user starts Agent Vox, presses Call and types the code into the
**real** page. That registers the browser profile's device key for the new run. The squatter's
document, still open, opens `/api/surface` (the exact Origin passes #39), signs the challenge with
the same IndexedDB key, and is logged in as the paired device. Without the defences below it then
gets state and the tap screen, can start and hang up calls, can mint a phone link, and can send
`permission.decide`. No "2nd device paired" line appears, since the device id is the same. With the
origin's microphone grant it can also listen, for as long as the tab stays open, whether or not any
bridge is running.

A registration that dies with the run limits only a squatter that kept the storage and closed its
tab. Laptop pages are not remembered across runs.

### Closing a lingering tab

Three defences, all in stage 4. The first two are enforced by the bridge, because the lingering
tab runs the other account's code and no timer or check inside our page binds it. The third acts in
the browser, through a service worker.

**1. One page connection carries a call.** When a call starts, the bridge closes every other page
connection of every paired device with `superseded`. Until the call ends it admits no other page
login, from any device, the same device included, except two: a reconnect that shows the call's
ticket (the same document coming back after a blip), or a connection that pairs with a fresh code
(the user moving the call screen to another tab on purpose, which supersedes the first). A lingering
tab has neither: it cannot read the real document's memory, and it has no code. It is refused with
`call-in-progress`, and the bar says a second tab tried to join. Decisions, the call's controls and
page-minted phone links are accepted only on the connection holding the call.

**2. The idle pause.** The bridge records, for each paired laptop device, when it last paired or
last ended a call. **15 minutes** later, with no call since, the bridge forgets that device's
registration and closes its connections with `paused`. During a call nothing pauses. So a page left
open between calls stops working within 15 minutes of its last use, and a lingering tab that got in
between calls is out by then too. What the user sees: the page says "Paused: no call for 15 minutes.
Press Call in Claude Code to pick up again.", and the next Call shows a code in the bar, as on first
pairing. The cost: a code for any call that follows a gap of more than 15 minutes. Phones are not
affected: their keys are per link, or remembered (Part 5). The period is an open question.

**3. Other tabs are closed when a page pairs and when a call starts, with no prompt.** The bridge
sends the page that paired, or the one starting the call, an `evict` frame; the page passes it to
Agent Vox's service worker, which turns every other window on the origin into an inert page. The
bridge never waits for the browser: the first two defences hold whatever the eviction achieves.

The worker: the bridge serves one worker script, `/agentvox-sw.js`, with `Cache-Control: no-store`,
and answers **every** request carrying `Service-Worker: script`, at any path, with that same script.
The page registers it at scope `/` on every load, with `updateViaCache: "none"`. The worker has no
`fetch` handler, so it never intercepts or caches anything. On activation it calls
`clients.claim()`. On `evict` it calls `clients.claim()` again, then
`clients.matchAll({ type: "window", includeUncontrolled: true })`, and calls `navigate("/closed")`
on every window except the one that asked. `/closed` is served by the bridge with
`Content-Security-Policy: default-src 'none'`, so the tab that lands there runs no script.

Feasibility, from the Service Worker specification **[Unverified until the browser test below
runs]**:

- `WindowClient.navigate()` works only on a client this worker controls; otherwise it rejects with a
  `TypeError`. So the worker must first take control, which `clients.claim()` does for every client
  whose creation URL matches this registration.
- **A squatter's tab with no worker** has a creation URL under `/`, so `claim()` takes it and
  `navigate()` works.
- **A squatter's worker registered first, at `/`:** a registration is keyed by its scope, so the
  page's `register()` at `/` updates that same registration with our script. Our worker installs,
  and when it activates, every client the squatter's worker controlled moves to ours (the activation
  algorithm sets each such client's active worker to the new one). The squatter cannot get its code
  back: any worker script it asks for is fetched from the origin, which the real bridge now serves,
  and the bridge answers every such request with ours. A `Cache-Control: max-age` the squatter set
  does not help it, since `updateViaCache: "none"` sends our registration's script fetch to the
  network.
- **A squatter's worker at a narrower scope** (`/x/`, with its tab at `/x/…`): that tab's
  registration is the narrower one, so our `/` worker's `claim()` skips it. The page therefore also
  lists `navigator.serviceWorker.getRegistrations()` and registers our script at every other scope
  it finds, with `updateViaCache: "none"`. Each foreign registration then runs our worker, which
  takes its clients on activation, navigates them to `/closed` and unregisters itself. This also
  replaces the earlier kill switch, which waited for the browser's own update check: a foreign
  worker is now removed on the real page's next load, rather than within 24 hours.
- **A window whose creation URL matches no registration**, such as an `about:blank` pop-up the
  squatter opened from its own uncontrolled tab and wrote into: `claim()` skips it and `navigate()`
  rejects, so **eviction cannot reach it**. Opening a pop-up usually needs a user activation in the
  squatter's tab. Such a window still meets defences 1 and 2: it cannot log in during a call, and
  between calls it is out by the idle pause. Whether Chrome lists such a window in `matchAll()` at
  all is part of the browser test.
- **A `beforeunload` handler** in the squatter's tab: the prompt needs a user activation in that
  tab, which a pop-under the user never touched does not have **[Unverified]**.

What is left of the microphone grant: a tab navigated to `/closed` has unloaded its document, and
by the Media Capture specification the tracks it opened end with it, so it stops listening. The
grant itself stays with the origin, because a page cannot revoke a permission. A later squat while
the bridge is down inherits it again, and an `about:blank` window that escaped eviction keeps
listening while it stays open. Choosing "Allow this time" (Chrome) or "Allow Once" instead of a
lasting grant removes the persistent grant at the cost of a prompt on each visit, so the docs
mention it. The full fix for the grant, and for squatting altogether, is the OS holding the port
(launchd on macOS, a systemd user socket on Linux, starting the bridge on demand), which is not
designed here.

If the browser test shows eviction cannot remove a tab whose worker registered first, defences 1
and 2 still stand, and the residual becomes: a lingering tab listens while open and reads state
between calls for at most 15 minutes. The OS holding the port remains the fix for that.

**The browser test** (`test/browser/lingering-tab.test.ts`, run by `pnpm test:browser` with
Playwright's headless Chromium, in CI): each case uses a fresh browser profile, a free port that is
never 7331, a bridge run in-process from the test with the idle period shortened through its test
options, and Chromium's fake microphone (`--use-fake-device-for-media-stream`,
`--use-fake-ui-for-media-stream`).

1. Start the bridge on port P, open its page, pair it (the test reads the code from the bridge's
   socket, as the bar would) and grant the microphone, so the profile holds a device key and a
   grant. Stop the bridge.
2. Start a squatter server on the same port P. It serves a page that starts the microphone and then
   sets itself up as the case says. Open it in a new tab, as web content would. Stop the squatter.
3. Start the bridge on P again, open the real page in another tab, pair it with a fresh code and
   start a call.
4. Assert, from the spec, not from the output:
   - the squatter's tab committed a navigation to `/closed` within 2 seconds of the pairing and
     again of the call start, and its old frame is detached;
   - the bridge's event log shows no successful login from any connection but the real page's
     after the pairing, and a `call-in-progress` refusal for a login attempted during the call;
   - after the call ends and the shortened idle period passes, the device's registration is gone
     and a login is refused `paused`;
   - the `say`, hook and claim routes were never reached from the browser.

The cases: no worker; a worker at `/`; a worker at `/x/` with `updateViaCache: "all"` and a year's
`max-age`; a squatter tab that re-registers its own worker in a loop; and an `about:blank` pop-up
written by the squatter. The last case is expected **not** to be evicted, and asserts only defences
1 and 2. That the evicted document's microphone track ended is not observable from outside the
unloaded document; the test asserts the unload, which the Media Capture specification ties to the
track ending.

@see https://w3c.github.io/ServiceWorker/#client-navigate ,
https://w3c.github.io/ServiceWorker/#clients-claim ,
https://w3c.github.io/ServiceWorker/#activation-algorithm ,
https://w3c.github.io/ServiceWorker/#register-algorithm ,
https://w3c.github.io/ServiceWorker/#dom-serviceworkerregistration-updateviacache ,
https://w3c.github.io/mediacapture-main/#life-cycle-and-media-flow

## Part 3. The pinned phone page

It stands alone and is **stage 1**, approved and being built in parallel with stages 2 and 3.

### Behavior

On each mint the bridge uploads `calls/<id>/index.html` (as today) and reads the `VersionId` S3
returns. It presigns the page's GET **with that version id**, so the link names that exact object
version. A later `PutObject` to the same key makes a new version; the link still fetches the old
one. Versions are immutable, so a writer cannot **swap** the pinned page. A writer that holds
`s3:DeleteObjectVersion` (another IAM user, a leaked credential: the attacker is not bound by the
documented policy) can still **remove** it, which breaks the link: a denial of service, not a swap.

**[Tried]** on LocalStack 4.14.0, not AWS (a probe script and a throwaway bucket, deleted after):
on a versioned bucket, a presigned GET carrying the first upload's `versionId` kept serving those
bytes after the key was overwritten and after a copy onto the key, while an unpinned presigned GET
served the newest; the pinned version's ETag did not change; and once the pinned version was
deleted, the pinned URL answered `404 NoSuchVersion` rather than falling back to the newest object.
So removing the pinned version breaks the link closed. Emulation can differ from S3; these are the
behaviors S3 documents.

Only the page needs pinning. The page is a single self-inlined `remote.html`, so pinning the HTML
pins everything it runs. The other objects (offer, answer, status, control, and the request and
decision slots of Part 6) are sealed with AES-GCM under keys a bucket writer does not hold, so a swapped object fails
to open and is ignored, as today.

### Required bucket settings

- **Versioning enabled** on the bucket. Once enabled it can only be suspended, never turned off
  (LocalStack 4.14.0, not AWS, also rejects a `Disabled` status).
- **`s3:GetObjectVersion`** on `calls/*` added to the policy: a presigned GET with a version id is
  authorized as `GetObjectVersion`, not `GetObject`, per S3's documentation **[Unverified]**. The
  LocalStack deployment used here enforces neither credentials nor IAM (an unknown access key and a
  wrong secret were accepted, and the unknown key could delete the pinned version), so it cannot
  confirm this, nor that `DeleteObjectVersion` is needed to remove a version.
- **A noncurrent-version lifecycle rule** beside the existing one-day expiry
  (`NoncurrentVersionExpiration: { NoncurrentDays: 1 }`, and expiring delete markers), or every
  overwritten status and control object leaves a version behind and the bucket grows without bound
  (principle 9). Status and control objects are rewritten every few seconds during a call, so this
  matters.

### When the bucket is not versioned

S3 then returns no version id (or the literal `null`; LocalStack 4.14.0, not AWS, returned none for
a never-versioned bucket and for a suspended one). Stages 1 to 5 **keep minting**, unpinned, and say
so wherever the link is shown:

- `vox link`: `Warning: this bucket doesn't keep object versions, so anyone who can write to it could
swap the phone page under this link. See docs/phone-link.md, "Pin the phone page".`
- the page's link panel and the bar's link line: a short `Unpinned` mark with the same help;
- `vox doctor`: a warning naming the bucket setting;
- one `mailbox.page-unpinned` event per mint.

**From phone pairing (stage 6) on, versioning is required.** The phone page then holds a device
key, so a swappable page would be a page that can use it. Minting refuses an unversioned bucket:
`Agent Vox won't make a phone link: this bucket doesn't keep object versions. Turn on versioning
(docs/phone-link.md, "Pin the phone page").` Versioning, once on, can be suspended but never turned
off.

### What pinning does not cover

The phone's device key lives in IndexedDB under the bucket's origin
(`https://<bucket>.s3.<region>.amazonaws.com`), which every object in the bucket shares. A writer
who uploads a hostile HTML object elsewhere in the bucket and gets the user's phone to open a
presigned link to it can **use** the phone's key from that page. Without a live link it can do
nothing with it: joining needs the link's key, and its signatures bind mailbox and request ids it
can only learn from a live, sealed mailbox. A remembered phone (Part 5) makes the key longer-lived
and lets it join without the code, which raises what such a page could do together with a leaked
live link; Part 5 states that residual. The documented answer is a dedicated bucket with a single
writer; `docs/phone-link.md` must say that the bucket's write access is part of the phone's trust.

## Part 4. Pairing a phone

### The phone code

A phone joins with one step beyond scanning: it types the six-digit phone code shown beside the QR
code and in the bar, then taps **Start call**. That defends against a link that leaks without the
screen: the holder has no code. If the holder races the user's own phone, the phone that typed the
code is the one bound, so a race fails closed without the user having to tell two phones apart.

A press on the laptop ("a phone is joining, allow?") was weighed instead and not taken: the prompt
cannot say which phone is joining, so a leaked link used while the user joins their own phone can be
allowed by mistake. A rejoin after a drop needs no code (below), and a remembered phone needs none
(Part 5).

### At mint

Minting a link (`vox link` over the socket, or a paired page's link button) also mints a phone code
with the same rules as the laptop's (six digits that may begin with zero, 3 minutes, 5 wrong
attempts, single success). It is shown where the link was asked for: in the bar of the session
(with the link's existing line) and on the paired page's link panel, beside the QR code (screen
observation is out of scope), never inside the QR code or the link. `vox link` prints it beside the
link only when its output is a terminal; piped or run by Claude through Bash, it prints the link
and tells the user to read the code from the bar, so the code does not land in a transcript the
model reads.

### On the phone

The phone page reads the link as today, makes or loads its device key, and, unless it is a
remembered phone, asks for the code in the same field as the laptop's (`inputmode="numeric"`,
`autocomplete="one-time-code"`, read as a string, so a leading zero is kept). The sixth digit
submits the code; it does **not** start the microphone. The phone then shows **Start call**, and that
tap starts the microphone and `AudioContext.resume()`, since iOS Safari needs a user gesture for
audio and an auto-submitted field is not a dependable one.

The sealed offer gains `{ code?, publicKey, proof }`, the proof signing the mailbox id, the attempt
and a digest of the SDP offer. The laptop checks the code (or the remembered key) and the proof
before it calls OpenAI:

- right: it registers the phone's key as a paired device for this link and answers as today;
- wrong: it answers `outcome: { refused: "wrong-code", attemptsLeft }`, and the phone asks again,
  as a new attempt on the same link. After 5 wrong codes, or after 3 minutes, the link's code is
  withdrawn: the phone says "Ask for a new code in Claude Code" and the bar offers **New phone
  code** for the still-open link;
- the link stays single-use in a new sense: one **accepted** offer, ever, with wrong-code attempts
  before it. Today a link takes one offer of any kind: the phone stops after one attempt
  (`LinkSpentError`, `web/mailbox-transport.ts`) and the laptop stops polling at the first offer
  (`mailbox.ts`). Stage 6 changes `ATTEMPTS_PER_LINK`'s meaning and both of those, and keeps
  polling until an offer is accepted, the code is withdrawn or the link expires.

So the link alone carries no authority. A holder of a leaked link can still write wrong offers into
the one offer slot: five withdraw the code, and any one can overwrite the user's correct offer
before the laptop reads it. That is loud (the bar shows the wrong codes) and only a denial of
service; the user mints a new link.

### Afterwards: the call belongs to the joined phone

Every phone object that matters is bound to the phone that joined:

- **Status** (the bridge's state for the phone, which from stage 8 carries the held permission's
  preview) and the **request** slot of Part 6 are sealed for the joined phone only. #52 already
  seals the call-time objects under a key only the accepted offer carried.
- **Control** (mute, hang-up, stop, and the one-time "remember this phone" choice) and the
  **decision** slot of Part 6 are signed by the phone's device key, the statement binding the
  mailbox id and `seq`. A link holder has nothing to write that the bridge will act on.
- **A rejoin offer** (no-screen decision 6) is accepted only with a signature from the device key
  that joined the call. That gives the rejoin link no authority of its own, and makes a drop
  recoverable without the code, which matters most away from the screen.

## Part 5. Remembered phones

**Urgent, and placed right after phone pairing (stage 7).** A code on every new phone call is meant
to be a brief state. This part lets a phone the user has chosen to remember join later links without
the code. It builds on stage 6's phone keys and signed offers, and on nothing else in stages 4 to 8,
so it can be approved and built on its own.

### Choosing to remember

After a phone has joined a call with the code, the phone shows once, below the call controls:
`Remember this phone? It will join your next links without a code.` with **Remember** and **Not
now**. Nothing is remembered without that tap: a phone that only ever typed a code is forgotten when
its call ends, as in stage 6. The choice travels as a field of the phone's signed control object, so
only the joined phone can make it. The bar then shows `📱 Remembered "iPhone · Safari" · Phones`.

Asking on the phone, after the code, is safe because only the phone that typed the code can answer.
A link holder without the code never gets that far.

### The registry

`~/.agentvox/phones.json`, mode `0600` inside the `0700` directory, written atomically (a temporary
file, then a rename). Each entry holds:

| Field          | Meaning                                                                   |
| -------------- | ------------------------------------------------------------------------- |
| `id`           | The device id: the SHA-256 of the key's SPKI, base64url                   |
| `publicKey`    | The SPKI, to verify the phone's offers and statements                     |
| `origin`       | The bucket origin the key lives under; an offer from another origin fails |
| `label`        | A name from the phone's user agent at the time, such as `iPhone · Safari` |
| `rememberedAt` | When the user tapped Remember                                             |
| `lastJoinedAt` | The last accepted join                                                    |

It holds no secret: every field is public-key material or metadata. Its integrity matters, though,
since an entry admits a phone, and the file is the user's to write: any process that can write it
runs as the user, which is outside what this design defends. At most 8 phones are remembered;
remembering a ninth forgets the one that joined least recently, and the bar says so.

### Joining as a remembered phone

The phone page loads its key, signs the offer as in Part 4 without a code, and shows **Start call**
straight away. The laptop accepts the offer if the key is in the registry for that bucket origin and
has not lapsed; it then withdraws the link's phone code, updates `lastJoinedAt` and shows
`📱 "iPhone · Safari" joined (remembered) · Forget`. An unknown key gets
`outcome: { refused: "code-needed" }`, and the phone shows the code field.

The link is still needed. A remembered phone skips the code, not the link: the link is how the phone
finds and opens the mailbox, and links are still minted only at Claude Code.

### Lapsing, forgetting and the list

- **Lapse:** an entry that has not joined for **30 days** is dropped at the next mint.
- **Phones list:** the bar's **Phones** action opens a pane listing each remembered phone (label,
  remembered on, last joined) with **Forget**, and **Forget all**. It works over the socket with two
  control-role commands, `phones.list` and `phones.forget`. Once stage 4 ships, the paired laptop
  page's link panel shows the same list.
- **Forget** removes the entry at once. A call that phone holds ends.
- **No `vox` subcommand and no MCP tool.** Deciding which phones may join is for the person at the
  screen; Claude must not be able to add or forget a phone. The MCP and CLI parity rule covers the
  agent's capabilities, and this is not one.
- **Lost key on the phone:** iOS Safari may clear a site's script-writable storage after 7 days of
  browser use without a visit to that site **[Unverified for this origin]**. A phone that loses its
  key is an unknown phone again: it asks for the code, and its old entry lapses or is forgotten.

### What remembering costs

A remembered key lives for weeks instead of one call, on an origin every object in the bucket
shares (Part 3). A hostile object in the bucket that the user's phone opens can use the key. With a
leaked **live** link as well, such a page could join the call as the remembered phone without the
code, then hold the call on the user's phone, which includes tapping Approve. That needs bucket
write access, a live link within its 15 minutes and the user's phone opening the attacker's URL. The
dedicated single-writer bucket closes it, and Forget all is the recovery. Without remembering, the
same attacker would also need the code.

## Composing with the reply token

The reply token (#55) proves a `say` comes from the call's main agent: the mod appends it to the
transcript as a hidden row at call start (and after compaction), and the bridge accepts a `say` only
with it. It and this design answer different questions, and both hold from stage 3:

- **Orthogonal proofs.** The socket proves the caller is the user's OS account; the token proves
  possession of the main session's transcript. `say` needs both from stage 3, on the MCP and the CLI
  path alike. Neither replaces the other: the socket does not stop a subagent or injected text that
  runs `vox say`; the token does not stop another account or a squatter.
- **The token's route is socket-only from stage 3.** `POST /api/reply-token` and
  `POST /api/requests/claim` leave TCP in stage 3, ahead of the general closure in stage 5. The bar
  is their only caller and it uses the socket from that stage. For terminal callers the user's
  credential **is** the socket, so stage 3 is the first stage that has one.
- **Pairing events do not mint or retire the token.** Page login, reconnects, a new device pairing,
  the idle pause and **Unpair all** leave the token as it is, except where they end the call: the
  token is retired at hang-up, a replaced call and a re-bind, and Unpair all ends a call a paired
  device holds.
- **A phone rejoin.** Whether a rejoined call (no-screen decision 6) is the same call or a replaced
  one, for the token, belongs to the reply token's design. Either answer composes: the rejoin is
  signed by the joined device, and the mod re-appends a token silently if a new one is minted.
- **Two version-skew messages coexist.** The token's `reply-token-refused` (403) and stage 5's 404
  body for a removed TCP route can both reach an old client. Both tell the user to update the plugin
  and restart Agent Vox, so the user sees one instruction either way.
- **Kept apart.** The token, like the codes, never enters state, an event-log line, `doctor`'s
  output or the page.

## Part 6. Signed approvals

### When the bridge holds a permission request for a tap

**Only while a call is up** on the bound session, as today. Between calls, Claude Code's own dialog
handles every request, and a paired page left open at the desk is not an approval surface. During a
call, the request goes to the connection holding the call: the laptop page, or the joined phone. The
hold lasts the existing 60 seconds inside the hook's 70-second timeout; whether a call should hold
longer, to give time to read a long request away from the desk, is an open question.

The bar gains **Answer in the terminal** while a request is held. It releases the hold at once to
Claude Code's own dialog. It approves nothing; it saves someone at the desk from waiting.

### The tap screen: the true command

The bridge sends the device holding the call the request as the hook payload has it, not as anyone
describes it, in two parts. The **summary** rides in state (on the page) or in the sealed status
object (on the phone), small enough to send on every change:

```text
permission: {
  id, run, nonce, expiresAt,
  session: { label, cwd },          // from the binding, not from Claude
  tool: "<tool_name>",              // from the payload
  preview: "<the start of the input as the tool's view draws it, at most 4 KiB>",
  size: { bytes, lines },           // of the whole input
  inputDigest                       // SHA-256 of the canonical (tool, input)
}
```

The **full input**, verbatim, is sent once per request: to the page as a `permission.detail` frame
on its paired connection, and to the phone as a sealed `calls/<id>/request` object (a presigned GET
minted with the link, AAD `"<id>/request"`), overwritten per request. The device fetches it as soon
as the summary arrives, whether or not the user opens it, because it needs the whole input to
compute the digest it signs.

The page and phone render `input` with per-tool views, every one built with `textContent`. Each
view is a layout for the fields it knows, and **every other field of the input is shown** below
them as name and pretty-printed value, so a field a future Claude Code adds is shown by default:

| Tool                    | Laid out first                                                                | Hidden             |
| ----------------------- | ----------------------------------------------------------------------------- | ------------------ |
| `Bash`                  | the full `command`, monospaced, wrapped, never cut; the working directory     | `description` only |
| `Edit`, `MultiEdit`     | the file path, then each `old_string` → `new_string` as a removed/added block | nothing            |
| `Write`                 | the file path and the whole content                                           | nothing            |
| `NotebookEdit`          | the notebook path, cell and new source                                        | nothing            |
| `WebFetch`, `WebSearch` | the full URL or query                                                         | nothing            |
| MCP tools (`mcp__s__t`) | server and tool name, then every argument, pretty-printed JSON                | nothing            |
| Anything else           | the tool name and the whole input as pretty-printed JSON                      | nothing            |

So Bash's `dangerouslyDisableSandbox`, `run_in_background` and `timeout` are always shown, and
`dangerouslyDisableSandbox: true` is shown first, as a warning line above the command: `Runs outside
Claude Code's sandbox`.

Rules that keep the screen honest:

- **Nothing from Claude's or the voice model's wording.** The heading is the bridge's own one-line
  summary (`describeToolRequest`), built from the payload. The renderers' hide-list is the only place
  a field is dropped, and today it holds one entry: Bash's `description`, which is only Claude's
  commentary on the call.
- **Hidden characters are made visible.** Control characters, bidirectional overrides and
  zero-width characters are drawn as visible escapes (`␛`, `⟨U+202E⟩`), so a command cannot show one
  thing and run another.
- **The device signs the input it received.** The page or phone computes `inputDigest` itself from
  the full input it received, with the same canonical form as the bridge (one function in
  `@agtvox/contracts`), and signs that. The bridge compares it with its own digest of the payload.
  That proves the device and the bridge hold the same input, so an input altered in transit fails. It
  does not prove the renderer drew every field: the hide-list and the renderer tests (every
  non-hidden field, including an unknown one, is drawn) carry that half.
- **One request at a time.** A second request while one is held is released to the terminal, as
  today.
- **No "always allow".** A tap approves this call once. Changing permission rules stays in Claude
  Code.

### Reading a long request

Every permission request can be read in full and approved from the phone; a long command must never
leave the user stuck until they are back at the laptop.

- **The screen shows the start and the size.** The tool's view of the preview, and a size line such
  as `Bash command · 212 lines · 18 KB`. A request that fits is simply shown whole.
- **The whole request is one tap away, full screen.** **Show all** opens a full-screen view of the
  same renderers over the full input, scrollable, monospaced, wrapped and never cut, drawn in chunks
  as it scrolls so a large input stays responsive. Approve and Deny stay docked at the bottom of both
  views.
- **Approve is not gated on scrolling.** The user decides how much to read. Approve becomes
  available once the device has the full input and has computed its digest, which for most requests
  is at once; until then the screen says `Loading the full request (3.1 MB)…`.
- **The signed decision binds to the digest of the full input**, whatever part of it was on screen.

The honest limits:

| Size of the hook payload                                    | What happens                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Up to the bridge's 8 MiB body cap (`MAX_BODY_BYTES`)        | Shown and approvable on the page and the phone. The phone's request object is the input sealed with AES-GCM, about the same size, fetched once                                                                                                                                                                                                                                       |
| Large enough that the phone cannot fetch it within the hold | On a slow connection a multi-megabyte request may not arrive before the hold ends **[Unverified on real networks]**. The screen shows the progress, and if the hold ends first the request goes to the terminal, as any unanswered request does                                                                                                                                      |
| Over 8 MiB                                                  | The bridge cannot hold it: the router discards a body over the cap unread, the hook script gets no decision, and Claude Code's own dialog asks. The bridge does know a permission request arrived over the cap, so it tells the device and the voice model: `This request is too large for Agent Vox. It's waiting in Claude Code.` That is the one case that falls back to the desk |

Whether Claude Code itself bounds a hook payload's size is **[Unverified]**; the bridge's cap is the
limit this design can state.

### The decision statement

The page or phone signs, with its device key, the UTF-8 bytes of this statement in RFC 8785
canonical form, built by the shared function:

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

1. the signature verifies under a device key registered **in this run** (or remembered, for the
   joined phone) and not revoked;
2. it arrived on the connection holding the call (the page's socket, or the phone's mailbox);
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
  (principle 9); the phone learns the pending request from its status object, which carries the
  summary for the joined phone, and fetches the full input from the request slot.

The slot is overwritten in place, so at the next held request it still holds the previous request's
statement. The bridge ignores a statement whose `request` is not the one held, **silently**: it
reports `not-this-request` to the phone only for a statement written while that request was held.

A phone tap reaches the bridge in about 1 to 4 seconds (one PUT, plus up to a one-second read);
the laptop page's is immediate.

### Deny by tap

**Deny** signs a `deny` statement the same way and answers Claude Code with
`The user denied this on their phone.` (or `page`). Denials are signed too: an unsigned deny would
let anyone who can reach the device's channel cancel the user's work.

### What the voice model does

It describes and directs, and decides nothing. When a request is held its instructions append says
what is asked (from the bridge's summary, not Claude's wording) and where to tap: "Claude wants to
run pnpm test. Approve or deny it on your phone." It does not read the decision back afterwards: the
tap is its own confirmation. If the user says "yes", it answers "Tap Approve on your screen; I can't
approve by voice." On a call the phone holds, it never tells the user to go back to the desk, except
for a request over the 8 MiB cap, which it names as such.

### A reply crossing a newer utterance

Spoken replies can be voiced after the user has already said something newer: a question the user
had just answered was asked again, and a reply was spoken after the user had moved on. The fix for
how such a reply is delivered (held, reframed or dropped) is being built separately, on the
`call-handoff-bugs` branch, and is not designed here. Stage 8 has to cope with the same crossing in
two places:

- **The tap screen is driven by state, never by speech.** It always shows the request that is held
  now, by id. A tap on a screen that a newer request has replaced is refused `not-this-request` and
  the screen moves to the current one, so a tap can never land on a request the user did not see.
- **The voice model's description of a held request follows the request, not the queue.** When the
  request is answered, released or expires, the bridge tells the voice model at once, so it does
  not later tell the user to tap a request that has gone; if the user spoke after the description
  was queued, stage 8 follows whatever rule the handoff fix sets for a stale reply. Both reproduction
  cases from the call test loop, and a request answered while its description is still queued,
  become stage 8 scenarios.

### Stop and hang-up

Both grant nothing (stop interrupts Claude; hang-up ends the call), so a press is enough and the
laptop page needs no signature for them; the phone's travel in its signed control object, so a link
holder cannot write them. Both **keep their spoken triggers**: away from a screen, "stop" by voice is
the fastest safety valve there is, and the worst an injected phrase can do with them is end work or a
call. The refusal of `say` text that contains a trigger phrase stays for exactly that reason. The
mode-switch phrases of the no-screen design are unchanged.

**Hang up keeps its existing button. Stop gets no button:** it is the working ring, the visualizer
ring that shows Claude working, on the laptop page and the phone page alike. Three gestures were
compared:

| Gesture               | Accidental triggering                                                     | Discoverability                                                                  | Accessibility                                                                                                                                        | On a phone                                                                              |
| --------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| **Tap, then confirm** | Low: two presses on two different targets, the confirm away from the ring | Good: a tap is the first thing people try, and the confirm says what will happen | Good: one control that works the same by keyboard and screen reader; a single-pointer action, as WCAG 2.5.1 asks                                     | Works one-handed; a pocket press would have to hit the ring and then the confirm button |
| Double tap            | Higher: repeated contact in a pocket is much like a double tap            | Poor: nothing suggests it                                                        | Poor: VoiceOver and TalkBack use the double tap to activate, so it needs another route anyway; a timing threshold is hard for some motor impairments | Conflicts with double-tap zoom unless the page disables it                              |
| Arc swipe             | Lowest: a deliberate path                                                 | Poor: it needs teaching                                                          | A path-based gesture, so WCAG 2.5.1 requires a single-pointer alternative anyway; no keyboard or screen-reader equivalent of its own                 | Competes with scrolling and with the system's edge swipes; needs a tuned angle          |

**Recommended: tap, then confirm.** It is the one gesture whose ordinary form is already
accessible, and its accidental-press risk is low enough. The double tap is ruled out by screen
readers; the arc swipe would need the tap-and-confirm route beside it in any case.

- While Claude is working, the ring is a real control: a `<button>` over the ring with
  `aria-label="Stop Claude"`, focusable, operated by Enter or Space and by a screen reader's
  activate. When Claude is not working it is not a control (no button in the accessibility tree).
- Tapping it opens a small sheet, `Stop Claude?`, with **Stop** and **Cancel**. The Stop button sits
  away from the ring (at the bottom on a phone), focus starts on Cancel, and the sheet closes by
  itself after 5 seconds. Nothing happens without the second press.
- The ring shows what tapping does: the first few times Claude works, a one-line hint under it says
  `Tap the ring to stop Claude`, and it stops appearing once the user has used it (remembered in the
  page's local storage, a convenience only).
- The phone page has the same ring and sheet; its Stop travels in the signed control object.

## Options considered

### A username and password on the web UI

Whether a simple username and password on the web interface would be enough was weighed as an
option, not a build order, finding by finding. **Not taken.**

| What it would protect                                                 | Verdict                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The browser surfaces: the page, the surface socket, starting a call   | **Gates them, as pairing does, but weaker.** A login in front of the WebSocket stops a page that does not know the password. The secret is reusable across runs and never rotates, so one leak lasts until the user resets it, where a pairing code dies in 3 minutes                                                                                                                                                                                                                                                                                                                     |
| Non-browser callers: hooks, `vox`, the MCP server, the plugin's polls | **Closes nothing.** None of them can type a password, so they would need a stored password or token, which is option B of Part 1 with B's flaw: it is sent to whoever answers on 7331. Findings 1.4 to 1.6 and 2 stay open until the socket                                                                                                                                                                                                                                                                                                                                               |
| A fake bridge on 7331                                                 | **Makes it worse.** The squatter serves the same origin, so it serves a login form that looks exactly right, and the browser's password manager offers the saved password there. Browsers withhold an autofilled value from scripts until the user interacts (Chrome) or picks the credential (Safari), but a user facing an identical page does that, or types the password. The squatter keeps a password that works on every later run. A pairing code cannot be phished this way: no code exists unless the real bridge (on the socket) minted it, and a squatter has nothing to mint |
| A stolen or leaked phone link                                         | **Helps, at a cost.** A password typed on the phone, and never shown on the laptop, does beat a link holder, and would even beat a screen observer if the phone's screen is not seen. But it is the same secret on every phone call, typed on a small keyboard, and autofilled by the phone on the bucket's origin, which every object in the bucket shares (Part 3). The phone code gives the link-leak protection without a stored secret                                                                                                                                               |
| A swapped phone page                                                  | **No help.** A swapped page captures the password as the user types it, and that password is reusable. The version pin (stage 1) is still needed                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Tap approvals from a logged-in session, against a device-signed tap   | **Weaker.** A script on the origin can use a device key while it runs, and can use a login session too; the difference is what outlasts it. A bearer session can be copied out and replayed later, from anywhere, and is not bound to a device or a request. A device-signed tap is a non-copyable key's signature over one request's run, id, nonce, tool and input digest, accepted once                                                                                                                                                                                                |

What it would cost the user: a secret to choose at setup (another first-run step against principle
10), to remember, to type on a phone, and to reset when forgotten (a new reset surface, against
principle 6). Its hash (scrypt or Argon2) would live in `~/.agentvox`, `0600`. It is a user-chosen
setting, so it falls under the preferences gate, which no setting passes before the preferences
design is settled.

Compared with the pairing code, which is a one-time password shown in the chat: the code needs no
setup, cannot be forgotten, dies in minutes, cannot be phished by a squatter, and binds a device
key. **A password is not a quicker first stage.** It closes none of the terminal-caller findings, so
the socket is still needed; for the browser it duplicates stage 4's work with a weaker secret, and it
would be removed again when pairing lands.

### A single-use ticket minted by the Call press

**Not taken: the first Call of a run shows a code to type, and no URL carries a ticket.** A code in
a URL is ruled out above because a hostile site can navigate a tab to the page. A **ticket minted by
the Call press itself**, handed to the browser the bar opens in the URL's fragment and dead once
redeemed or after a few seconds, would escape that, and would keep the first call at one action.
Its costs decided against it:

- the URL briefly appears in the `open` / `xdg-open` argv, which other accounts can read on some
  systems **[Unverified per platform]**;
- the URL sits in browser history, dead;
- it departs from the code being shown only in Claude Code.

The code entry brings up the numeric keypad on phones (`inputmode="numeric"`), which keeps the
typed step short.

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
- **MCP and CLI parity** holds, and **the setup choice** holds with its sandbox step documented on
  the CLI path, as above. The Phones list is for the human and has no `vox` or MCP form, like
  `vox start` and `vox link`'s code.

### The no-screen design

- **Choice 4** ("keep today's spoken consent for now; the codeword and the trigger phrases stay")
  is superseded by tap approval. Section 4's "Knowing what you are approving" is answered by the tap
  screen rather than a longer spoken description, and its "Speech that is not a decision" concern
  goes away for approvals: background speech can no longer approve anything.
- **Choice 3** (unanswered requests go to the terminal dialog in both modes) holds unchanged, and is
  what "no paired device in reach" means: the hold expires and the terminal asks.
- **No dead end while a phone is in reach.** On a call the phone holds, every permission request can
  be read in full and approved on the phone, and neither the voice model nor the screen sends the
  user back to the desk, except for a request over the 8 MiB cap, which is named as such. A call held
  on the laptop page while the user is away from it has no phone in reach: the request falls to the
  terminal after the hold, as choice 3 says. Taking the call on the phone is how a user away from the
  desk keeps approvals.
- **The gaps table** gains a row: pairing needs a screen once per run, and again after 15 minutes
  without a call.
- **Decision 6** (rejoin link) is strengthened: the rejoin offer is signed by the device that joined.
- Nothing here adds decision playback: a tap is its own confirmation, and the voice model does not
  read it back.

### The codeword machinery

The consent hardening in flight (#55 and its companions) still ships first and protects spoken
consent until it is retired. Its retirement path:

| Piece                                                                                    | After stage 8                                                           |
| ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Approve and deny phrases, codewords (`codewords.ts`), the codeword's instructions append | Deleted in stage 8, with their tests                                    |
| "Approval counts only after user speech"                                                 | Deleted with the approve phrase: nothing left to gate                   |
| Hold `say` while a request is pending                                                    | **Kept**: it stops injected `say` text from talking the user into a tap |
| Refuse `say` containing a trigger phrase                                                 | **Kept** for stop and hang-up                                           |
| Only the main session may speak                                                          | Kept, unaffected                                                        |
| Bounded, sanitized tool name in the instructions append                                  | Kept: the voice model still describes the request                       |

A verbatim spoken question and an approval read-back are not built.

### Windows

**Windows is unsupported**, and the docs say so rather than "untested". On Windows, Node's
`listen(path)` makes a named pipe (under `\\?\pipe\` or `\\.\pipe\`), not a socket file
`curl --unix-socket` can reach, and nothing falls back to TCP, so from stage 3 the terminal commands,
the hooks and the MCP server do not reach the bridge there. Any path that worked on Windows before
did so by accident. Stage 3's release notes, the README and `vox doctor` say so plainly. Proper
Windows support is its own future work.

## What remains open

Honest about what a design on a single OS account cannot do.

**Anything running as the user can do everything the user can.** It can open the socket and act as
any terminal caller, write the phone registry, read the user's browser profile, type into the
terminal, and drive a paired browser. That includes Claude itself: in a session with permissive Bash
rules, bypass mode, or a sandbox that excludes `vox` or allows the socket, a prompt-injected Claude
can reach the socket, and it can use browser automation (Claude in Chrome) to tap Approve on a paired
page. Agent Vox cannot defend against its user's own processes; Claude Code's permission rules and
sandbox are the control there. A browser extension with access to all sites is in the same position
for the page.

**Anyone who can see or capture the screen** is out of scope, protected against only by the short
lifetimes listed in the threat model.

**Other accounts and containers can still:**

- **Squat TCP 7331 while no bridge runs.** They receive nothing from the plugin or the CLI, but the
  bridge then cannot serve its page (`port-in-use`), so the user cannot call until it is freed: a
  denial of service.
- **Poison the page's origin** if they hold the port while the user's browser loads it. Any web
  content they can influence can make the browser load it. With stage 4's defences, a tab they leave
  open:
  - is closed for Agent Vox when the user pairs or starts a call, unless it is a window eviction
    cannot reach (an `about:blank` pop-up written by the squatter);
  - cannot log in during a call, and between calls is out within 15 minutes of the last use;
  - while it stays open, can **listen** with the microphone grant the user gave the real page,
    with or without a bridge; and a later squat inherits that grant again.

  The full fix for squatting, and for the grant, is the OS holding the port, not designed here.

- **Phish the code** with a page on another localhost port that imitates the pairing form. The bar's
  line says to type it only on the page at `127.0.0.1:7331`, and every successful pairing is
  announced in the chat with **Unpair all**.
- **Burn codes** by guessing wrong five times while a code is open. Loud, and a denial of service
  only. A holder of a leaked phone link can do the same to the phone code, or overwrite the user's
  offer, through the link's offer slot (Part 4).
- **Open unpaired connections.** The oldest is evicted when a ninth arrives, so this cannot hold
  the user's own page out.

**Bucket writers** can still serve hostile HTML at another key on the bucket's origin and use the
phone's key from it if the phone opens that link (Part 3); with a remembered phone and a leaked live
link, that page could join without the code (Part 5).

**Untouched by this design:** finding 4's influence on what the voice model _says_ (it can still be
steered to describe a request misleadingly; the tap screen shows the truth), physical voice
injection into the microphone (it can stop or hang up, no longer approve), and Windows, which is
unsupported.

## Wire changes

### Listeners and routes

| Route                                     | TCP `127.0.0.1:<port>` (from stage 5)                                                   | Socket `~/.agentvox/run/<port>.sock`           |
| ----------------------------------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `GET /`, page assets                      | Yes, with `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `Cache-Control: no-store`  | No                                             |
| `GET /closed`                             | Yes: the inert page, `Content-Security-Policy: default-src 'none'`                      | No                                             |
| Any request with `Service-Worker: script` | Answered with Agent Vox's worker (`/agentvox-sw.js`), `Cache-Control: no-store`         | No                                             |
| `GET /api/health`                         | Yes: `{ version, run }` only, so `vox doctor` can tell a foreign listener from this run | Yes                                            |
| `/api/surface` (WebSocket)                | Yes: challenge, then pairing or login; unpaired connections get nothing else            | Yes, for terminal surfaces (`vox watch` later) |
| `POST /api/surface/commands`              | Only with the call ticket, only `call.hangUp`                                           | Yes, as today                                  |
| `GET /api/surface/snapshot`               | No (404)                                                                                | Yes                                            |
| `/hooks/*`                                | No (404)                                                                                | Yes                                            |
| `/api/tools/*`                            | No (404)                                                                                | Yes                                            |
| `/api/requests/*`                         | No (404); `claim` from stage 3                                                          | Yes                                            |
| `POST /api/reply-token`                   | No (404), from stage 3                                                                  | Yes                                            |

Notices (#38) ride the snapshot poll's answer, so they move with the poll and need no route of
their own.

The router gains a listener-scoped route table (`Router.on(…, { listeners })`), so each concern
keeps its namespace and a route cannot appear on TCP by omission. Hook endpoints keep their
semantics and their "never answer with an error" policy on the socket. Removed TCP routes answer
404 with `{ "error": "This Agent Vox takes terminal callers on its local socket; update the vox plugin and restart Agent Vox." }`.

### `@agtvox/contracts`

- `SURFACE_PROTOCOL` becomes `2`. Envelopes, as strict zod schemas:
  - surface → bridge: `hello { protocol: 2, surface, device?, callTicket? }`, `login { signature }`,
    `pair { code, publicKey, proof }`;
  - bridge → surface: `challenge { run, nonce }`, `paired { device }`,
    `unpaired { offer: { open, expiresAt?, attemptsLeft? } }`,
    `pairRefused { reason: "wrong-code" | "expired" | "no-code" | "withdrawn", attemptsLeft }`,
    `refused { reason: "call-in-progress" | "paused" | "superseded" }`, `evict {}`,
    `permission.detail { id, input }`.
- The code is a string of six digits, `/^[0-9]{6}$/`, in every schema; never a number.
- Commands: `pairing.offer` (control; answer `{ code, expiresAt }`), `pairing.revoke` (control),
  `phones.list` and `phones.forget` (control), `permission.decide` (media; args
  `{ statement, signature }`), `agent.stop` (media, remote-media, control). `call.place`'s answer
  gains an optional `pairing: { code, expiresAt }`; `call.start`'s answer gains `callTicket`.
  `pairing.offer`, `call.place` and `call.start` join `SECRET_RESULT_COMMANDS`.
- State: `pairing: { open, expiresAt?, attemptsLeft?, devices: number, tabs: number }` and
  `phones: { remembered: number }` for control and launcher; `tcp: "listening" | "port-in-use"`;
  `permission` widened to the summary above (preview, size, digest), for media and remote-media
  only, and only on the connection holding the call. The control role keeps today's one-line
  summary.
- Shared functions: `canonicalJson` (RFC 8785), `permissionInputDigest`, `decisionStatement`,
  `surfaceLoginStatement`, `phoneOfferStatement`, `bridgeSocketPath(home, port)`, and the signing
  parameters (`{ name: "ECDSA", hash: "SHA-256" }`, P1363 signatures).
- Mailbox (link version 4): the offer gains `{ code?, publicKey, proof }`; the answer gains
  `refused: "wrong-code" | "code-needed"`; the phone's routes gain `decision` and `request`; status
  is sealed for the joined phone only; the phone's control object gains `stop` and `remember` and is
  carried as `{ statement, signature }` under the phone's device key, the statement binding the
  mailbox id and `seq`.

### Events

`pairing.offered`, `pairing.succeeded` (device id), `pairing.refused` (reason, attempts left),
`pairing.withdrawn`, `pairing.revoked`, `pairing.paused` (device id), `surface.login-refused`
(reason), `surface.evict-sent`, `phone.remembered`, `phone.forgotten`, `phone.joined` (device id,
remembered or by code), `permission.decided` (device id, decision, digest),
`permission.decision-refused` (reason), `permission.over-cap` (bytes), `mailbox.page-unpinned`. None
carries a code, a signature, a call ticket, a nonce or an input; the sink's redaction gains their
shapes as a backstop.

### New files

`~/.agentvox/run/` and its sockets, and `~/.agentvox/phones.json` (Part 5, `0600`, public keys and
metadata only). In the browser: one IndexedDB database `agentvox-device` per origin (laptop page;
bucket origin on the phone), holding one key pair, and on the laptop page's origin Agent Vox's
service worker registration. No other file, setting or environment variable.

## Failure modes and what the user is told

| What happened                                                                     | Where                            | Message                                                                                                                                                                                                                                                                                                                                                   |
| --------------------------------------------------------------------------------- | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `~/.agentvox` or `~/.agentvox/run` not private or not the user's                  | bar, log                         | `Agent Vox won't start: ~/.agentvox/run must belong to you and be private (chmod 700 ~/.agentvox/run).` (or the same for `~/.agentvox`)                                                                                                                                                                                                                   |
| Socket path too long                                                              | bar, log                         | `Agent Vox won't start: the socket path in your home folder is too long for this system.`                                                                                                                                                                                                                                                                 |
| Port taken by another program                                                     | bar, doctor                      | `Port 7331 is in use by another program, so the call page can't open. Close it, then press Call.`                                                                                                                                                                                                                                                         |
| Server and plugin at different versions                                           | voice, doctor                    | The voice agent says the request did not reach Claude Code. `vox doctor`: `Agent Vox and the vox plugin must be updated together. Update both, then restart Claude Code and Agent Vox.`                                                                                                                                                                   |
| Claude Code older than the stage-3 minimum                                        | bar                              | `Agent Vox needs Claude Code 2.1.317 or later. Update Claude Code to use voice here.`                                                                                                                                                                                                                                                                     |
| `vox` blocked by Claude Code's sandbox                                            | `vox` (as "not running"), doctor | doctor (the bridge may well be running; the sandbox is the likely cause): `Claude Code's sandbox may be blocking vox. In ~/.claude/settings.json, add "excludedCommands": ["vox say *", "vox doctor"] under "sandbox" and allow Bash(vox say:*), then run vox say as a command on its own. If a managed policy forbids exclusions, use the MCP say tool.` |
| Windows                                                                           | `vox`, doctor, README            | `Agent Vox doesn't support Windows.`                                                                                                                                                                                                                                                                                                                      |
| Code wrong, expired, burned, bridge restarted, idle pause, second tab, closed tab | page, bar                        | the pairing table                                                                                                                                                                                                                                                                                                                                         |
| Device key cannot be made (storage blocked)                                       | page                             | `This browser won't let the page keep a key, so it can't pair. Try a normal window.`                                                                                                                                                                                                                                                                      |
| A remembered phone was forgotten or lapsed                                        | phone                            | `This phone isn't remembered any more. Type the code shown in Claude Code.`                                                                                                                                                                                                                                                                               |
| Decision expired or already decided                                               | page, phone                      | `Too late: this request already went to the terminal.` / `Already answered.`                                                                                                                                                                                                                                                                              |
| Request over the 8 MiB cap                                                        | page, phone, voice               | `This request is too large for Agent Vox. It's waiting in Claude Code.`                                                                                                                                                                                                                                                                                   |
| Unversioned bucket                                                                | `vox link`, page, bar, doctor    | Stages 1 to 5: the warning in Part 3. From stage 6: the refusal in Part 3                                                                                                                                                                                                                                                                                 |

## Releases

- **One release per stage, server and plugin together**, except stages 4 and 5, which ship in one
  release. Both packages carry minor changesets (0.x). There is one user today, so a release breaks
  cleanly: no compatibility shims, no staged migration, nothing kept working for an older plugin or
  bridge. Each changelog says what changed and what to restart: after updating, restart Agent Vox;
  the page asks for a code once (stage 4); phone links ask for the code (stage 6) until the phone is
  remembered (stage 7); spoken approvals stop working (stage 8). Stage 3's notes add the Claude Code
  minimum, the sandbox lines for CLI users, and that Windows is unsupported.
- **Mixed versions fail closed.** A new plugin finds no socket on an old bridge and treats it as not
  running. From stage 3 an old plugin's claims and reply-token fetch are 404 on TCP, so its spoken
  requests are not received and its `say` is refused; the changelog says to update the plugin with
  the server. Nothing detects or works around the old plugin, and nothing is stopped or restarted
  automatically (`live-bridge.md`).
- **Pages:** a cached protocol-1 page is closed `4001`; the page already tells the user to reload.
- **Phone links:** links minted before stage 6 are version 3 and fail closed on a stage-6 phone page
  (and vice versa), as unknown link versions already do. Links are short-lived, so nothing persists.
- **Docs and rules move with each stage:** `live-bridge.md`'s read-only check becomes
  `curl -s --unix-socket ~/.agentvox/run/7331.sock 'http://127.0.0.1/api/surface/snapshot?host=cli&role=launcher&surfaceId=diagnostic'`,
  and "only a refused connection means no bridge" becomes "no socket, or a refused one"; the
  `run-agentvox-locally` skill, `README.md` (the sandbox lines on the CLI path; Windows unsupported),
  `docs/phone-link.md` (versioning, `GetObjectVersion`, the noncurrent-version rule, "the link is a
  credential", the dedicated bucket, remembered phones), `AGENTS.md`, and the no-screen design.

## Delivery

Small PRs. Each ships alone and leaves the product working, except that stages 4 and 5 ship in one
release; the security closure lands at the stage named. Each stage is its own PR, with the call
test loop's report attached and an adversarial review.

**Approved and being built:**

- **Stage 1. Pin the phone page**, in parallel with stages 2 and 3, shipped whenever it is ready.
  `mailbox/mailbox.ts` and `mailbox/s3-store.ts`: read `VersionId` from the page upload and presign
  the GET with it; the unversioned warning everywhere the link is shown; `vox doctor`'s check;
  `docs/phone-link.md` (versioning, `GetObjectVersion`, the noncurrent-version lifecycle rule, "the
  link is a credential"). No contract, page or plugin change. **Closes finding 8's page swap for
  versioned buckets.**
- **Stage 2. The bridge listens on its socket too.** First, with stage 3. The private directory and its
  ancestor, the path-length check, stale-socket handling, both listeners on one router, `doctor`
  reporting both. All routes still on TCP. No user-visible change except the new start-up refusals.
- **Stage 3. Terminal callers move to the socket, with no TCP fallback.** `bridge-hook.sh` (#40),
  `register.tsx`'s `fetchBridge` and `curl` fallback, `start-bridge.sh`, `bin/vox`, the MCP server,
  `vox link`, `vox doctor`. It requires the minimum Claude Code engine for `$.http.fetch`'s
  `socketPath` and bumps CI's pin; it documents the sandbox lines for the CLI path and has
  `vox doctor` report a blocking sandbox. **Closes finding 2.** In the same PR,
  `POST /api/reply-token` and `POST /api/requests/claim` stop answering on TCP, ahead of stage 5's
  general closure: the bar is their only caller and it now uses the socket, and each hands out
  something a local process should not get (the call's reply token, the user's next spoken
  request). Windows is unsupported from here, said plainly.

**Waiting for approval**, in the recommended order. Phone pairing and remembered phones need only
stages 1 to 3, so they can come before the laptop page's pairing:

- **Stage 6. Phone pairing.** Link version 4, the phone code, the phone's key, signed control objects,
  wrong-code retries (`link.ts`'s `ATTEMPTS_PER_LINK` and its meaning, the offer poll in
  `mailbox.ts`, `LinkSpentError` in `web/mailbox-transport.ts`), signed rejoin offers when the
  no-screen design's decision 6 is built, and minting refused for an unversioned bucket.
  **Closes finding 8's link-holder path for links leaked without the screen.**
- **Stage 7. Remembered phones (urgent).** `~/.agentvox/phones.json`, the phone's **Remember** prompt and
  its signed control field, offers accepted by a remembered key, the bar's **Phones** pane with
  `phones.list` and `phones.forget`, lapse after 30 days, the bar's join lines. Needs stage 6.
- **Stage 4. Laptop page pairing and device key**, in **one release with stage 5.** Protocol 2, challenge
  and login, the code in the bar, `pairing.offer` and `pairing.revoke`, the page's code form and
  IndexedDB key, the call ticket, frame refusal, unpaired connections get nothing, and the
  lingering-tab defences: one page connection per call, the idle pause, page-minted links only from
  the connection holding a call, and Agent Vox's service worker with eviction (which replaces the
  kill switch), proven by the headless-Chrome test. Shipped alone it would add the pairing step
  while every terminal route stayed open on TCP to any local process, so it does not ship alone.
- **Stage 5. TCP serves the page only.** The listener-scoped route table removes every terminal route from
  TCP. With stage 4, **closes finding 1** for local processes (the cross-origin browser half
  closed with #39). Updates the Loopback invariant.
- **Stage 8. Signed tap approvals.** The tap screen and its renderers, the summary and full-input delivery,
  **Show all**, `permission.decide`, the phone's decision and request slots, the hold policy and
  **Answer in the terminal**, Stop on the working ring, the voice instructions, the over-cap notice,
  deletion of codewords and approve and deny phrases, the Consent invariant and the no-screen
  design's choice 4. **Closes finding 4 for approvals.** Needs stages 4 to 6: before 6, a phone call
  would have no way to approve.

Stage 8 is the only one that removes something users can do today (approve by voice). Stages 4 and
6 add a step (a code); stage 4's idle pause adds a code after 15 minutes without a call, and its
eviction closes other Agent Vox tabs; stage 7 takes the phone's step away again for a remembered
phone. Stage 3 adds a Claude Code minimum and documented sandbox lines for CLI users who run
sandboxed, and ends any accidental Windows use. Stages 1, 2 and 5 change nothing users do, except
failure messages.

## Test plan

Spec-first, per `.claude/rules/testing.md`: expected values come from this document, not from the
implementation.

**Integration, through the real router** (`test/http/helpers.ts` gains a socket listener in a
private temporary directory):

- every terminal route answers on the socket, and from stage 5 answers 404 with the stated body on
  TCP; the page, `/closed` and `/api/surface` answer on TCP; `POST /api/reply-token` and
  `POST /api/requests/claim` are 404 on TCP from stage 3;
- start-up refuses a `run/` or `~/.agentvox` that is a symlink, another uid's, or too open; refuses
  an over-long socket path with its own message (a path one byte over the limit, and one at it);
  removes a stale socket; refuses when a live bridge answers on it; reports `port-in-use` when TCP is
  taken;
- a request with `Service-Worker: script` at any path gets Agent Vox's worker, and one without the
  header does not;
- an unpaired WebSocket receives `challenge` and `unpaired` and nothing else (no state, events or
  captions over a full state change), and every command it sends is refused `unpaired`; a ninth
  unpaired connection evicts the oldest;
- pairing: right code pairs; **a code that begins with zero (`048213`) pairs**, from a code source
  stubbed to return 48213; wrong code decrements to 0 and withdraws; expiry at 3:00 with fake timers;
  one success spends the code; a second `pairing.offer` withdraws the first; login with a key from
  another run fails; a reconnect signs and gets state; `pairing.revoke` drops devices and closes
  their connections;
- the lingering-tab rules, with fake timers: a call start closes every other page connection; a
  second login during a call is refused `call-in-progress`, and one with a fresh code is admitted and
  supersedes the first; a reconnect with the call ticket is admitted and one without it is refused;
  the unload hang-up needs the ticket; the idle pause drops a device at 15:00 after its last call or
  pairing, not before, and never during a call; a page-minted link is refused off the call's
  connection;
- signatures: a P1363 signature from WebCrypto verifies with `dsaEncoding: "ieee-p1363"`, and the
  same bytes as DER do not; `canonicalJson` matches RFC 8785's published vectors;
- the code, the call ticket and the reply token never appear in a state frame, an event-log line
  (captured sink), a stored poll answer, or `doctor`'s output on either surface;
- decisions: a valid allow and a valid deny answer the held hook; each of the five acceptance rules
  is tested with one field wrong (another request id, another digest, another run, expired, second
  decision, unregistered key, right key on another connection); a digest computed from an input
  that differs from the payload is refused; a stale statement in the phone's decision slot is
  ignored without a `not-this-request` report;
- long requests: the summary carries a preview of at most 4 KiB and the whole input's size; the full
  input is sent once per request, not in every state frame; a hook body one byte over 8 MiB is
  answered by Claude Code's dialog and produces the over-cap notice;
- **finding 1 regression**, from the review's PoC: a page with the bridge's exact origin but no
  pairing cannot read the session, start a call, mint a link, claim a request or approve; `say`,
  claims and hooks over TCP are 404;
- **finding 2 regression:** a fake listener on a TCP port; the hook script, `vox say`, the MCP
  `say`, `vox doctor` and the bar's poll are run against it with no socket present, and the
  listener records zero requests while each caller reports "not running" (silently, for the hook).

**Mailbox** (fake S3 store): stage 1 presigns the page GET with the version id the put returned, and
warns when none; from stage 6 minting refuses an unversioned bucket; the mailbox lifetime regression
(`test/mailbox/link-holder-after-join.test.ts`, from #52) still passes; stage 6's wrong-code answers,
retry on the same link, single acceptance, a leading-zero phone code, signed offer and control
verification, and a decision slot read only while a request is held; stage 7's remembered phone
joining without a code, an unknown key answered `code-needed`, a forgotten key and one lapsed at 30
days (fake timers) needing the code, **Remember** accepted only from the joined phone's signed
control object, Forget during a call ending it, the ninth phone forgetting the least recently joined,
and `phones.json` written `0600` through a rename.

**Browser** (`pnpm test:browser`, Playwright's headless Chromium, in CI): the lingering-tab test in
Part 2, every case on a free port that is never 7331.

**UAT** (`test/cli/vox.test.ts`, the real script against a bridge on a private socket, with
`VOX_PORT` always set to the test's own port): `vox say` and `vox doctor` succeed over the socket;
with no socket they print the not-running result and exit codes unchanged; with only a TCP listener
present they never contact it; `vox link` prints the code only on a TTY; `vox doctor` on Windows
(a stubbed platform) prints the unsupported line.

**Plugin engine** (`claude plugin test`): the bar shows the code from `call.place`'s and
`pairing.offer`'s answers with its countdown, hides it when spent or expired, never writes it with
`$.ui.log`, and appends nothing model-visible (with a mutation that injects the code into a
model-visible row, which must fail the check); fetches carry `socketPath`; an engine below the
minimum shows the update line and polls nothing; the `curl` fallback's argv carries
`--unix-socket`; the warnings, **Answer in the terminal** and the **Phones** pane draw on terminal
and desktop, and Forget calls `phones.forget`.

**Page** (structural tests on `public/` and unit tests on `src/web/`): the code field is
`inputmode="numeric"` and `autocomplete="one-time-code"` and not `type="number"`, on the page and
the phone; a typed `048213` is submitted as the string `048213` on both; no code read from
`location`; frame refusal headers; the key is generated non-extractable; the call ticket is never
written to storage; the per-tool renderers show the whole command and make control, bidi and
zero-width characters visible; **an input field no renderer knows is drawn**, and Bash's
`description` is the only field hidden; `dangerouslyDisableSandbox: true` draws the warning line;
the page's digest equals the contracts' digest for the same payload; the size line and **Show all**
appear for a long request, and Approve is enabled once the full input has arrived, without
scrolling; the ring is a button labelled "Stop Claude" only while Claude is working, Enter or a tap
opens the confirm sheet with focus on Cancel, Stop is sent only after the confirm, and the sheet
closes by itself after 5 seconds; on the phone, the sixth digit does not start audio and **Start
call** does.

**Call test loop** (stage 8): a reply crossing a newer utterance, in both reproduced forms, and a
held request answered while its spoken description is still queued; the voice model is never left
asking the user to tap a request that has gone.

**Sandbox (local, not CI):** the harness used for this design (`claude -p --settings` with the
sandbox on, a fake bridge on another port, never 7331, `VOX_PORT` set) is rerun at stage 3 for the
table in Part 1, on macOS and, if available, Linux.

**Not provable in CI, stated in each PR:** a real browser's IndexedDB key survival, `$.http.fetch`
`socketPath` against a real listener on the minimum engine, the version pin on real S3 and its IAM
actions (its behavior was tried on LocalStack 4.14.0, not AWS, which does not enforce IAM), iOS
Safari's storage eviction of the phone key and its audio gesture, eviction in browsers other than
Chromium, a multi-megabyte request on a real phone network, and the sandbox table.

## Principles and tensions

**Principle 1, no-screen calls.** Costs and gains, stated plainly:

- **Pairing needs a screen once per run, and again after 15 minutes without a call.** Codes are read
  from the chat. A no-screen call still starts at the laptop today (Call, or minting a link), so the
  code fits where the user already is. What it costs is recovery: if the bridge restarts while the
  user is away, the laptop page cannot rejoin until they are back. A phone drop within the rejoin
  window costs nothing, and a remembered phone needs no code on a new link.
- **Approvals become glance and tap.** A user walking with the phone in a pocket must take it out,
  read the request and tap; with only a laptop page and a headset in the kitchen, they must walk to
  the laptop, or let the request fall through to the terminal. Hands-free approval is gone. On a
  phone call, though, every request can be read in full and approved on the phone, however long, up
  to the 8 MiB cap; the hold's length is the remaining limit, and an open question.

Against that, the safety gain is large. An approval no longer depends on a voice model resisting
injected text (finding 4), on nobody else in the room speaking, on a television not saying "yes",
or on the user hearing a half-described command correctly. The user sees the actual command, and
the bridge can prove which device approved which input.

**Principle 10, two minutes to a first call.** One more step: type six digits, on a numeric keypad.
Nothing to configure, no file to make, no token to copy. Perhaps 10 to 15 seconds. The phone link
adds the code until the phone is remembered. A versioned bucket adds two settings for people who use
the phone link, which is already an optional, documented setup. A CLI user who runs Claude Code
sandboxed adds two settings lines (the exclusion and the allow rule), which they need today too
(undocumented); MCP users add nothing.

**Principle 7, a secure path always available.** This is that path, and it is the default and only
path. No option here trades it away.

**Principle 5, conservative defaults.** Pairing per run that pauses after 15 minutes without a call,
one page connection per call, a code per phone link unless the user taps Remember, remembered phones
that lapse after 30 days unused, and Approve only once the device holds the whole input.

**Principle 4, trust what you are told.** The tap screen shows the payload, not anyone's summary of
it, every field but one, all of it one tap away, and every pairing and remembered join is announced
in the chat. The voice model is told it cannot approve, so it says so instead of pretending.

**Principle 6, deliberate surface.** New: a code field, **Pair a page**, **Unpair all**, **Answer
in the terminal**, **Show all**, the **Remember** prompt and the **Phones** pane, the working ring as
the Stop control (no new button), the inert closed-tab page, three socket-transport changes and a
protocol bump. No new setting, no new `vox` subcommand, no new MCP tool. The password option would
have added a setting and a reset surface; it is not taken.

**Principle 9, nothing wasted.** The phone's decision slot is read only while a request is held, and
the full input of a request is sent once, not in every status write. Versioned objects need the
noncurrent-version rule, or storage grows. The bar never polls by `curl` once a second.

**Principle 11, a tight security core.** Pairing, device keys, the phone registry, the lingering-tab
rules and decision verification belong in one bridge module (`bridge/trust.ts` or similar) with the
shared statement functions in contracts, and nothing else verifies signatures.

**Invariants.** MCP/CLI parity holds. The setup choice holds, with the CLI path's sandbox lines now
documented. The Consent and Loopback invariants change as written above; those changes are the
maintainer's.

## Reading this as an attacker

A pass over this spec looking for ways in, with what it added:

- **Framing the page to steer the code field or clicks:** added frame refusal headers.
- **A cached or stale page:** added `Cache-Control: no-store`, and protocol 2 closes old pages.
- **Racing codes into existence from a browser:** only presses at Claude Code mint codes.
- **The code reaching a file:** the bar line instead of `$.ui.log`; `vox link` prints it only to a
  TTY; codes kept out of state, events and `doctor`.
- **Claude seeing the code:** kept out of the transcript, the envelope and every tool result; the
  permission rule must stay `Bash(vox say:*)`.
- **A stolen browser credential:** there is none in storage; the page proves itself by signing, and
  a key cannot be copied out. The call ticket lives only in one document's memory and can only
  rejoin or hang up its call.
- **Squatter storage, permissions and service workers:** named, with the microphone grant and a
  lingering tab that rides the user's next pairing (found by the re-review). Now: one page
  connection per call, the idle pause, page-minted links only on the call's connection, and
  eviction by Agent Vox's worker, which also replaces a foreign worker on the real page's next load.
  The residual is named: an `about:blank` window eviction cannot reach, and the grant.
- **A riding tab minting a phone link between calls:** page-minted links only from the connection
  holding a call, and every mint is shown in the bar.
- **A second tab during a call:** refused without a fresh code, and the bar says so.
- **Approving something other than what was received:** the device signs its own digest of the full
  input it received, and the bridge checks it against the payload; hidden characters are drawn;
  every field but one is shown, unknown ones included.
- **Approving a huge input nobody read:** the size is on the screen and the whole input is one tap
  away; how much to read is the user's choice. Over the 8 MiB cap nothing can approve it.
- **Claude's wording on the tap screen:** Bash's `description` is the one hidden field.
- **Replaying or moving a tap:** run, request, nonce, session, tool, digest, expiry and single
  acceptance; a stale decision slot is ignored; a tap on a replaced screen is refused.
- **A spoken description outliving its request:** the bridge withdraws it when the request ends.
- **A rejoin link as a free credential:** it is accepted only with a signature from the device that
  joined.
- **A leaked link holder following or steering the joined call:** found to work in the shipped
  code, fixed by #52; from stage 6 control and decisions are signed by the joined phone.
- **A remembered phone's key used from a hostile bucket object:** needs a live link as well; named,
  with the dedicated bucket and Forget all as the answers.
- **A remembered phone added behind the user's back:** only the phone that typed the code can tap
  Remember, through its signed control object; the registry is the user's own file.
- **A pocket press stopping Claude:** two presses on two separate targets, and the sheet closes
  itself.
- **A code with a leading zero:** strings everywhere, never numbers; tested on the page and phone.
- **Guessing two codes at once** (a laptop code and a phone code open together): each code has its
  own 5 attempts, so the bound is 10 guesses while both are open, still loud.
- **Logging in with someone else's device id:** the id is only a lookup; login needs a signature
  over a fresh nonce, which only the key can make.
- **A writer swapping the phone page:** version pin, required from stage 6; the residual of another
  object on the same origin is named.
- **A deny forged to cancel work:** denials are signed too.
- **Socket permissions:** the design relies on the directory, checked with its parent.
- **Symlink games on `~/.agentvox` or `run/`:** `lstat`, owner and mode checks on both, refuse rather
  than repair.
- **Unpaired connection floods:** a cap of 8 that evicts the oldest, and closing idle ones.
- **A sandboxed Claude reaching the socket:** governed by the sandbox; the documented step excludes
  only `vox say` and `vox doctor`, run on their own, in user settings, never `allowAllUnixSockets`;
  `vox link` stays sandboxed.
- **A password as a shortcut:** weighed; a squatter could phish it through autofill.

## Decisions taken

| Question                            | Decision                                                                                                                                                                                 |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What ships first                    | The private socket (stages 2 and 3) first; the page pin (stage 1) in parallel, whenever ready                                                                                            |
| An unversioned bucket               | Works with a warning through stage 5; required from phone pairing (stage 6)                                                                                                              |
| A squatter's lingering tab          | One page connection per call, the idle pause, and automatic eviction of other tabs at pairing and call start, with no prompt (stage 4); the OS holding the port stays the later full fix |
| A request too large to show at once | Always readable in full and approvable on the phone: start and size, then everything one tap away; Approve not gated on scrolling; the decision binds the full input's digest            |
| Spoken stop and hang-up             | Kept. No new Stop button: tap the working ring, then confirm. Hang up keeps its button                                                                                                   |
| Lasting phone trust                 | Remembered phones, designed now (Part 5), right after phone pairing, and urgent                                                                                                          |
| Windows                             | Unsupported, said plainly; proper support is its own future work                                                                                                                         |
| The phone's one step                | A typed six-digit code                                                                                                                                                                   |
| Approvals outside a call            | Only during a call                                                                                                                                                                       |
| The first Call of a run             | Type the code, on a numeric keypad; no ticket in a URL                                                                                                                                   |
| The sandbox exclusion               | `vox say *` and `vox doctor`, with the `Bash(vox say:*)` allow rule, in user settings                                                                                                    |

## Open questions

Each changes what a user can do or what they risk.

1. **How long a call holds a permission request.** Today 60 seconds, inside the hook's 70-second
   timeout, which the plugin sets. (a) Keep 60 seconds. _Claude waits at most a minute; a long
   request read on a walk may not be finished in time, and then goes to the terminal._ (b) 3 minutes
   during a call (the hook's timeout raised to match). _Time to take the phone out and read; Claude
   waits longer for an answer, and someone at the desk uses **Answer in the terminal** to skip the
   wait._ Recommendation: (b).
2. **The idle pause and the remembered-phone lapse.** (a) 15 minutes and 30 days, as written. _A
   lingering tab is out within 15 minutes of the last use; the user types a code for any call after a
   15-minute gap; a phone unused for a month needs the code again._ (b) 60 minutes and 90 days.
   _Fewer codes; a lingering tab can stay in four times as long, and a forgotten phone stays trusted
   longer._ Recommendation: (a).
