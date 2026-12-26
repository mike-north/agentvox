<!-- Full reference for Agent Vox's settings. The README summarises it. -->

# Configuring Agent Vox

The [README](../README.md#configure-it) covers the settings most people need. This page has the full
reference: every setting, the permission rules for spoken replies, Claude Code's sandbox, running on
another port, how the voice model addresses you, the logs, and stopping the bridge.

## Settings

Agent Vox reads settings from your shell and from `~/.agentvox/.env`; a variable set in your shell
wins over the file. It never reads a `.env` in a project, and only the settings below are taken
from the file, so other variables in it (such as `OPENAI_BASE_URL`, `NODE_OPTIONS` or
`AWS_PROFILE`) change nothing: export those in the shell if you need them. That includes AWS
access keys (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`): keys kept in a project `.env` are no
longer read, so keep them in `~/.aws/credentials` (the AWS SDK default chain) or export them. The
file is kept readable by you alone; if other users could read it, the bridge narrows it and says
so. Agent Vox always talks to OpenAI's own API, so `OPENAI_BASE_URL` is ignored.

| Setting                   | Purpose                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `OPENAI_API_KEY`          | OpenAI API key used to create GPT-Live sessions. Required for voice.                                                                                                                                                                                                                                                                                                           |
| `OPENAI_PROJECT_ID`       | OpenAI project, sent as the `OpenAI-Project` header. Required for voice.                                                                                                                                                                                                                                                                                                       |
| `VOX_USER_NAME`           | Your name, for the voice model to call you by. Optional; see [Your name](#your-name).                                                                                                                                                                                                                                                                                          |
| `VOX_STANDBY`             | Set to `on` to pause during quiet calls. Optional; see [Standby for quiet calls](#standby-for-quiet-calls).                                                                                                                                                                                                                                                                    |
| `VOX_BRIEF_TERMINAL_WORK` | Set to `on` to let the brief each call starts with quote work done in the terminal. Optional; see [Terminal work in the call brief](#terminal-work-in-the-call-brief).                                                                                                                                                                                                         |
| `VOX_LOG_TRANSCRIPT`      | Set to `off` to keep only the length of spoken text in the event log. Optional.                                                                                                                                                                                                                                                                                                |
| `VOX_EVENTS_DIR`          | Where the event log is kept (default `~/.agentvox/events`). A directory the bridge creates is readable by you alone; an existing one is left as it is. Optional.                                                                                                                                                                                                               |
| `VOX_PORT`                | Port of the bridge (default `7331`; digits only, 1 to 65535; a set value that is not a port, an empty one included, is refused, never replaced by the default; only unset means 7331), for the plugin's bridge start, `vox say`, `vox ring`, `vox link`, `vox doctor`, `vox stop` and the `say` and `ring` tools. Read from the shell only. See [Another port](#another-port). |
| `VOX_BIN`                 | Path to the `vox` command, for when Call cannot find it on your `PATH`.                                                                                                                                                                                                                                                                                                        |
| `VOX_MAILBOX_BUCKET`      | S3 bucket that carries phone links. Turns on the [phone link](phone-link.md) together with `AWS_REGION`.                                                                                                                                                                                                                                                                       |
| `VOX_MAILBOX_ENDPOINT`    | Optional HTTPS origin for [Cloudflare R2](phone-link.md#cloudflare-r2) or another S3-compatible service.                                                                                                                                                                                                                                                                       |
| `VOX_MAILBOX_PROFILE`     | Optional AWS shared-config profile for the mailbox. The SDK uses its default credential chain when this setting is empty or unset.                                                                                                                                                                                                                                             |
| `AWS_REGION`              | Signing region for the bucket. Use `auto` for Cloudflare R2.                                                                                                                                                                                                                                                                                                                   |

Treat `~/.agentvox/.env` as a [trust root](security.md). Its mailbox settings can select who
serves the phone page and which credentials the bridge uses.

A nonempty `VOX_MAILBOX_PROFILE` uses the AWS SDK's provider for that named profile, including
shared credentials, SSO and credential processes configured there. If the profile cannot supply
credentials, phone-link signing fails with a credentials error. There is no fallback to another
profile or credential chain. The SDK follows credential sources explicitly named in the profile.
Requests by the SDK's AWS credential clients, such as STS and SSO, require HTTPS and ignore
endpoint overrides from the shell and AWS shared config.

With a mailbox profile selected, set `VOX_MAILBOX_ENDPOINT` for a custom service. Leaving it
empty or unset selects the SDK's regional S3 endpoint and ignores configured endpoint URLs from
both the shell and the AWS shared config. With the mailbox profile empty or unset, the SDK uses its
default credential chain and endpoint resolution. An explicit `VOX_MAILBOX_ENDPOINT` takes
precedence in either case.

`vox start` also takes flags (see `vox start --help`): `--port`, `--voice` (default `marin`),
`--user`, `--session <name|id|pid>` to pick a running Claude Code session when you start the
bridge by hand, and `--no-open` to skip opening the browser.

`vox start` binds the bridge to a running interactive Claude Code session: the one in the current
directory (or a parent directory), or the one `--session` names. With no session running it
stops and says so; start Claude Code and press Call (or run `/agentvox:vox`) there instead.

## Standby for quiet calls

Standby is off by default. To turn it on, set `VOX_STANDBY=on` in `~/.agentvox/.env` before
starting the bridge. With it on, a call can pause after 60 seconds of quiet. Speak to resume.
A call can pause while a long request is still in progress. A reply that arrives during
standby dings and waits for you to speak. After the call resumes, a terminal reply stays
marked as waiting until the bridge finds matching words in the call transcript or
reports that speech was unconfirmed. The Claude Code plugin shows that notice in the
terminal. Shell agents receive it through `listen` or by retrying `say` with the same
request ID. A transcript match is a word-based signal. The intended meaning and speaker
playback remain unverified.

The current page shows a visual alert and plays a falling tone if the microphone
disconnects. A compatible older page without these cues keeps the call active and uses
the spoken microphone warning. Reload older tabs to use the current call protocol and cues.

The companion page and call summary show the savings at the published rates of $0.05 per
active minute and $0.02 per standby minute. A pause still open when the connection is lost
counts toward measured savings only if the call's end was confirmed. With standby off, both
show a conservative estimate based on quiet stretches longer than 60 seconds, excluding
time spent waiting for a spoken request.

A dropped phone call has no voice session while it waits for rejoin. The gap adds no voice
charges or standby savings. A successful rejoin starts a fresh voice session with the same
standby setting, and the call summary includes savings from each connected session.

## Terminal work in the call brief

Each new call, including a move to the phone, starts with a short brief so you can ask what you
were working on. The brief is sent to OpenAI. By default it holds only your latest spoken request,
up to three recent spoken reports and whether a permission is waiting. If you ask about work you
typed, the voice model has to check with the terminal.

To include that work, set `VOX_BRIEF_TERMINAL_WORK=on` in `~/.agentvox/.env` before starting the
bridge. The brief can then also hold an excerpt of the latest prompt you typed, the last tool step
(which can name a command, file or search), a question from the terminal's last reply, and whether
the session was busy or idle. Recognized credentials are redacted, but other sensitive words in
those excerpts can reach OpenAI. Any value other than `on` leaves it off, and the bridge then
doesn't collect that text for the brief.

The setting doesn't change what happens during a call. Permission questions are still described to
the voice model, including those from work you typed. See [Security](security.md) for everything
that leaves your machine.

## Another port

The bridge, `vox say`, `vox ring` and their MCP tools all follow `VOX_PORT`. The MCP server gets it from the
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

## Your name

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

## Spoken replies: the MCP tool or the CLI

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
    "allow": ["mcp__vox__say", "mcp__vox__ring"]
  }
}
```

For the CLI:

```json
{
  "permissions": {
    "allow": ["Bash(vox say:*)", "Bash(vox ring)"]
  }
}
```

The `ring` tool and `vox ring` ask the person to pick up on the companion page. If you renamed
the MCP server, use `mcp__<name>__ring` in the permission rule.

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

**With Claude Code's sandbox on (CLI path).** The sandbox can block the private socket used by
`vox say` and `vox ring` even while the bridge is running. Add the
exclusion and the allow rule together to your user settings, `~/.claude/settings.json` (the
exclusion also ends the sandbox's auto-approval, so without the rule every reply asks for
approval), or choose the MCP tool, which the sandbox does not confine:

```json
{
  "sandbox": {
    "excludedCommands": ["vox say *", "vox ring", "vox doctor", "vox ready"]
  },
  "permissions": {
    "allow": ["Bash(vox say:*)", "Bash(vox ring)", "Bash(vox ready:*)"]
  }
}
```

The exclusion matches only a single command that begins with `vox`: `vox say "<text>"` on its own,
with no `VOX_PORT=` prefix, full path, pipe, heredoc, `&&` or `;`. A command written any other way
stays sandboxed. The listed exclusions cover `vox say`, `vox ring`, `vox doctor` and `vox ready`. A project's `.claude/settings.json`
works only when neither your user settings nor an organization's managed settings set
`allowUnsandboxedCommands: false`; where an organization's policy forbids exclusions, the MCP tool
is the path. If `vox say` runs inside the sandbox without the exclusion, it says the sandbox is the
likely cause and repeats this. Checked on macOS with Claude Code 2.1.322; Linux and
organization-managed sandbox settings are untested. Windows is unsupported.

### Ready with the sandbox on

To use `vox ready` from the asking session on the CLI path, optionally add both entries to
`~/.claude/settings.json`. The exclusion lets the command run outside the sandbox. The
permission rule avoids an approval prompt for that command. Merge the entries into the existing
arrays.

```json
{
  "sandbox": {
    "excludedCommands": ["vox ready"]
  },
  "permissions": {
    "allow": ["Bash(vox ready:*)"]
  }
}
```

Run `vox ready` by itself for the exact-command exclusion to apply. If sandbox policy forbids
exclusions, use the MCP `ready` tool.

## Check the setup and read the logs

These need no OpenAI key and no microphone:

```bash
vox --version          # the installed version
claude plugin list     # agentvox@agentvox, Status: enabled
claude mcp list        # MCP path only: "vox: vox mcp - Connected"
```

The bridge itself starts from a Claude Code session (see the [README's quick start](../README.md#quick-start)). It binds to
that session, so it does not start without one; until a session runs, the checks above are all
there is to run. The start-up log says what is still missing, for example `OPENAI_API_KEY is not
set: hooks and the page work, but voice cannot start`. A bridge started by Call writes it to
`~/.agentvox/server.log`; a bridge started by hand with `vox start` prints it in its terminal.
Every bridge also records the same events, one JSON object per line with the ids of the call and
request they concern, in `~/.agentvox/events/` (set `VOX_EVENTS_DIR` to move it), kept for 14 days.
The log never leaves the laptop, so it keeps what was said in full: your requests, what Claude had
spoken and what the voice model said. Set `VOX_LOG_TRANSCRIPT=off` to keep only their lengths.

## Stopping the bridge

`vox stop` asks the running bridge to exit and waits for the process to finish cleanup and exit. It is the only
supported way to stop it. If a call is up, starting or placed, it refuses and says so, because
stopping would cut the conversation; `vox stop --hang-up` ends the call first and then stops. For a
bridge on another port, set `VOX_PORT`. Do not stop the bridge by signalling whatever listens on the
port by hand: Claude Code sessions with the plugin enabled also keep connections to it.
