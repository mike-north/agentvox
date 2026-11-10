# Local trust: pairing, device keys and signed approvals

Status: **draft design for Mike's review.** No code accompanies it, and approving it authorizes no
implementation. Each stage in "Delivery" is built only when scheduled.

Scope, from the decision log: D21 item 1 (local callers prove they are the user with a per-run
pairing code shown in the chat), D21 item 4 (pin the phone page; confirm a phone before it takes
the call; device trust later), D24 (permissions are approved by a signed tap on a paired device,
never by voice), D26 (one trust design: device binding, a pinned phone page, the true command on
the tap screen), D33 (the reply token's route and the request claim go behind the user's
credential), D35 (a username and password weighed as an option), D36 (screen observation is out of
scope; short lifetimes; one light phone step) and D37 (no decision playback).

It answers findings 1 and 2 of the 2026-11-09 security review, finding 4 for approvals, and the
page-swap and leaked-link halves of finding 8. Findings 3, 5, 6, 7, 9 and 10, and the parts of 1
and 4 listed in D20, are fixed elsewhere; this design assumes those fixes, in particular
**exact-origin checks and `127.0.0.1` as the only host (D20 item 1, PR #39)**, `0700`/`0600`
permissions on `~/.agentvox` (D20 item 4), a validated `VOX_PORT` (D20 item 5, PR #42), silent
command hooks (PR #40) and the reply token (D31, D33).

Paths are relative to the server package unless they say otherwise. **[Unverified]** marks a
claim about a platform, browser or host that was reasoned from documentation or code, not tried.
**[Tried]** marks one that was run, with where.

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
3. **A phone link joins one phone, once, with one light step.** Minting a link shows the QR code
   and, beside it and in the bar, a six-digit phone code; the phone page asks for it before the
   call starts (the recommended step, question 8). A link that leaks without the screen (a
   clipboard manager, a pasted message) is worth nothing without the code. Once a phone has joined,
   the call belongs to that phone's key: nobody else holding the link can follow or steer it.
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
   port 7331 receives a hook, a spoken request, a reply token or a permission.

That matches the behavior D26 asked to confirm, with two refinements:

- The phone's one step is a decision for Mike (question 8): a typed code, which is this design's
  recommendation and is what item 3 describes, or D21 item 4's "phone joining, allow?" press on the
  laptop. Never both (D36).
- "A URL is disposable" is exactly true for the laptop page (the URL holds nothing). The phone link
  still holds the mailbox key, because the link is how the phone finds and decrypts its mailbox;
  what changes is that holding the key no longer lets anyone join, follow or steer a call.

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
- **Decision statement:** the exact bytes a paired device signs to approve or deny one permission
  request.
- **Reply token:** the per-call token of D31 that proves a `say` comes from the main agent. It is
  separate from everything here; see "Composing with the reply token".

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
| **Someone who can see or capture the user's screen**           | a shared screen in a meeting, a photo, a screen recording, a camera           | **No: an accepted risk (D36).** See below                                                        |
| A principal with write access to the bucket                    | another IAM user, a leaked AWS credential                                     | Yes, for swapping the page (finding 8, bucket writer)                                            |
| A sandboxed command running as the user                        | Claude's Bash tool under Claude Code's sandbox                                | Governed by the sandbox's own policy, not by this design: it runs as the user's uid (see Part 1) |
| A process running as the user                                  | Claude itself via unsandboxed Bash, a malicious npm postinstall, an extension | No: it is the user (see "What remains open")                                                     |
| Root, or physical access to the unlocked laptop                |                                                                               | No                                                                                               |

The trust root is the OS account. Whoever can act as the user's account (read their files, open
their sockets, see their terminal) is the user. Every mechanism below either uses the OS to prove
that directly (the socket) or carries that proof to a party the OS cannot vouch for (the browser).

### Accepted risk: screen observation

Mike: "if somebody can monitor the screen, it's pretty much game over anyway." Anyone who can see or
capture the user's screen while the user works can read the chat, the bar's codes, the QR code and
the tap screen, and is outside what this design defends. Nothing here is added, or kept, only to
beat a screen observer: the phone code may be drawn beside the QR code, and the phone's step is
chosen against links that leak without the screen.

What keeps that tolerable is that every captured secret dies quickly: "a security camera video
would be useless within minutes." The next section lists each lifetime.

### Lifetimes a captured link or code can use

| Secret, as captured                                         | Lifetime                                                                                                            | What it gives after that                                                                                                                  |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| A laptop pairing code                                       | 3 minutes, one success, 5 wrong tries                                                                               | Nothing: withdrawn                                                                                                                        |
| A phone code (question 8's recommended step)                | 3 minutes, one success, 5 wrong tries                                                                               | Nothing: withdrawn                                                                                                                        |
| A phone link: the page URL                                  | 15 minutes (`MAILBOX_URL_TTL_MS`), shorter with a short AWS credential                                              | Nothing: the page copy, and the sealed routes in it, can no longer be fetched                                                             |
| A phone link: joining                                       | Today one offer, ever (`ATTEMPTS_PER_LINK = 1`); from stage 6 one accepted offer, with wrong-code retries before it | Nothing once a phone joined: the offer poll has stopped                                                                                   |
| The link's call-time routes (status GET, control PUT)       | 12 hours (`STATUS_URL_TTL_MS`), sealed into the page copy                                                           | **A bug in the shipped code** (below), fixed by binding the routes to the joined phone (in review): then nothing to anyone but that phone |
| A reply token shown in the chat (plugin absent or old, D33) | The call                                                                                                            | Until stage 3, a `say` for that call from any local caller that has it; from stage 3, only through the socket; nothing once the call ends |
| A rejoin link (no-screen decision 6, when built)            | The rejoin window                                                                                                   | From stage 6, nothing without the joined device's key                                                                                     |
| A tap screen, read off the screen                           | the 60-second hold                                                                                                  | Nothing: a decision needs the device's non-extractable key                                                                                |

**The 12-hour routes are a bug in the shipped code, not an accepted risk** (D36). Found while
writing this section and reproduced with a regression test outside this docs PR; it is fixed by
binding the routes to the joined phone (in review):

- every holder of a link who opens its page within the 15 minutes gets the same sealed routes,
  including a status GET and control PUT presigned for 12 hours (`mailbox.ts`, `mint`);
- the status and control objects are sealed only under the link key (`call-objects.ts`), and the
  phone's control object carries no claimant binding, so the bridge applies any object that opens
  under that key (`#readDesired`);
- so after the user's phone has joined, a second holder can read the call's `remote-media` state
  (session label, directory and id, a held permission's description) and mute or hang up the
  user's call until it ends. The test shows both.

What a spent or expired link does **not** give, by the same code: a **later** call is safe, since
each mint draws a fresh mailbox id and key (`newMailboxId()`, `newKey()`); the old call's control
object is never read after the call ends (`#endRemote`); and a link first opened after 15 minutes
cannot fetch the routes at all. One residual stays until the fix: the old call's final status
object stays readable through its 12-hour URL.

The fix's direction, which this design requires and stage 6 completes: the call-time objects belong
to the joined phone, not to the link. Sealing them under a key only the accepted offer carried
closes the bug now, before any stage here. From stage 6, the phone's control and decision objects
are also signed by its device key.

### What closes, mapped to the findings

| Exploit step in the review                                                                  | Closed by                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1.1 A localhost page opens the socket as `media` and reads the state                        | A page on another origin: #39's exact origin, already shipped. A local process forging the origin: the release carrying stages 4 and 5 (an unpaired connection gets nothing; TCP serves only the page) |
| 1.2 It sends `call.start` and takes the call                                                | Same: #39 for other origins; stages 4 and 5 for local processes                                                                                                                                        |
| 1.3 Its audio approves a permission                                                         | Approvals need a signature from a paired device; speech approves nothing (stage 7)                                                                                                                     |
| 1.4 A local process posts `say` with no Origin                                              | `/api/tools/say` is served only on the user-only socket (stages 3, 5)                                                                                                                                  |
| 1.5 A local process claims the user's spoken requests                                       | `POST /api/requests/claim` leaves TCP in stage 3 (D33); the rest of `/api/requests/*` at stage 5                                                                                                       |
| (after the review) A local process that knows the session id fetches the call's reply token | `POST /api/reply-token` only on the socket, from stage 3 (D33)                                                                                                                                         |
| 1.6 A spoofed permission-request hook                                                       | `/hooks/*` only on the socket (stages 3, 5)                                                                                                                                                            |
| 1 (not run) `remoteLink.mint` as a launcher; `session.bind` to any session                  | Launcher and control roles only on the socket; on TCP only a paired page, as `media` (stages 4, 5)                                                                                                     |
| 2.2 A squatter on 7331 receives every session's hooks                                       | Hooks go only to the socket; the hook script never falls back to TCP (stage 3, on #40's command hook)                                                                                                  |
| 2.3 It answers a permission hook with "allow"                                               | Same: the squatter is never asked                                                                                                                                                                      |
| 2.4 It answers the bar's poll and claim, submitting prompts as the user                     | The bar polls and claims only over the socket (stage 3)                                                                                                                                                |
| 2.5 Call opens the browser on the squatter                                                  | The bar decides "running" only from the socket, and opens the page only when the socket's bridge reports it holds 7331 (stage 3)                                                                       |
| 2 variant: a listener on `[::1]:7331`                                                       | D20: `127.0.0.1` only, and nothing we ship opens `localhost`                                                                                                                                           |
| 4 Approval phrase steered by injected text                                                  | No phrase approves anything (stage 7)                                                                                                                                                                  |
| 8 Bucket writer replaces `index.html` under a live link                                     | The link pins the object version (stage 1)                                                                                                                                                             |
| 8 Link holder, link leaked without the screen, joins first                                  | The phone's one step (stage 6; question 8)                                                                                                                                                             |
| 8 Link holder follows or steers the call after the phone joined                             | The mailbox lifetime fix (now, outside these stages); device-signed control objects (stage 6)                                                                                                          |
| 8 Screen observer                                                                           | Not closed: accepted (D36)                                                                                                                                                                             |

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

| Path                          | Mode                                                  | Created by           | Holds                      |
| ----------------------------- | ----------------------------------------------------- | -------------------- | -------------------------- |
| `~/.agentvox/`                | `0700` (D20 item 4), owned by the user, not a symlink | the bridge           | config, logs               |
| `~/.agentvox/run/`            | `0700`, owned by the user, not a symlink              | the bridge           | sockets of running bridges |
| `~/.agentvox/run/<port>.sock` | created under `umask 077`                             | the bridge, at start | nothing: an endpoint       |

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
`curl` process, about 60 a minute all day in every session, which D22 rejected. So:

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
- nothing in the plugin **trusts** anything read from TCP 7331. One TCP read remains:
  `start-bridge.sh` probes TCP `/api/health` when no socket answers, only to avoid starting a second
  bridge beside an old one and to name it (see Migration). It sends nothing and acts on nothing it
  reads there except "do not start";
- the bar opens the page only after the socket's bridge reports `tcp: "listening"` on its port;
- the bar treats a TCP-only bridge (an old version) as not running, and `vox doctor` names it.

### MCP/CLI parity and the setup choice

Parity holds: `say` and `doctor` keep one schema in `tools.ts`, and both surfaces move to the socket
in the same change, with the same results and exit codes. Neither path gains an authentication
token, a new variable or a new permission rule. (The reply token of D31 is a separate requirement on
`say`, on both paths; see the next section.)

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
  (A ticket minted by the Call press itself is weighed under "Options considered" and put to Mike as
  question 11.)
- The code travels only in a `pair` frame on the surface WebSocket, which only a page on the exact
  bridge origin can open (D20). A hostile site can navigate a tab to the page; it cannot fill in or
  submit the field, and the page it opens is the unpaired one.
- The field is `inputmode="numeric" autocomplete="one-time-code"`, six digits, and submits itself on
  the sixth. On the laptop the typing is the user activation the page needs to start audio; the
  call starts as it does today.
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

1. The page opens `/api/surface` and sends `hello` with its device id.
2. The bridge sends `challenge { nonce, run }`.
3. The page signs `{ kind: "agentvox.surface-login", run, nonce, device }` and sends it.
4. If the device is registered in this run, the connection is paired and gets state. Otherwise the
   bridge sends `unpaired { offer }` and the page shows the code form.

So no bearer credential is stored anywhere. Reloads and reconnects within a run are free; any tab
in the same browser profile shares the key and needs no code. That includes any document still open
on the origin, whoever served it: see "A lingering tab from a squat" below. A tab whose key the
page cannot read (private window closed and reopened, site data cleared) is a new device and pairs
again.

The one exception is leaving: today the page posts `call.hangUp` with `keepalive` as it unloads,
and a signature cannot be awaited during `pagehide`. After login the bridge gives the page a
**leave ticket**: a random value good only for `call.hangUp` of this page's call, only while that
call is up, sent as `Authorization: Bearer` on that one POST. Stolen, it can only hang up a call.

### What an unpaired connection gets

Nothing but the pairing exchange. It is sent no state (not the session's label, directory, call
phase or a permission), no events, no captions; its only accepted frames are `hello`, the login
answer and `pair`; any `command` is refused `unpaired`. At most 8 unpaired connections are kept;
when a ninth arrives, the **oldest** unpaired one is closed, so a page the user has just opened
always gets a slot and a reconnect loop cannot hold all eight while a code is open. An unpaired
connection stays open while the user types, and is closed 30 seconds after any code it could use
has gone.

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
the run, the phone's included, and closes their connections, ending a call a paired device holds.
There is no per-device revoke: the run's devices are few and short-lived, and Unpair all plus a new
code is the recovery.

### What a reconnect, a reload, a restart or a lost device cost

| Event                                                | Costs the user                                                                                                                                                                                      |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Page socket reconnect (network blip, sleep)          | Nothing: the page signs the new challenge                                                                                                                                                           |
| Page reload, a new tab, the same browser             | Nothing                                                                                                                                                                                             |
| Another browser, a private window, cleared site data | One code                                                                                                                                                                                            |
| Plugin reload, `/clear`, resume                      | Nothing: the bar reaches the socket again. A code it was showing is lost; Pair a page shows a new one                                                                                               |
| Bridge restart                                       | One code on the page. The call ended with the old run, as today. Terminal callers: nothing                                                                                                          |
| Bridge upgrade                                       | As a restart                                                                                                                                                                                        |
| Phone call drop                                      | The rejoin link (no-screen decision 6) is claimed by the same device key: no code (Part 4)                                                                                                          |
| Phone lost or stolen mid-call                        | Press **Hang up** on the laptop (or **Unpair all**). The phone's key was registered for that link's call only, so afterwards it approves nothing and joins nothing; a new link needs the step again |

### What a port squatter can do to the origin

A loopback origin belongs to whoever serves it, so another account that holds TCP 7331 while the
bridge is down can reach the user's browser storage and grants through it (question 2):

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
the same IndexedDB key, and is logged in as the paired device. It then gets state and the tap
screen, can start and hang up calls, and can send `permission.decide`, because acceptance rule 2
("its own paired connection") is met by any connection of that device. No "2nd device paired" line
appears, since the device id is the same. With the origin's microphone grant it can also listen,
for as long as the tab stays open, whether or not any bridge is running.

So a registration that dies with the run limits only a squatter that kept the storage and closed
its tab: it cannot present the key to a later run on its own. Against a lingering tab, per-run and
remembered-across-runs pairing differ only in whether the tab waits for the user's next code. The
service-worker kill switch below does not touch such a tab either, since it acts on a navigation.
The options that do close it all cost the user something, so they are question 2: keys held only
in each tab's memory, a new port each run, the OS holding the port, or only making a second login
visible.

Pairing still lasts for the run, in this browser, by default. Remembering a device across runs
would save the per-run code; against a lingering tab it changes little. It is not proposed here,
and Mike can ask for it.

### The service-worker kill switch

The bridge never registers a service worker, so any registration on its origin is foreign. Browsers
re-fetch a registered worker's script on navigation (the soft update), and that request carries the
header `Service-Worker: script`. So **by default**, the real bridge answers **any** request carrying
that header, at any path, with a worker that calls `skipWaiting()`, then
`self.registration.unregister()`, then reloads the pages it controls with `clients.matchAll()` and
`WindowClient.navigate(url)`, since a worker cannot reload a page any other way.

That removes a poisoned worker **within 24 hours, and often on the next navigation** after the real
bridge returns. A squatter can register with `updateViaCache: "all"` and serve its script with a
long `Cache-Control: max-age`; the update check may then be answered from the HTTP cache until 24
hours have passed since the last check, when browsers must go to the network. A structural test
asserts that a request with the header gets that script and one without it does not.

@see https://w3c.github.io/ServiceWorker/#soft-update ,
https://w3c.github.io/ServiceWorker/#service-worker-script-request ,
https://w3c.github.io/ServiceWorker/#dom-serviceworkerregistration-updateviacache

## Part 3. The pinned phone page

D21 item 4 asked for this now, and D26 makes it part of the trust design. It stands alone and is
**stage 1** of the delivery plan.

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
pins everything it runs. The other objects (offer, answer, status, control, and the decision slot of
Part 5) are sealed with AES-GCM under keys a bucket writer does not hold, so a swapped object fails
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
a never-versioned bucket and for a suspended one). Stage 1 **keeps minting**, unpinned, and says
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
without the link's key and the phone step, and its signatures bind request ids it can only learn
from a live, sealed mailbox. The documented answer is a dedicated bucket with a single writer (D21
item 4); `docs/phone-link.md` must say that the bucket's write access is part of the phone's trust.

## Part 4. Pairing a phone

### One light step (D36)

A phone joins with exactly one step beyond scanning, chosen against a link that leaks **without**
the screen. Two candidates do that; the design builds one, never both, and question 8 puts the
choice to Mike:

| Step                                                   | What the user does each time                                                                                                            | Against a link leaked without the screen                                                                                                                                                          |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **(a) A phone code** (**recommended**)                 | Scans the QR code, then types the six digits shown beside it (and in the bar) into the phone, which then shows **Start call**           | Closed: the holder has no code. If the holder races the user's own phone, the phone that typed the code is the one bound, so a race fails closed without the user having to tell two phones apart |
| (b) D21 item 4's "phone joining, allow?" on the laptop | Scans the QR code, taps **Start call** on the phone, then presses **Allow** in the bar or on the page when "A phone is joining" appears | Closed when the user would not expect a phone. If the holder joins while the user is joining their own phone, the user sees a prompt they expect and may allow the wrong phone                    |

The recommendation is (a): it binds the specific device that proved it saw the laptop, it reuses the
laptop's pairing mechanism unchanged (same code rules, same bar line), and it works the same when
the link was sent to the phone as text. Its cost is six digits typed on the phone per new link,
against (b)'s one press on the laptop. A rejoin after a drop needs neither (below).

The rest of this part describes (a). Under (b), the phone's offer carries its public key without a
code, and the laptop's **Allow** registers that key; everything after joining is the same.

### At mint, under (a)

Minting a link (`vox link` over the socket, or a paired page's link button) also mints a phone code
with the same rules as the laptop's (six digits, 3 minutes, 5 wrong attempts, single success). It
is shown where the link was asked for: in the bar of the session (with the link's existing line) and
on the paired page's link panel, beside the QR code (D36 accepts that), never inside the QR code or
the link. `vox link` prints it beside the link only when its output is a terminal; piped or run by
Claude through Bash, it prints the link and tells the user to read the code from the bar, so the code
does not land in a transcript the model reads.

### On the phone

The phone page reads the link as today, makes or loads its device key, and asks for the code. The
sixth digit submits the code; it does **not** start the microphone. The phone then shows **Start
call**, and that tap starts the microphone and `AudioContext.resume()`, since iOS Safari needs a
user gesture for audio and an auto-submitted field is not a dependable one.

The sealed offer gains `{ code, publicKey, proof }`, the proof signing the mailbox id, the attempt
and a digest of the SDP offer. The laptop checks the code and the proof before it calls OpenAI:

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

So the link alone carries no authority (D26). A holder of a leaked link can still write wrong offers
into the one offer slot: five withdraw the code, and any one can overwrite the user's correct offer
before the laptop reads it. That is loud (the bar shows the wrong codes) and only a denial of
service; the user mints a new link.

### Afterwards: the call belongs to the joined phone

Every phone object that matters is bound to the phone that joined:

- **Status** (the bridge's state for the phone, which from stage 7 carries the held permission's
  full input) is sealed for the joined phone only. The mailbox lifetime fix does this first, under a
  key only the accepted offer carried.
- **Control** (mute, hang-up, and the new stop) and the **decision** slot of Part 5 are signed by
  the phone's device key, statement binding the mailbox id and `seq`. A link holder has nothing to
  write that the bridge will act on.
- **A rejoin offer** (no-screen decision 6) is accepted only with a signature from the device key
  that joined the call. That gives the rejoin link no authority of its own, and makes a drop
  recoverable without the step, which matters most away from the screen.

Lasting phone trust across links (D21 item 4's "later: pairing for trust") is not designed here. It
would be a device registry in `~/.agentvox` that lets a known key skip the step on a new link, with
a list and revoke surface. The key format and the signed-offer step above are what it would build on
(question 6).

## Composing with the reply token (D31, D33)

The reply token of D31 proves a `say` comes from the main agent: the mod appends it to the
transcript as a hidden row at call start (and after compaction), and the bridge accepts a `say` only
with it. It and this design answer different questions, and both hold from stage 3:

- **Orthogonal proofs.** The socket proves the caller is the user's OS account; the token proves
  possession of the main session's transcript. `say` needs both from stage 3, on the MCP and the CLI
  path alike. Neither replaces the other: the socket does not stop a subagent or injected text that
  runs `vox say`; the token does not stop another account or a squatter.
- **The token's route is socket-only from stage 3 (D33).** `POST /api/reply-token` and
  `POST /api/requests/claim` leave TCP in stage 3, ahead of the general closure in stage 5. The bar
  is their only caller and it uses the socket from that stage. D33 asked for "behind the pairing
  credential in stage 1"; in this design the user's credential for terminal callers **is** the
  socket, so stage 3 is the first stage that has one. There is no pairing-credential file for the
  token spec's "pairing credential" to name. The other order is question 12.
- **Pairing events do not mint or retire the token.** Page login, reconnects, a new device pairing
  and **Unpair all** leave the token as it is, except where they end the call: D31 retires the token
  at hang-up, a replaced call and a re-bind, and Unpair all ends a call a paired device holds.
- **A phone rejoin.** Whether a rejoined call (no-screen decision 6) is the same call or a replaced
  one, for the token, belongs to the reply-token spec. Either answer composes: the rejoin is signed by
  the joined device, and the mod re-appends a token silently if a new one is minted.
- **Two version-skew messages coexist.** D31's `reply-token-refused` (403) and stage 5's 404 body for
  a removed TCP route can both reach an old client. Both tell the user to update the plugin and
  restart Agent Vox, so the user sees one instruction either way.
- **Kept apart.** The token, like the codes, never enters state, an event-log line, `doctor`'s
  output or the page.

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
- **The page signs the input it received.** The page computes `inputDigest` itself from the `input`
  it received, with the same canonical form as the bridge (one function in `@agtvox/contracts`), and
  signs that. The bridge compares it with its own digest of the payload. That proves the device and
  the bridge hold the same input, so an input altered in transit fails. It does not prove the
  renderer drew every field: the hide-list and the renderer tests (every non-hidden field, including
  an unknown one, is drawn) carry that half.
- **Too large to show in full means no Approve.** Above a display limit (64 KiB of input), the
  screen shows what fits, says `Shown in part: 64 KB of 310 KB`, and offers only **Deny** and
  **Answer in the terminal** (question 4).
- **One request at a time.** A second request while one is held is released to the terminal, as
  today.
- **No "always allow".** A tap approves this call once. Changing permission rules stays in Claude
  Code.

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
  (principle 9); the phone learns the pending request from its status object, which now carries
  `permission` for the joined phone.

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
tap is its own confirmation (D37). If the user says "yes", it answers "Tap Approve on your screen; I
can't approve by voice."

### Stop and hang-up

Both grant nothing (stop interrupts Claude; hang-up ends the call), so a press is enough and the
laptop page needs no signature for them. The page and phone gain a **Stop Claude** button beside
**Hang up**, sent as a command on the paired connection; the phone's travel in its control object,
which is signed as above so that a link holder cannot write them. Both **keep their spoken
triggers**: away from a screen, "stop" by voice is the fastest safety valve there is, and the worst
an injected phrase can do with them is end work or a call. D20 item 7's refusal of `say` text that
contains a trigger phrase stays for exactly that reason. The mode-switch phrases of the no-screen
design are unchanged.

## Options considered

### A username and password on the web UI (D35)

Mike asked whether a simple username and password on the web interface would be enough. Weighed as
an option, not a build order, finding by finding:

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
setting, so it falls under the preferences gate, which no setting passes before Mike's preferences
design conversation.

Compared with the pairing code, which is a one-time password shown in the chat: the code needs no
setup, cannot be forgotten, dies in minutes, cannot be phished by a squatter, and binds a device
key. **A password is not a quicker first stage.** It closes none of the terminal-caller findings, so
the socket is still needed; for the browser it duplicates stage 4's work with a weaker secret, and it
would be removed again when pairing lands.

### A single-use ticket minted by the Call press

A code in a URL is ruled out above because a hostile site can navigate a tab to the page. That holds
for a standing code. It does not cover a **ticket minted by the Call press itself**, handed to the
browser the bar opens in the URL's fragment, dead once redeemed or after a few seconds. A hostile site
cannot know it, and it would keep the first call at one action (Call opens a page that is already
paired), which bears on principle 10 and on the one make-the-call action. Its costs:

- the URL briefly appears in the `open` / `xdg-open` argv, which other accounts can read on some
  systems **[Unverified per platform]**;
- the URL sits in browser history, dead;
- it contradicts D26's literal "until it pairs with the code shown in chat".

Those make it a product choice: question 11.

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
  the CLI path, as above.

### The no-screen design

- **Choice 4** ("keep today's spoken consent for now; the codeword and the trigger phrases stay")
  is superseded by tap approval. Section 4's "Knowing what you are approving" is answered by the tap
  screen rather than a longer spoken description, and its "Speech that is not a decision" concern
  goes away for approvals: background speech can no longer approve anything.
- **Choice 3** (unanswered requests go to the terminal dialog in both modes) holds unchanged, and is
  what "no paired device in reach" means: the hold expires and the terminal asks.
- **The gaps table** gains a row: pairing needs a screen once per run.
- **Decision 6** (rejoin link) is strengthened: the rejoin offer is signed by the device that joined.
- Nothing here adds decision playback (D37): a tap is its own confirmation, and the voice model does
  not read it back.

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

The verbatim spoken question and approval read-back floated by voice are not built (D24, D37).

## What remains open

Honest about what a design on a single OS account cannot do.

**Anything running as the user can do everything the user can.** It can open the socket and act as
any terminal caller, read the user's browser profile, type into the terminal, and drive a paired
browser. That includes Claude itself: in a session with permissive Bash rules, bypass mode, or a
sandbox that excludes `vox` or allows the socket, a prompt-injected Claude can reach the socket, and
it can use browser automation (Claude in Chrome) to tap Approve on a paired page. Agent Vox cannot
defend against its user's own processes; Claude Code's permission rules and sandbox are the control
there. A browser extension with access to all sites is in the same position for the page.

**Anyone who can see or capture the screen** is out of scope (D36), protected against only by the
short lifetimes listed in the threat model.

**Other accounts and containers can still:**

- **Squat TCP 7331 while no bridge runs.** They receive nothing from the plugin or the CLI, but the
  bridge then cannot serve its page (`port-in-use`), so the user cannot call until it is freed: a
  denial of service.
- **Poison the page's origin** if they hold the port while the user's browser loads it. Any web
  content they can influence can make the browser load it (a pop-up or a navigation), so this needs
  no stale tab. Their script runs on `http://127.0.0.1:7331` and can:
  - **ride the user's next real pairing** while its tab stays open, logging in with the profile's
    key once the user pairs the real page, and from then on reading state, seeing the tap screen,
    approving, and starting or ending calls (Part 2, "A lingering tab from a squat");
  - **listen**, with the microphone grant the user gave the real page, for as long as its tab stays
    open, with or without a bridge;
  - register a service worker, which the kill switch removes within 24 hours, often on the next
    navigation.

  A user who types a fresh code into the poisoned page has also paired the attacker's script. The
  bar never opens the page unless the socket's bridge holds the port, but it cannot stop other web
  content from opening it. The options that would close it cost the user something, so they are
  question 2.

- **Phish the code** with a page on another localhost port that imitates the pairing form. The bar's
  line says to type it only on the page at `127.0.0.1:7331`, and every successful pairing is
  announced in the chat with **Unpair all**.
- **Burn codes** by guessing wrong five times while a code is open. Loud, and a denial of service
  only. A holder of a leaked phone link can do the same to the phone code, or overwrite the user's
  offer, through the link's offer slot (Part 4).
- **Open unpaired connections.** The oldest is evicted when a ninth arrives, so this cannot hold
  the user's own page out.

**Bucket writers** can still serve hostile HTML at another key on the bucket's origin and use the
phone's key from it if the phone opens that link (Part 3).

**Untouched by this design:** finding 4's influence on what the voice model _says_ (it can still be
steered to describe a request misleadingly; the tap screen shows the truth), physical voice
injection into the microphone (it can stop or hang up, no longer approve), and Windows (question 7):
there, Node's `listen(path)` makes a named pipe, not a socket file `curl --unix-socket` can reach,
so with no TCP fallback Windows terminal callers stop reaching the bridge at stage 3.

## Wire changes

### Listeners and routes

| Route                                     | TCP `127.0.0.1:<port>` (from stage 5)                                                   | Socket `~/.agentvox/run/<port>.sock`           |
| ----------------------------------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `GET /`, page assets                      | Yes, with `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `Cache-Control: no-store`  | No                                             |
| Any request with `Service-Worker: script` | Answered with the kill-switch worker                                                    | No                                             |
| `GET /api/health`                         | Yes: `{ version, run }` only, so `vox doctor` can tell a foreign listener from this run | Yes                                            |
| `/api/surface` (WebSocket)                | Yes: challenge, then pairing or login; unpaired connections get nothing else            | Yes, for terminal surfaces (`vox watch` later) |
| `POST /api/surface/commands`              | Only with a leave ticket, only `call.hangUp`                                            | Yes, as today                                  |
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
404 with `{ "error": "This Agent Vox takes terminal callers on its local socket; update the vox plugin and restart Agent Vox." }`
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
- Shared functions: `canonicalJson` (RFC 8785), `permissionInputDigest`, `decisionStatement`,
  `surfaceLoginStatement`, `bridgeSocketPath(home, port)`, and the signing parameters
  (`{ name: "ECDSA", hash: "SHA-256" }`, P1363 signatures).
- Mailbox (link version 4): the offer gains `{ code, publicKey, proof }` (question 8 (a)) or
  `{ publicKey, proof }` (question 8 (b)); the answer gains `refused: "wrong-code"`; the phone's
  routes gain `decision`; status is sealed for the joined phone only; the phone's control object
  gains `stop` and is carried as `{ statement, signature }` under the phone's device key, the
  statement binding the mailbox id and `seq`.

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

| What happened                                                    | Where                            | Message                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------------------- | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `~/.agentvox` or `~/.agentvox/run` not private or not the user's | bar, log                         | `Agent Vox won't start: ~/.agentvox/run must belong to you and be private (chmod 700 ~/.agentvox/run).` (or the same for `~/.agentvox`)                                                                                                                                                                                                                   |
| Socket path too long                                             | bar, log                         | `Agent Vox won't start: the socket path in your home folder is too long for this system.`                                                                                                                                                                                                                                                                 |
| Port taken by another program                                    | bar, doctor                      | `Port 7331 is in use by another program, so the call page can't open. Close it, then press Call.`                                                                                                                                                                                                                                                         |
| An older bridge holds the port, with no socket                   | bar, doctor                      | `An older Agent Vox is running and this plugin can't reach it. Restart it to update.`                                                                                                                                                                                                                                                                     |
| New bridge (stage 3 on), old plugin                              | voice, doctor                    | The voice agent says the request did not reach Claude Code. `vox doctor`: `The vox plugin in "<session label>" is older than Agent Vox, so spoken requests can't reach it and Claude's replies are refused. Update the plugin and restart Claude Code.`                                                                                                   |
| Claude Code older than the stage-3 minimum                       | bar                              | `Agent Vox needs Claude Code 2.1.317 or later. Update Claude Code to use voice here.`                                                                                                                                                                                                                                                                     |
| `vox` blocked by Claude Code's sandbox                           | `vox` (as "not running"), doctor | doctor (the bridge may well be running; the sandbox is the likely cause): `Claude Code's sandbox may be blocking vox. In ~/.claude/settings.json, add "excludedCommands": ["vox say *", "vox doctor"] under "sandbox" and allow Bash(vox say:*), then run vox say as a command on its own. If a managed policy forbids exclusions, use the MCP say tool.` |
| Windows, from stage 3                                            | `vox`, doctor                    | `Agent Vox's terminal commands don't work on Windows yet.` (question 7)                                                                                                                                                                                                                                                                                   |
| Code wrong, expired, burned, bridge restarted                    | page, bar                        | the pairing table                                                                                                                                                                                                                                                                                                                                         |
| Device key cannot be made (storage blocked)                      | page                             | `This browser won't let the page keep a key, so it can't pair. Try a normal window.`                                                                                                                                                                                                                                                                      |
| Decision expired or already decided                              | page, phone                      | `Too late: this request already went to the terminal.` / `Already answered.`                                                                                                                                                                                                                                                                              |
| Request too large to show                                        | page, phone                      | `Shown in part. To approve, answer in the terminal.`                                                                                                                                                                                                                                                                                                      |
| Unversioned bucket                                               | `vox link`, page, bar, doctor    | the warning in Part 3                                                                                                                                                                                                                                                                                                                                     |

## Migration

- **One release per stage, server and plugin together**, except stages 4 and 5, which ship in one
  release. Both packages carry minor changesets (0.x). The release notes say: after updating,
  restart Agent Vox; the page asks for a code once; phone links ask for the phone step from stage 6;
  spoken approvals stop working from stage 7. Stage 3's notes add the Claude Code minimum and the
  sandbox line for CLI users.
- **Mixed versions fail closed and say so.** A new plugin finds no socket on an old bridge and
  treats it as not running; `vox doctor` reads the old bridge's TCP health and names it. Stage 3's
  `start-bridge.sh` must not start a second bridge while TCP 7331 answers an old one; it reports the
  older version instead. Nothing is stopped or restarted automatically (`live-bridge.md`).
- **An old plugin breaks at stage 3, not stage 5,** and spoken requests are what break. The plugin
  and the npm package update separately, so this mismatch is likely. From stage 3,
  `POST /api/requests/claim` and `POST /api/reply-token` are gone from TCP, while an old plugin
  still calls them there:
  - the bridge learns that a plugin is attached only from its claim polls
    (`claude/request-handoff.ts`), so it sees none, treats the session as having no plugin, and
    falls back to the inbox socket, the path from before the plugin claimed requests. A busy
    terminal session still gets the request; an idle one, or one hosted by the desktop app, drops
    it, and after the pickup wait the voice agent tells the user it was not received;
  - an old plugin that fetches the reply token gets a 404 and appends none, so Claude's `say` is
    refused with D31's update-and-restart text, and the user hears no reply from Claude.

  The bridge counts requests to removed TCP routes by the session id they name (it acts on none of
  them), and `vox doctor` names the session whose plugin is old, with the failure-mode text above.
  Stage 3's release notes say to update the plugin with the server.

- **Pages:** a cached protocol-1 page is closed `4001`; the page already tells the user to reload.
- **Phone links:** links minted before stage 6 are version 3 and fail closed on a stage-6 phone page
  (and vice versa), as unknown link versions already do. Links are short-lived, so nothing persists.
- **Docs and rules move with each stage:** `live-bridge.md`'s read-only check becomes
  `curl -s --unix-socket ~/.agentvox/run/7331.sock 'http://127.0.0.1/api/surface/snapshot?host=cli&role=launcher&surfaceId=diagnostic'`,
  and "only a refused connection means no bridge" becomes "no socket, or a refused one, and nothing
  on TCP 7331"; the `run-agentvox-locally` skill, `README.md` (the sandbox line on the CLI path),
  `docs/phone-link.md` (versioning, `GetObjectVersion`, the noncurrent-version rule, "the link is a
  credential", the dedicated bucket), `AGENTS.md`, and the no-screen design's choice 4.

## Delivery

Small PRs in order. Each ships alone and leaves the product working, except that stages 4 and 5 ship
in one release; the security closure lands at the stage named.

**Before any stage:** the mailbox lifetime fix (call-time objects sealed for the joined phone, and
the ended call's status object not left readable for hours), fixed by binding the routes to the
joined phone (in review). It is a bug in today's code with its own regression test; nothing below
waits for it, and stage 7 depends on it,
since stage 7 puts a held request's full input into the phone's status.

1. **Pin the phone page.** `mailbox/mailbox.ts` and `mailbox/s3-store.ts`: read `VersionId` from the
   page upload and presign the GET with it; the unversioned warning everywhere the link is shown;
   `vox doctor`'s check; `docs/phone-link.md` (versioning, `GetObjectVersion`, the noncurrent-version
   lifecycle rule, "the link is a credential"). No contract, page or plugin change: the phone page
   is unchanged, only its URL gains a version. **Closes finding 8's page swap for versioned buckets.**
   Can ship before or alongside anything else.
2. **The bridge listens on its socket too.** The private directory and its ancestor, the path-length
   check, stale-socket handling, both listeners on one router, `doctor` reporting both. All routes
   still on TCP. No user-visible change except the new start-up refusals.
3. **Terminal callers move to the socket, with no TCP fallback.** `bridge-hook.sh` (#40),
   `register.tsx`'s `fetchBridge` and `curl` fallback, `start-bridge.sh`, `bin/vox`, the MCP server,
   `vox link`, `vox doctor`, the mixed-version messages. It requires the minimum Claude Code engine
   for `$.http.fetch`'s `socketPath` and bumps CI's pin; it documents the sandbox line for the CLI
   path and has `vox doctor` report a blocking sandbox. **Closes finding 2.** Needs stage 2 in the
   same or an earlier release. In the same PR, `POST /api/reply-token` and
   `POST /api/requests/claim` stop answering on TCP, ahead of stage 5's general closure (D33): the
   bar is their only caller and it now uses the socket, and each hands out something a local process
   should not get (the call's reply token, the user's next spoken request). This is the first stage
   that puts anything behind the user's credential, which in this design is the private socket.
   On Windows, terminal callers stop reaching the bridge here (question 7).
4. **Laptop page pairing and device key**, in **one release with stage 5.** Protocol 2, challenge
   and login, the code in the bar, `pairing.offer` and `pairing.revoke`, the page's code form and
   IndexedDB key, the leave ticket, frame refusal, the service-worker kill switch, unpaired
   connections get nothing. Shipped alone it would add the pairing step while every terminal route
   stayed open on TCP to any local process, closing nothing an attacker could not route around, so
   it does not ship alone.
5. **TCP serves the page only.** The listener-scoped route table removes every terminal route from
   TCP. With stage 4, **closes finding 1** for local processes (the cross-origin browser half
   closed with #39). Updates the Loopback invariant.
6. **Phone pairing.** Link version 4, the phone step chosen in question 8, the phone's key, signed
   control objects, wrong-code retries under (a) (`link.ts`'s `ATTEMPTS_PER_LINK` and its meaning,
   the offer poll in `mailbox.ts`, `LinkSpentError` in `web/mailbox-transport.ts`), signed rejoin
   offers when decision 6 is built.
   **Closes finding 8's link-holder path for links leaked without the screen.**
7. **Signed tap approvals.** The tap screen and its renderers, `permission.decide`, the phone's
   decision slot and status `permission`, the hold policy and **Answer in the terminal**,
   **Stop Claude** buttons, the voice instructions, deletion of codewords and approve and deny
   phrases, the Consent invariant and the no-screen design's choice 4. **Closes finding 4 for
   approvals.** Needs stages 4 to 6 and the mailbox lifetime fix: before 6, a phone call would have
   no way to approve.

Stage 7 is the only one that removes something users can do today (approve by voice). Stages 4 and
6 add a step (a code, or the laptop press under question 8 (b)). Stage 3 adds a Claude Code minimum,
a documented sandbox line for CLI users who run sandboxed, and stops the terminal commands on
Windows. Stages 1, 2 and 5 change nothing users do, except failure messages.

## Test plan

Spec-first, per `.claude/rules/testing.md`: expected values come from this document, not from the
implementation.

**Integration, through the real router** (`test/http/helpers.ts` gains a socket listener in a
private temporary directory):

- every terminal route answers on the socket, and from stage 5 answers 404 with the stated body on
  TCP; the page and `/api/surface` answer on TCP; `POST /api/reply-token` and
  `POST /api/requests/claim` are 404 on TCP from stage 3;
- start-up refuses a `run/` or `~/.agentvox` that is a symlink, another uid's, or too open; refuses
  an over-long socket path with its own message (a path one byte over the limit, and one at it);
  removes a stale socket; refuses when a live bridge answers on it; reports `port-in-use` when TCP is
  taken;
- a request with `Service-Worker: script` at any path gets the kill-switch worker, and one without
  the header does not;
- an unpaired WebSocket receives `challenge` and `unpaired` and nothing else (no state, events or
  captions over a full state change), and every command it sends is refused `unpaired`; a ninth
  unpaired connection evicts the oldest;
- pairing: right code pairs; wrong code decrements to 0 and withdraws; expiry at 3:00 with fake
  timers; one success spends the code; a second `pairing.offer` withdraws the first; login with a
  key from another run fails; a reconnect signs and gets state; `pairing.revoke` drops devices and
  closes their connections;
- signatures: a P1363 signature from WebCrypto verifies with `dsaEncoding: "ieee-p1363"`, and the
  same bytes as DER do not; `canonicalJson` matches RFC 8785's published vectors;
- the code and the reply token never appear in a state frame, an event-log line (captured sink), a
  stored poll answer, or `doctor`'s output on either surface;
- decisions: a valid allow and a valid deny answer the held hook; each of the five acceptance rules
  is tested with one field wrong (another request id, another digest, another run, expired, second
  decision, unregistered key, right key on another connection); a digest computed from an input
  that differs from the payload is refused; a stale statement in the phone's decision slot is
  ignored without a `not-this-request` report;
- **finding 1 regression**, from the review's PoC: a page with the bridge's exact origin but no
  pairing cannot read the session, start a call, mint a link, claim a request or approve; `say`,
  claims and hooks over TCP are 404;
- **finding 2 regression:** a fake listener on a TCP port; the hook script, `vox say`, the MCP
  `say`, `vox doctor` and the bar's poll are run against it with no socket present, and the
  listener records zero requests while each caller reports "not running" (silently, for the hook).

**Mailbox** (fake S3 store): stage 1 presigns the page GET with the version id the put returned, and
warns when none; the mailbox lifetime regression (`test/mailbox/link-holder-after-join.test.ts`)
passes: a second holder of a link neither reads nor steers the joined phone's call; stage 6's
wrong-code answers, retry on the same link, single acceptance, signed offer and control
verification, and a decision slot read only while a request is held.

**UAT** (`test/cli/vox.test.ts`, the real script against a bridge on a private socket, with
`VOX_PORT` always set to the test's own port): `vox say` and `vox doctor` succeed over the socket;
with no socket they print the not-running result and exit codes unchanged; with only a TCP listener
present they never contact it; `vox link` prints the code only on a TTY.

**Plugin engine** (`claude plugin test`): the bar shows the code from `call.place`'s and
`pairing.offer`'s answers with its countdown, hides it when spent or expired, never writes it with
`$.ui.log`, and appends nothing model-visible (with a mutation that injects the code into a
model-visible row, which must fail the check); fetches carry `socketPath`; an engine below the
minimum shows the update line and polls nothing; the `curl` fallback's argv carries
`--unix-socket`; the warnings and **Answer in the terminal** draw on terminal and desktop.

**Page** (structural tests on `public/` and unit tests on `src/web/`): the code field's attributes;
no code read from `location`; frame refusal headers; the key is generated non-extractable; the
per-tool renderers show the whole command and make control, bidi and zero-width characters visible;
**an input field no renderer knows is drawn**, and Bash's `description` is the only field hidden;
`dangerouslyDisableSandbox: true` draws the warning line; the page's digest equals the contracts'
digest for the same payload; Approve is absent when `shownInFull` is false; on the phone, the sixth
digit does not start audio and **Start call** does.

**Sandbox (local, not CI):** the harness used for this design (`claude -p --settings` with the
sandbox on, a fake bridge on another port, never 7331, `VOX_PORT` set) is rerun at stage 3 for the
table in Part 1, on macOS and, if available, Linux.

**Not provable in CI, stated in each PR:** a real browser's IndexedDB key survival and service
worker removal, `$.http.fetch` `socketPath` against a real listener on the minimum engine, the version pin on
real S3 and its IAM actions (its behavior was tried on LocalStack 4.14.0, not AWS, which does not
enforce IAM), iOS Safari's storage eviction of the phone key and its audio
gesture, the sandbox table, and Windows.

## Principles and tensions

**Principle 1, no-screen calls.** Two costs, stated plainly:

- **Pairing needs a screen once per run.** Codes are read from the chat. A no-screen call still
  starts at the laptop today (Call, or minting a link), so the code fits where the user already is.
  What it costs is recovery: if the bridge restarts while the user is away, the laptop page cannot
  rejoin until they are back. A phone drop within the rejoin window costs nothing.
- **Approvals become glance and tap.** A user walking with the phone in a pocket must take it out,
  read the request and tap; with only a laptop page and a headset in the kitchen, they must walk to
  the laptop, or let the request fall through to the terminal and stall. Hands-free approval is gone.

Against that, the safety gain is large. An approval no longer depends on a voice model resisting
injected text (finding 4), on nobody else in the room speaking, on a television not saying "yes",
or on the user hearing a half-described command correctly. The user sees the actual command, and
the bridge can prove which device approved which input. This design recommends accepting the cost,
as D24 directs.

**Principle 10, two minutes to a first call.** One more step: type six digits, once. Nothing to
configure, no file to make, no token to copy. Perhaps 10 to 15 seconds. The phone link adds one
light step. A versioned bucket adds two settings for people who use the phone link, which is already
an optional, documented setup. A CLI user who runs Claude Code sandboxed adds two settings lines
(the exclusion and the allow rule), which they need today too (undocumented); MCP users add nothing.

**Principle 7, a secure path always available.** This is that path, and it is the default and only
path. No option here trades it away. Question 11 would add a convenience with a stated cost; question
2's options add protection at a stated cost.

**Principle 5, conservative defaults.** Pairing per run, a phone step per link, no remembered
devices, no Approve for a request shown only in part.

**Principle 4, trust what you are told.** The tap screen shows the payload, not anyone's summary of
it, every field but one, and every pairing is announced in the chat. The voice model is told it
cannot approve, so it says so instead of pretending.

**Principle 6, deliberate surface.** New: a code field, **Pair a page**, **Unpair all**, **Answer
in the terminal**, **Stop Claude**, three socket-transport changes and a protocol bump. No new
setting, no new `vox` subcommand, no new MCP tool. The password option would have added a setting
and a reset surface; it is not taken.

**Principle 9, nothing wasted.** The phone's decision slot is read only while a request is held.
Versioned objects need the noncurrent-version rule, or storage grows. The bar never polls by `curl`
once a second.

**Principle 11, a tight security core.** Pairing, device keys and decision verification belong in
one bridge module (`bridge/trust.ts` or similar) with the shared statement functions in contracts,
and nothing else verifies signatures.

**Invariants.** MCP/CLI parity holds. The setup choice holds, with the CLI path's sandbox line now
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
- **A stolen browser credential:** there is none to steal; the page proves itself by signing, and a
  key cannot be copied out. The leave ticket can only hang up.
- **Squatter storage, permissions and service workers:** named, with the microphone grant and a
  lingering tab that rides the user's next pairing (found by the re-review); the kill switch
  removes a foreign worker within 24 hours; question 2 for the rest.
- **Approving something other than what was received:** the page signs its own digest of the input
  it received, and the bridge checks it against the payload; hidden characters are drawn; every
  field but one is shown, unknown ones included.
- **Approving a huge input nobody read:** no Approve when shown in part.
- **Claude's wording on the tap screen:** Bash's `description` is the one hidden field.
- **Replaying or moving a tap:** run, request, nonce, session, tool, digest, expiry and single
  acceptance; a stale decision slot is ignored.
- **A rejoin link as a free credential:** it is accepted only with a signature from the device that
  joined.
- **A leaked link holder following or steering the joined call:** found to work in today's code;
  reported as a bug with a failing test; the design binds status, control and decisions to the
  joined phone.
- **Guessing two codes at once** (a laptop code and a phone code open together): each code has its
  own 5 attempts, so the bound is 10 guesses while both are open, still loud.
- **Logging in with someone else's device id:** the id is only a lookup; login needs a signature
  over a fresh nonce, which only the key can make.
- **A writer swapping the phone page:** version pin; the residual of another object on the same
  origin is named.
- **Unversioned buckets silently losing the pin:** a warning everywhere, and question 1.
- **A deny forged to cancel work:** denials are signed too.
- **Socket permissions:** the design relies on the directory, checked with its parent.
- **Symlink games on `~/.agentvox` or `run/`:** `lstat`, owner and mode checks on both, refuse rather
  than repair.
- **Unpaired connection floods:** a cap of 8 that evicts the oldest, and closing idle ones.
- **A sandboxed Claude reaching the socket:** governed by the sandbox; the documented step excludes
  only `vox say` and `vox doctor`, run on their own, in user settings, never `allowAllUnixSockets`;
  `vox link` stays sandboxed.
- **A password as a shortcut:** weighed; a squatter could phish it through autofill.

## Questions for Mike

Each changes what a user can do or what they risk; none is settled here.

1. **An unversioned bucket.** (a) Stage 1 mints unpinned with a warning; from stage 6 minting
   refuses until versioning is on. _Existing phone-link users keep working now and must change one
   bucket setting before stage 6, a setting that can later be suspended but never turned off._
   (b) Refuse from stage 1. _Safest now; phone links stop working for anyone without versioning the
   day stage 1 ships._ (c) Always allow unpinned with a warning. _No breakage ever; a bucket writer
   can swap the page for those users indefinitely._ Recommendation: (a).
2. **A port squatter's lingering tab.** On a shared machine, another account that holds port 7331
   while the bridge is down, and gets any web content to open the page, leaves a tab on the
   bridge's origin. With no change, that tab rides the user's next real pairing (it reads state,
   sees and answers the tap screen, starts and ends calls) and listens through the page's microphone
   grant for as long as it stays open. Pairing stays per run, in this browser, under every option.
   (a) Keys held only in each tab's memory. _The lingering tab cannot reach the real tab's key, so it
   cannot ride the pairing. A code on every reload and every new tab, not only after a restart. It
   still listens through the microphone grant while open._ (b) A new port each run. _A new origin,
   so the lingering tab fails the exact-origin check and cannot ride the pairing; the socket keeps
   its name and the bar learns the port from it. The browser asks for the microphone on every run,
   and a squatter on an old run's port inherits that origin's grant while its tab is open._ (c) The
   OS holds the port (launchd on macOS, a systemd user socket on Linux) and starts the bridge on
   demand. _There is never a squat, so no such tab and no misused grant. An install step and a
   background agent._ (d) Visibility only. _The bar says "2 Agent Vox tabs in this browser are
   connected" when one device logs in twice, and decisions are accepted only on the connection that
   holds the call, so the tab must take the call, visibly, before it can approve. Closes nothing:
   the tab still reads state and listens; noisy for anyone who keeps two tabs open._
   Recommendation: (d) now, with (c) weighed for the "someone else can use it" milestone, since the
   attack needs another account on the same machine.
3. Merged into question 2.
4. **A request too large to show in full.** (a) No Approve; Deny or answer in the terminal.
   _Large writes stall to the terminal on no-screen calls._ (b) Approve with "shown in part".
   _Hands-free for large writes; approves what was not read._ Recommendation: (a).
5. **Spoken stop and hang-up.** (a) Keep them, with buttons added. _Injected text can still end work
   or a call; away from the screen, stop stays one word._ (b) Press only. _No spoken off switch on
   a no-screen call._ Recommendation: (a).
6. **Lasting phone trust ("pairing for trust").** (a) Defer: each link needs the phone step; a
   rejoin within the window needs none. _One step per new phone call._ (b) Design a device registry
   next, so a known phone skips the step on new links. _Faster phone calls; adds a list and revoke
   surface and a long-lived key the bucket's origin can use._ Recommendation: (a), with (b) as its
   own design.
7. **Windows.** On Windows, Node's `listen(path)` makes a named pipe (under `\\?\pipe\` or
   `\\.\pipe\`), not a socket file `curl --unix-socket` can reach, and this design has no TCP
   fallback. (a) Say so and stop: _from stage 3, `vox`, the hooks and the MCP server stop reaching
   the bridge on Windows, which is untested today; the README and `vox doctor` say so._
   (b) A named-pipe path on Windows: _the bridge and the MCP server can use the pipe through Node,
   but `bin/vox` and the hook script are bash and curl, which do not speak named pipes, so they would
   need a Node client; more work, and untested._ (c) A TCP-token fallback on Windows only: _Windows
   keeps working; a second mechanism with finding 2's squatter weakness there._ Recommendation: (a),
   said plainly in stage 3's release notes, since macOS is the tested platform.
8. **The phone's one step (D36).** (a) A phone code. _Each new phone call: scan the QR code, type
   the six digits shown beside it into the phone, tap Start call. A leaked link is useless without
   the code, and in a race the phone that typed the code wins._ (b) The laptop's "phone joining,
   allow?". _Each new phone call: scan, tap Start call on the phone, press Allow on the laptop. One
   press instead of six digits; a leaked link used while the user is joining can be allowed by
   mistake, since the prompt cannot say which phone it is. It does not need device keys, so it could
   ship before stage 6._ Never both. Recommendation: (a).
9. **Approvals outside a call.** (a) Only during a call; otherwise Claude Code's own dialog, as
   today. _A paired page open at the desk is not an approval surface between calls._ (b) Whenever a
   paired device is connected. _Approve from the phone without a call; the bridge then holds every
   permission for up to 60 seconds in every bound session, even at the desk._ Recommendation: (a).
10. **The width of the sandbox exclusion: answered.** The recommendation is
    `"excludedCommands": ["vox say *", "vox doctor"]` with the `Bash(vox say:*)` allow rule, in user
    settings (Part 1, "Under Claude Code's sandbox").
11. **A single-use ticket from the Call press.** (a) No ticket: the first Call of a run shows a code
    to type. _One extra step per run; nothing in a URL._ (b) Call mints a ticket the bar hands to the
    page it opens. _The first call stays one action; the code is needed only for other browsers and
    the phone; the URL appears briefly in `open`'s arguments and stays in history, dead; departs from
    D26's "the code shown in chat"._ Recommendation: (a), unless the extra step proves to cost the
    first-run target.
12. **The order of the token's protection (D33).** D33 said the reply-token route goes behind
    pairing in stage 1; here it is stage 3, the first stage with a credential. (a) This order, pin
    first. _Phone-link users get the pinned page first; until stage 3, another local account that
    knows a session id can fetch the reply token or claim a spoken request._ (b) Stages 2 and 3
    before the pin. _The token and claims are protected sooner; the pinned page waits; and the first
    release carries stage 3's Claude Code minimum, the sandbox line and the old-plugin break
    (Migration)._
    Recommendation: (a), since stage 1 is small and independent, but the trade is Mike's.
