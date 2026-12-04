<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/logo-dark.svg" />
    <img src="https://github.com/mike-north/agentvox/raw/main/docs/brand/logo-dark.svg" alt="Agent Vox" width="240" />
  </picture>
</p>

<p align="center"><strong>Talk to your Claude Code session. It talks back, and keeps working while you do.</strong></p>

Agent Vox puts a full-duplex voice conversation in front of a Claude Code session you can see and
type into. You speak; a realtime voice model ([OpenAI GPT-Live](https://developers.openai.com/api/docs/guides/live-delegation),
`gpt-live-1.1`) holds the conversation and hands anything that needs real work to your Claude Code
session. Claude does the work in your terminal, as it always does, and tells you the result out
loud, briefly. The diffs, JSON and file lists stay on screen where they belong.

## What it feels like

You run one command in a Claude Code session, and a browser tab opens with a small visualiser and
starts listening. Then you just talk.

> **You:** The parser tests are failing on CI. Can you take a look?
>
> **Agent Vox:** On it.
>
> _The visualiser's thinking wheel turns. In the terminal, Claude Code reads the failing tests
> and runs them._
>
> **Agent Vox:** Two tests fail in the parser. Both expect a trailing newline that the formatter
> stopped emitting. The details are in the terminal.
>
> **You:** Okay, put the newline back.
>
> _Claude Code wants to run the test suite and asks for permission._
>
> **Agent Vox:** I'd like to run the parser tests. Okay to go ahead?
>
> **You:** Yes, go ahead.
>
> **Agent Vox:** Approving maple. _(the permission prompt in the terminal resolves)_

A few things that make this work as a conversation rather than a command line with a microphone:

- **Interruptible.** Talk over it and it stops speaking and listens. It backchannels while you
  explain something, so it does not sit in silence until you finish.
- **Standby during quiet calls.** After about 15 seconds without speech or a pending voice
  delegation, GPT-Live can pause inference to reduce idle cost. Speak to wake it and allow about
  a second for its first audio. A reply to a pending voice delegation can arrive while you wait
  quietly. Other replies or alerts sent during standby may wait until you speak.
- **The terminal stays the source of truth.** Claude Code is the same visible session you were
  already using. You can type into it at any time, and everything it did is in its scrollback.
- **Short answers by voice, detail on screen.** Claude replies aloud with `vox say`, limited to 900
  characters (as short as can be while giving you what you need to understand and decide, at most six sentences). Code, diffs and lists stay in the
  terminal, and a choice or question is explained aloud rather than left to the screen.
- **Permissions by voice.** When Claude asks to run a tool, the voice model describes the action
  and asks you. Your spoken yes or no resolves the prompt in the terminal. If a new permission
  question comes due while the call is in standby, answer it in the terminal (see [Privacy and safety](#privacy-and-safety)).
- **Stop and hang up.** Ask it to stop and the work in the terminal is interrupted. Ask it to hang
  up and the call ends, while any work in the terminal carries on.
- **See what is happening.** The companion page draws your voice as bars, Claude's work as a
  turning wheel, and the model's speech as rings. It can also show a live transcript, and status
  indicators for the microphone, the voice connection, the bridge and the session.
- **One Call button in the terminal.** Claude Code shows a one-line bar above the prompt in every
  session with the plugin. **Call** starts Agent Vox if it is not running, opens the companion page
  and starts the call from that session. While the call is up the bar shows its state, a button to
  bring the page forward, **Mute** and **Hang up**; other sessions show which session the call is
  in, and calling from one of them first asks whether to hang up the other.
- **Join from your phone (optional).** The bridge can mint a one-call link, shown as a QR code,
  so you can talk to your laptop's session from your phone. See [Phone link](#phone-link-optional).

## Install

Windows is unsupported.

Agent Vox has two parts: the `vox` command (the bridge server) and a Claude Code plugin (the
`/vox`, `/agentvox:vox`, `/agentvox:link` and `/agentvox:vox-feedback` commands, the hooks and the
status bar with its Call button).

> The `agentvox` package is public on npm. The plugin's marketplace is the
> `mike-north/agentvox` GitHub repository, which is not public yet, so the two `claude plugin`
> steps need access to it.

```bash
npm install -g agentvox
```

```bash
claude plugin marketplace add mike-north/agentvox
```

```bash
claude plugin install agentvox@agentvox -s user
```

Alternatively, `npx plugins add mike-north/agentvox --target claude-code` installs the plugin in one step.

If you installed the former `vox@agentvox` plugin, replace it in the same scope:

```bash
claude plugin uninstall vox@agentvox -s user
claude plugin marketplace update agentvox
claude plugin install agentvox@agentvox -s user
```

Use `-s project` or `-s local` instead of `-s user` in both plugin commands if that was your
installation scope. Restart your Claude Code sessions after replacing the plugin. Updating the
marketplace does not remove the old installation: it remains enabled but cannot load once its
marketplace entry is gone, with the error `Plugin vox not found in marketplace agentvox`.
Uninstalling it removes that stale registration; installing the new identity restores the commands.

The plugin registers `/vox` as a global command; `/agentvox:vox` remains available if another
command owns that shortcut. The former `/vox:voice` becomes `/vox` or `/agentvox:vox`, and the
former phone-link command `/vox:link` becomes `/agentvox:link`, with no global link shortcut.

The marketplace can also be registered and installed in Codex:

```bash
codex plugin marketplace add mike-north/agentvox
codex plugin add agentvox@agentvox
```

The Codex installation exposes the plugin package, but voice calls still require a Claude Code
session: Agent Vox does not yet have a Codex session adapter.

Give Agent Vox your OpenAI credentials. Put them in `~/.agentvox/.env`, or export them in the
shell you start Claude Code from. This is the same whether Claude speaks through the MCP tool or
the `vox` command. Agent Vox never reads a `.env` in your project, and keeps its own file readable
by you alone. Create it that way:

```bash
mkdir -m 700 -p ~/.agentvox
(umask 077; ${EDITOR:-nano} ~/.agentvox/.env)
```

with these lines in it:

```bash
OPENAI_API_KEY=sk-proj-...
OPENAI_PROJECT_ID=proj_...
```

Both are required. GPT-Live refuses to create a session without an explicit project, and a
restricted key must allow the `Live (/v1/live)` endpoint. If you kept these in a project `.env`
before, move them; `vox doctor` names a project `.env` that holds them and is now ignored.

### Stopping the bridge

`vox stop` asks the running bridge to exit and waits until its port is closed; it is the only
supported way to stop it. If a call is up, starting or placed, it refuses and says so, because
stopping would cut the conversation; `vox stop --hang-up` ends the call first and then stops. For a
bridge on another port, set `VOX_PORT`. Do not stop the bridge by signalling whatever listens on the
port by hand: Claude Code sessions with the plugin enabled also keep connections to it.

### Choose how Claude speaks: MCP tool or CLI

Claude answers aloud in one of two ways. Both take the same text, with the same 900-character
limit, and give the same results. Pick one; you can switch later. The voice model also takes only
about 500 tokens of text at once, so a reply made of digits, punctuation, non-English text or
emoji can be refused well under 900 characters; Claude is told to shorten it.

| Path         | Claude speaks with              | Set it up with                           | Permission rule to allow |
| ------------ | ------------------------------- | ---------------------------------------- | ------------------------ |
| **MCP tool** | a native `say` tool             | `claude mcp add -s user vox -- vox mcp`  | `mcp__vox__say`          |
| **CLI**      | `vox say "…"` via its Bash tool | nothing more; `vox` is already on `PATH` | `Bash(vox say:*)`        |

The MCP tool needs one more command; the CLI path needs no MCP server. If you name the MCP
server something other than `vox`, the rule follows that name (`mcp__<name>__say`).

Without the rule, Claude asks for approval before every spoken reply. Add the rule for the path
you chose to the `permissions.allow` list in `~/.claude/settings.json` (every project) or in a
project's `.claude/settings.json`. For the MCP tool:

```json
{
  "permissions": {
    "allow": ["mcp__vox__say"]
  }
}
```

For the CLI:

```json
{
  "permissions": {
    "allow": ["Bash(vox say:*)"]
  }
}
```

Both paths also give Claude a read-only `doctor`: it reports what the running bridge is doing
(the call, the bound session, spoken requests in flight, a pending permission, whether remote
links are configured) and prints no secret. It also says when Claude Code's
sandbox is on for the command, and when `curl` is missing, which the hooks and `vox say` need.
Claude runs `vox doctor` on the CLI path and calls
`mcp__vox__doctor` on the MCP path; allow `Bash(vox doctor:*)` or `mcp__vox__doctor` the same
way as the rule for `say`.

If the file already exists, merge instead of pasting over it: add the rule as one more string in
its existing `permissions.allow` array, creating `permissions` or `allow` only if it is missing.
Do not add a second `"permissions"` key, because JSON keeps only one of them. Settings files are
strict JSON, so no comments and no trailing commas. Allow lists from different settings files
add up, so the rule needs to be in only one of them. Run `/status` in Claude Code to confirm the
file loaded.

**With Claude Code's sandbox on (CLI path).** The sandbox can refuse the private socket connection `vox say`
makes, so spoken replies can fail even though the bridge is running. Add the
exclusion and the allow rule together to your user settings, `~/.claude/settings.json` (the
exclusion also ends the sandbox's auto-approval, so without the rule every reply asks for
approval), or choose the MCP tool, which the sandbox does not confine:

```json
{
  "sandbox": {
    "excludedCommands": ["vox say *", "vox doctor"]
  },
  "permissions": {
    "allow": ["Bash(vox say:*)"]
  }
}
```

The exclusion matches only a single command that begins with `vox`: `vox say "<text>"` on its own,
with no `VOX_PORT=` prefix, full path, pipe, heredoc, `&&` or `;`. A command written any other way
stays sandboxed. Only `vox say` and `vox doctor` leave the sandbox. A project's `.claude/settings.json`
works only when neither your user settings nor an organization's managed settings set
`allowUnsandboxedCommands: false`; where an organization's policy forbids exclusions, the MCP tool
is the path. If `vox say` runs inside the sandbox without the exclusion, it says the sandbox is the
likely cause and repeats this. Checked on macOS with Claude Code 2.1.322; Linux and
organization-managed sandbox settings are untested. Windows is unsupported.

### Check the setup

These need no OpenAI key and no microphone:

```bash
vox --version          # the installed version
claude plugin list     # agentvox@agentvox, Status: enabled
claude mcp list        # MCP path only: "vox: vox mcp - Connected"
```

The bridge itself starts from a Claude Code session (see [Quick start](#quick-start)). It binds to
that session, so it does not start without one; until a session runs, the checks above are all
there is to run. The start-up log says what is still missing, for example `OPENAI_API_KEY is not
set: hooks and the page work, but voice cannot start`. A bridge started by Call writes it to
`~/.agentvox/server.log`; a bridge started by hand with `vox start` prints it in its terminal.
Every bridge also records the same events, one JSON object per line with the ids of the call and
request they concern, in `~/.agentvox/events/` (set `VOX_EVENTS_DIR` to move it), kept for 14 days.
The log never leaves the laptop, so it keeps what was said in full: your requests, what Claude had
spoken and what the voice model said. Set `VOX_LOG_TRANSCRIPT=off` to keep only their lengths.

## Quick start

First finish [Install](#install), including
[choosing the MCP tool or the CLI](#choose-how-claude-speaks-mcp-tool-or-cli) and allowing its
permission rule; without the rule, Claude asks for approval before every spoken reply. Then, in
the Claude Code session you want to talk to, press **Call** on the bar above the prompt, or run:

```text
/vox
```

Both do the same thing, and `/vox` spends no model turn. If another command owns `/vox`, use `/agentvox:vox`. If Agent Vox is not running it
starts in the background (its log is `~/.agentvox/server.log`); then the call is placed from this
session and the companion page at <http://127.0.0.1:7331> opens, or comes to the front if it is
already open, and starts the call. Allow microphone access, wait for the greeting, and talk.

Use **End** on the page, or **Hang up** on the bar, to hang up. A call is never moved without
asking: pressing Call in another session while a call is up asks, in one line on that session's
bar, whether to hang up the call where it is and call from there. Hanging up ends only the call;
Claude's work in the first session carries on.

## Voice without the plugin

Install [`voice-shell-session`](agent-plugins/agentvox/skills/voice-shell-session/SKILL.md) to give
your Bash-capable agent the full voice loop. Run `npx skills add mike-north/agentvox` and select
`voice-shell-session`. The skill works without the Claude Code plugin or an MCP server.

Install and build `agentvox` in the environment where the agent runs, then start a headless
session.

```bash
vox session start --json
```

Open the returned link on your laptop or phone. When a mailbox is configured, the link uses the
phone page. Otherwise it points to the bridge's local companion page, which must be opened on the
same machine. Keep the session ID, then repeat this agent loop.

```bash
export VOX_SESSION="paste-session-id-here"
vox listen --timeout 60 &
wait $!
# For a new ID, do the work and save the reply as pending.
# For a handled ID with a pending reply, reuse the saved reply.
vox say --request "<request ID from listen>" "<saved reply>"
```

Re-arm `vox listen` after each reply. Delivery is at least once. A request can appear again with
the same request ID after a cancellation, crash, retry, or lease expiry. Skip work for request
IDs you have already handled. Save each ID, reply, and pending disposition before the first send.
If an ID reappears with a pending disposition, submit the saved reply with the same ID, even
if the first send never happened.
If the call could not accept the reply yet, keep it pending and retry the same ID and saved reply
before advancing to the next request.
Listen exits with 0 for a request, 3 for timeout, 4 for transport loss, 5 for a wrong or ended
session, 6 for busy or cancelled, 7 for an expired or superseded delivery, and 8 if CLI output
could not flush in time.

If your agent can read a running command's output line by line, run `vox listen --follow`.
It prints one flushed line per delivery. Act only on complete lines. Add `--json` for one JSON object per line in the
same format as one-shot `vox listen --json`. Follow mode is equivalent to calling the MCP
`listen` tool repeatedly. Reply with `vox say` to finish each turn and let the next request
through. Follow mode keeps waiting through idle timeouts and busy turns. Ctrl-C or SIGTERM
lets the current bounded poll and output finish before exiting with code 6. Each poll waits
up to one second for a request, and output has up to two seconds to flush.

`vox session end` closes the session queue and lets its active call finish. A phone link minted
before a session switch no longer works after it. `VOX_SESSION` supplies the session ID to listen, say,
and end, or each command accepts `--session`.

For a cloud container, provide `OPENAI_API_KEY`, `OPENAI_PROJECT_ID`, `VOX_MAILBOX_BUCKET`,
and `AWS_REGION` through that environment's secrets. AWS credentials use the SDK's default
chain. Its network policy must allow OpenAI and S3. Share the returned phone link with the human;
anyone holding the link can join until it expires. The shell agent cannot be interrupted by voice
or have its permission prompts answered by voice, so handle those in its terminal workflow.

## Share feedback

Type `/agentvox:vox-feedback` in Claude Code to prepare a bug report, enhancement request or
general feedback about Agent Vox. It asks only for missing details and drafts a report about
product behavior, excluding conversation content and identifying details. Review the exact
title, label and body in the terminal; nothing is filed until you explicitly approve that draft.
During a call, the spoken reply points you to the terminal for review.

Filing uses GitHub CLI (`gh`) and requires access to this repository, which is private for now.
If the CLI is unavailable, you are not signed in or you lack access, you get the finished draft
to file yourself and an explanation. This command starts only when you type it yourself.

## How it works

```text
   Browser companion page                  OpenAI GPT-Live
   (microphone and speaker)  <--WebRTC-->  (voice model, gpt-live-1.1)
            |                                      ^
            | session setup                        | control channel
            v                                      v  (WebSocket)
   +--------------------------------------------------------+
   |  Agent Vox bridge          http://127.0.0.1:7331       |
   |  (vox start; on your machine, loopback only)           |
   +--------------------------------------------------------+
        ^  hooks (HTTP)                      |  spoken requests
        |  + vox say                         |  (plugin pickup, or inbox)
        |                                    v
   +--------------------------------------------------------+
   |  Claude Code session  (your visible terminal)          |
   +--------------------------------------------------------+
```

- **Audio goes straight from the browser to OpenAI** over WebRTC. The bridge creates the voice
  session on the browser's behalf, so the API key never reaches the page, and it keeps a separate
  control channel open to that session.
- **The voice model owns the conversation.** When a request needs the project, it delegates. The
  bridge delivers the request into your Claude Code session as a message tagged
  `[agentvox · request <id>]`. When the agentvox plugin is installed, the plugin picks the request up
  and submits it as your turn, which starts work even in an idle session in the desktop app.
  Without the plugin, the bridge posts it to the session's own messaging socket.
- **The bridge reports a request the session did not take up.** After about ten idle seconds, it
  asks the voice model to tell you the request was not received and offer to try again. In standby,
  you may need to speak first.
- **Claude's progress flows back through hooks.** The plugin's hooks report when Claude stops,
  finishes a tool, or asks for permission. The bridge turns these into context for the voice model
  and into the indicators on the page.
- **Claude answers aloud with `vox say`** (or the `say` tool), which asks the bridge to have the
  voice model speak a reply as short as can be while giving you what you need to understand and decide, at most six sentences. Nothing else Claude writes is ever spoken.
- **Only the session's main agent speaks.** Each call has a reply token, which the plugin hands to
  Claude's main conversation silently when the call starts, and which every spoken request
  repeats. A reply must carry it (`--reply-token` on `vox say`, `replyToken` on the tool), so a
  subagent reporting aloud, or injected text that cannot run commands, is not heard. The plugin
  draws the token as `vrt_…`; without the plugin, or with an older one, you see it in full in the
  transcript. It is never spoken. The token proves possession, not identity: an agent that runs
  commands, a forked subagent, or anything that reads the session transcript can still use it.
- **Replies cannot settle a permission.** A reply holding "Stopping Claude now", "Hanging up" or
  the pending permission's codeword is refused. A reply that arrives while a permission waits for
  your answer is held, up to four of them, and plays once the question is settled (at most about
  a minute); it is dropped if the call ends or the bridge is re-bound first.
- **Reply outcomes stay visible.** With the bridge and agentvox plugin updated, a reply received from
  the bound session can leave a dim chat line: `📨` for text handed to the voice transport, or
  `🔇 Not spoken (no-live-call):` when no call could take it, or
  `🔇 Not spoken yet: the call dropped; it may be offered on your next call:` when a dropped call left it for the next one.
  `📨` means sent, not spoken: the voice model may still hold a reply while you talk or while the call is in standby, or drop it. The line is shortened to 240 characters. Refused input shows no line (the tool's result
  carries the error). The bridge hands each line over on the plugin's next one-second poll and
  keeps it for at most six seconds, so a line is lost when the bridge is down or the plugin does
  not poll in time, and is never shown late. These notices add no request, model message or
  replay history; Claude Code also mirrors `ui.log` notices in its own debug logging. Agent Vox
  adds no notice files or event-log text.
- **The bridge never gets in the way.** If it is not running, the hooks and `vox say` fail fast
  and Claude Code carries on as normal.

## Requirements

- **Claude Code** 2.1.286 or later, with messaging enabled. Call says on the bar why it cannot
  call, for example when Agent Vox cannot find the session.
- **Node.js 24** or later, for the `vox` command.
- **An OpenAI API key and project with GPT-Live access.**
- **A browser** that can use your microphone. Chrome, Arc, Brave, Edge and Chromium are tried
  first when Agent Vox looks for an existing tab on macOS; any browser can open the page.
- **macOS** is the tested platform. A few features depend on it or on the terminal you use:
  - Raising the already-open companion tab instead of opening another is macOS-only (it uses
    AppleScript). Elsewhere Call opens a new tab.
  - Stopping Claude mid-turn sends it an Escape keystroke, which needs the session to run inside
    **tmux** or **agterm**. In any other terminal a stop request is still queued for Claude, and
    takes effect at its next tool boundary.

## Configuration

Agent Vox reads settings from your shell and from `~/.agentvox/.env`; a variable set in your shell
wins over the file. It never reads a `.env` in a project, and only the settings below are taken
from the file, so other variables in it (such as `OPENAI_BASE_URL`, `NODE_OPTIONS` or
`AWS_PROFILE`) change nothing: export those in the shell if you need them. That includes AWS
access keys (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`): keys kept in a project `.env` are no
longer read, so keep them in `~/.aws/credentials` (the AWS SDK default chain) or export them. The
file is kept readable by you alone; if other users could read it, the bridge narrows it and says
so. Agent Vox always talks to OpenAI's own API, so `OPENAI_BASE_URL` is ignored.

| Setting              | Purpose                                                                                                                                                                                                                                                                                                                                                |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `OPENAI_API_KEY`     | OpenAI API key used to create GPT-Live sessions. Required for voice.                                                                                                                                                                                                                                                                                   |
| `OPENAI_PROJECT_ID`  | OpenAI project, sent as the `OpenAI-Project` header. Required for voice.                                                                                                                                                                                                                                                                               |
| `VOX_USER_NAME`      | Your name, for the voice model to call you by. Optional; see [Your name](#your-name).                                                                                                                                                                                                                                                                  |
| `VOX_LOG_TRANSCRIPT` | Set to `off` to keep only the length of spoken text in the event log. Optional.                                                                                                                                                                                                                                                                        |
| `VOX_EVENTS_DIR`     | Where the event log is kept (default `~/.agentvox/events`). A directory the bridge creates is readable by you alone; an existing one is left as it is. Optional.                                                                                                                                                                                       |
| `VOX_PORT`           | Port of the bridge (default `7331`; digits only, 1 to 65535; a set value that is not a port, an empty one included, is refused, never replaced by the default; only unset means 7331), for the plugin's bridge start, `vox say`, `vox link`, `vox doctor`, `vox stop` and the `say` tool. Read from the shell only. See [Another port](#another-port). |
| `VOX_BIN`            | Path to the `vox` command, for when Call cannot find it on your `PATH`.                                                                                                                                                                                                                                                                                |
| `VOX_MAILBOX_BUCKET` | S3 bucket that carries phone links. Turns on the [phone link](#phone-link-optional) together with `AWS_REGION`.                                                                                                                                                                                                                                        |
| `AWS_REGION`         | Region of that bucket. AWS credentials come from the SDK's default credential chain.                                                                                                                                                                                                                                                                   |

`vox start` also takes flags (see `vox start --help`): `--port`, `--voice` (default `marin`),
`--user`, `--session <name|id|pid>` to pick a running Claude Code session when you start the
bridge by hand, and `--no-open` to skip opening the browser.

`vox start` binds the bridge to a running interactive Claude Code session: the one in the current
directory (or a parent directory), or the one `--session` names. With no session running it
stops and says so; start Claude Code and press Call (or run `/agentvox:vox`) there instead.

### Another port

The bridge, `vox say` and the `say` tool all follow `VOX_PORT`. The MCP server gets it from the
environment Claude Code gives it, so register it with the port:
`claude mcp add -s user vox -e VOX_PORT=7444 -- vox mcp` (the server name goes before `-e`).

On the CLI path the `vox say` commands Claude runs read `VOX_PORT` from Claude Code's own
environment, so Claude Code itself needs the port. Either start Claude Code from a
shell that has it (`VOX_PORT=7444 claude`, or `export VOX_PORT=7444` first), or set it in the
`env` block of `~/.claude/settings.json` (or a project's `.claude/settings.json`), which Claude
Code applies to every session and the commands it runs:

```json
{
  "env": {
    "VOX_PORT": "7444"
  }
}
```

Merge it into an existing file as with the permission rule. A value in `env` replaces one
exported in the shell. The bridge-down hint, "start it with /agentvox:vox", applies to port `7331`
only: Call and `/agentvox:vox` always start and call the bridge on `7331`, so a bridge on another
port is started by hand with `vox start --port`.

Keep the port out of the command itself. `Bash(vox say:*)` matches `vox say "…"` but not
`VOX_PORT=7444 vox say "…"`: Claude Code's allow rules look past a leading variable assignment
only for a few known-safe variables, and `VOX_PORT` is not one of them, so that form asks for
approval every time (see
[Configure permissions](https://code.claude.com/docs/en/permissions)). With the port in Claude
Code's environment, the command stays `vox say "…"` and the rule matches.

On the CLI path Claude must also run `vox say "<text>"` as the only command in its Bash call: no
`$(...)`, variable assignment, `;`, `&&` or pipe with it. A value it needs comes from an earlier call
and is written into the text. A composed command waits at a permission prompt when any other part of
it is not allowed, and with the sandbox on only a single command that begins with `vox` leaves it.

The plugin's hooks and its status bar always use port `7331`. A bridge on any other port works for
speaking, but it receives no hook events, so the status bar, the Call button, Claude's progress
and spoken permission answers only work with a bridge on `7331`.

### Your name

The voice model calls you by the name in the companion page's address: open
`http://127.0.0.1:7331/?user=Ada` and it speaks with Ada, and Claude sees requests "from Ada".
Without a name it says "the user". `vox start --user Ada` (or `VOX_USER_NAME=Ada`) adds `?user=Ada`
to the page it opens, and so do Call and `/agentvox:vox` when `VOX_USER_NAME` is set in Claude
Code's environment. A phone link minted
from a named page addresses the same person.

A name is at most 40 characters and may not hold control characters or line breaks, the
bidirectional controls, the zero-width space or the byte-order mark, brackets (`< > [ ] { }`),
double quotes, backticks, backslashes or a vertical bar: those are what the voice agent's and
Claude's texts are structured with, or could make a name read differently from what it holds.
Accents, apostrophes, hyphens, any script, emoji and the joiners some names are spelled with are
fine. Invisible characters a name may hold, other than those joiners, are left out of what the
voice agent and Claude read, so a name cannot carry hidden words. A name that breaks the rule is never an error: the call goes ahead and says "the user".
`vox start` and `vox link` print `VOX_USER_NAME not used:` (`VOX_USER_NAME in ~/.agentvox/.env
not used:` when the name came from the settings file) and what they found, and `vox doctor` (or
the `doctor` tool) reports the same, even with no bridge running, so you can see why you are not called by name. A
`vox link --user` you type with such a name is refused, so you can fix it.

## Phone link (optional)

With a private S3 bucket configured, type `/agentvox:link` in the session you are viewing, including
through Remote Control. It starts Agent Vox if needed, binds this session while idle, and prints
a link for one phone call without opening a page on the laptop. If another session has a live or
starting call, it names that session and refuses to move the call. Open the link on your phone;
audio then flows between the phone and OpenAI directly. Each link works once and normally expires
in about 15 minutes; the command shows its actual expiry too.

The link stays in conversation history, syncs to remote viewers and is visible to the model.
Before first use, anyone with a copy can join and take over the call. Only a command you type
directly may mint through `/agentvox:link`; a request spoken into the voice call cannot. Claude is
refused when it runs `vox link` or makes an explicit call to a mint route. A deliberately
disguised call by code running as your user can still mint: this is a limit of same-user
processes, not a supported way to get a link.

You can also use **New link** on the companion page for a link and QR code, or run `vox link`
yourself in a terminal. The bucket carries sealed connection and call-state objects, never audio
or provider credentials; no public server is needed. Setup and the full security model are in
[docs/phone-link.md](docs/phone-link.md).

## Privacy and safety

- **Local only.** The bridge listens on `127.0.0.1` and rejects any request whose `Host` is not a
  loopback name, which blocks DNS-rebinding attacks from web pages you happen to visit.
- **Your keys stay on your machine.** The bridge makes the OpenAI call that starts a session, so
  the API key and project id are never sent to the browser page. AWS credentials, if you use the
  phone link, stay local too and are never logged.
- **Permissions need a spoken, explicit answer.** Each permission request gets a one-time
  codeword. The bridge acts only when the voice model's own speech contains exactly
  "Approving" or "Denying" followed by that codeword, as a sentence on its own. Your raw words are
  never parsed to approve anything, a stale or mismatched codeword does nothing, and the model is
  instructed never to approve on its own. If nobody answers within a minute, the request falls
  through to the normal prompt in the terminal. The same rule governs "stop" and "hang up",
  which are triggered only by the model saying "Stopping Claude now" and "Hanging up".
- **What OpenAI sees.** Your microphone audio and the model's speech travel to OpenAI, and the
  bridge gives the voice model short descriptions of what Claude is doing, the permission
  requests it is waiting on, and, when Claude finishes without speaking, an excerpt of its answer.
  The rest of Claude's output stays in your terminal.
- **The browser can only do a little.** Over its connection the page can end the call and mute its
  own microphone. Everything that steers the voice model goes through the bridge.
- **Hooks run wherever the plugin is enabled, and are harmless.** The plugin's hooks fire in every
  Claude Code session where it is enabled (with a user-scope install, every session of yours); the
  bridge ignores every session except the one it is bound to.
- **Hooks reach the bridge with Claude Code's sandbox on.** The plugin's hooks run outside the
  sandbox that confines Claude's Bash tool, so enabling `sandbox` in your Claude Code settings,
  including with no allowed network domains and local port binding off, does not stop permission
  relay, stop reports or progress from reaching the bridge. Checked on macOS (Seatbelt) with Claude
  Code 2.1.322; Linux's bubblewrap sandbox was not tested.

## Project status

Agent Vox is early software on a 0.x version line. While it stays on 0.x, breaking changes ship as
minor releases and fixes as patch releases. See [RELEASING.md](RELEASING.md) for how releases are
made.

## Contributing

Contributions are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) covers setting up a checkout, the
development loop, testing and changesets. [AGENTS.md](AGENTS.md) maps the code.

## License

[MIT](LICENSE)
