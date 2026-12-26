<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/logo-dark.svg" />
    <img src="https://github.com/mike-north/agentvox/raw/main/docs/brand/logo-dark.svg" alt="Agent Vox" width="240" />
  </picture>
</p>

<p align="center"><strong>Talk to your coding agent. It talks back, and keeps working while you do.</strong></p>

Agent Vox puts a spoken conversation in front of a coding-agent session. You talk to a realtime
voice model ([OpenAI GPT-Live](https://developers.openai.com/api/docs/guides/live-delegation)) in a
browser tab. Anything that needs real work is handed to your agent, which does it in its terminal
as usual and tells you the result out loud, briefly. Diffs, JSON and file lists stay on screen.

Everything runs on your own machine with your own OpenAI key. There is no Agent Vox service to
sign up for and no server run by anyone else in the middle (see [Security model](#security-model)).

## What it feels like

> **You:** The parser tests are failing on CI. Can you take a look?
>
> **Agent Vox:** On it.
>
> _In the terminal, Claude Code reads the failing tests and runs them._
>
> **Agent Vox:** Two tests fail in the parser. Both expect a trailing newline that the formatter
> stopped emitting. The details are in the terminal.
>
> **You:** Okay, put the newline back.
>
> _Claude Code asks for permission to run the test suite._
>
> **Agent Vox:** I'd like to run the parser tests. Okay to go ahead?
>
> **You:** Yes, go ahead.

- **It's a conversation.** Talk over it and it stops and listens. Ask it to stop and the agent's
  work is interrupted; ask it to hang up and the call ends while the work carries on.
- **The terminal stays the source of truth.** It's the same session you can see and type into.
  Replies by voice are short; detail stays on screen.
- **Permissions by voice.** When Claude Code asks to run a tool, the voice model asks you, and your
  spoken yes or no answers the prompt in the terminal.
- **A companion page** shows your voice, the agent's work and the model's speech, with an optional
  live transcript.
- **Join from your phone** (optional) with a one-call link, so you can step away from the desk.
- **Spend less on quiet calls** with [optional standby](docs/configuration.md#standby-for-quiet-calls).

## Where you can use it

| Agent                                 | How you talk to it                                                                                                                                                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Claude Code** (terminal or desktop) | Best supported. With the Agent Vox plugin you get a **Call** button above the prompt, spoken progress and voice permissions. Claude Code 2.1.286 or later, with messaging enabled.                      |
| **Any agent that can run Bash**       | Through `vox session start`, `vox listen` and `vox say`, with no plugin or MCP server. This also works for an agent in a cloud container. See [Voice for any Bash-capable agent](docs/shell-agents.md). |
| **Codex**                             | The plugin installs, but Agent Vox has no Codex session adapter yet, so calls still need Claude Code or the Bash path above.                                                                            |

You talk through a browser tab on the machine running Agent Vox, or on your phone with the optional
[phone link](#optional-storage-for-the-phone-link). macOS is the tested platform, and Windows is
unsupported. A few features depend on macOS or your terminal: raising the already-open page uses AppleScript, and stopping Claude mid-turn needs the
session to run in **tmux** or **agterm** (elsewhere a stop takes effect at Claude's next tool
boundary).

## Set it up

You need **Node.js 24** or later, a browser that can use your microphone, and an **OpenAI API key
and project with GPT-Live access**.

### 1. Install the `vox` command

```bash
npm install -g agentvox
```

`vox` is the bridge that connects the voice model, the browser page and your agent. It runs on
your machine and listens only on `127.0.0.1`.

### 2. Provide your OpenAI API key

Agent Vox needs two values from OpenAI: an API key and the id of the project it belongs to. Put
them in `~/.agentvox/.env`, created so only you can read it:

```bash
mkdir -m 700 -p ~/.agentvox
(umask 077; ${EDITOR:-nano} ~/.agentvox/.env)
```

```bash
OPENAI_API_KEY=sk-proj-...
OPENAI_PROJECT_ID=proj_...
```

Or export the same two variables in the shell you start your agent from; a variable in your shell
wins over the file. Both are required: GPT-Live refuses to create a session without an explicit
project, and a restricted key must allow the `Live (/v1/live)` endpoint.

Agent Vox reads only this one `.env` file. It never reads a `.env` in your project, so a repository
you open can't redirect your key or your audio. If the file is readable by other users, the bridge
narrows it to you and tells you. You can add the key while the bridge is running; the next call
picks it up.

Your OpenAI usage is billed to your OpenAI account. Audio goes from your browser to OpenAI and is
charged at GPT-Live's rates.

### 3. Decide whether to install the Claude Code plugin

The Agent Vox plugin is what makes Agent Vox feel built into Claude Code: it adds the `/vox`
commands, hooks that report Claude's activity to the bridge, and a mod that draws a status bar with
a **Call** button above the prompt. It's optional. The bridge works without it, with fewer features.

|                                                    | With the plugin                      | Without it                                                   |
| -------------------------------------------------- | ------------------------------------ | ------------------------------------------------------------ |
| Start a call                                       | **Call** button or `/vox`            | Run `vox start` in a terminal, in your project's directory   |
| Claude receives spoken requests                    | Yes, even in an idle desktop session | Yes, posted to the session's messaging socket                |
| Claude answers aloud                               | Yes                                  | Yes                                                          |
| Voice model hears Claude's progress                | Yes                                  | No                                                           |
| Answer permission prompts by voice                 | Yes                                  | No, answer them in the terminal                              |
| Status bar with Mute, Hang up and the call's state | Yes                                  | No                                                           |
| Phone link from the session (`/agentvox:link`)     | Yes                                  | Use **New link** on the page, or `vox link` in your terminal |

To install it:

```bash
claude plugin marketplace add mike-north/agentvox
claude plugin install agentvox@agentvox -s user
```

Or in one step: `npx plugins add mike-north/agentvox --target claude-code`.

With `-s user` the plugin is active in every Claude Code session you run. Its hooks report to the
bridge only when one is running, fail fast when none is, and are ignored for every session but the
one on the call. Use `-s project` to enable it for one project only. To stop using it, run
`claude plugin uninstall agentvox@agentvox -s user`. Coming from the older `vox@agentvox` plugin?
See [Upgrading](docs/upgrading.md).

For an agent other than Claude Code, skip the plugin and follow
[Voice for any Bash-capable agent](docs/shell-agents.md).

### 4. Choose how Claude speaks: MCP tool or CLI

Claude answers aloud either with a native `say` tool from an MCP server, or by running
`vox say "…"` through its Bash tool. Both take the same text and give the same results; pick one
and switch later if you like.

| Path         | Set it up with                          | Allow this permission rule |
| ------------ | --------------------------------------- | -------------------------- |
| **MCP tool** | `claude mcp add -s user vox -- vox mcp` | `mcp__vox__say`            |
| **CLI**      | nothing more; `vox` is on your `PATH`   | `Bash(vox say:*)`          |

Add the rule to `permissions.allow` in `~/.claude/settings.json`, or Claude asks for approval
before every spoken reply:

```json
{
  "permissions": {
    "allow": ["mcp__vox__say"]
  }
}
```

If you use Claude Code's sandbox, the MCP tool is the simpler choice: the sandbox can block the
connection `vox say` makes. [Configuring Agent Vox](docs/configuration.md#spoken-replies-the-mcp-tool-or-the-cli)
has the sandbox settings for the CLI path, the matching rules for `doctor`, and how to merge rules
into an existing settings file.

### 5. Check it

```bash
vox --version          # the installed version
claude plugin list     # agentvox@agentvox, Status: enabled (if you installed the plugin)
claude mcp list        # MCP path only: "vox: vox mcp - Connected"
```

## Quick start

In the Claude Code session you want to talk to, press **Call** on the bar above the prompt. You
can also type `/agentvox:vox` in a host that can verify you typed it. The companion page at
<http://127.0.0.1:7331> starts the call. Allow microphone access if the browser asks. Use **End**
on the page or **Hang up** on the bar to finish.

Without the command hook, `/agentvox:vox` rings from the current session. `vox ring` and the
`ring` tool also request pickup through the running bridge. Press **Start call** on the page
before the five-minute countdown ends. If the ring expires, you can ring again. A call or
another session's pending ring must finish before you can ring.

Without the plugin, start Claude Code, then run `vox start` in another terminal in the same
directory (or `vox start --session <name|id|pid>`). It binds to that session and opens the page.

A call stays in one session. Pressing Call in another session while a call is up asks whether to
hang up the first one. Hanging up ends only the call; the work in the terminal carries on. To stop
the bridge itself, run `vox stop`; it refuses while a call is up.

Where you can't press Call or type a slash command, such as a Claude project thread running on
your machine (your words reach the session as plain text), ask Claude for a call. It runs `vox
ready` (or the MCP `ready` tool), which binds Agent Vox to that session when no call is up anywhere
and opens the page. No call starts until you press **Call** there, so nothing is spent until you do.

The optional CLI sandbox setup uses the exact `vox ready` exclusion and the `Bash(vox ready:*)`
permission rule. [Ready with the sandbox on](docs/configuration.md#ready-with-the-sandbox-on)

If something isn't working, `vox doctor` reports what the bridge is doing and what's missing,
without printing any secret.

## Optional: storage for the phone link

Joining calls from your phone is the only feature that needs storage credentials. Choose
[Amazon S3](docs/phone-link.md#amazon-s3) or [Cloudflare R2](docs/phone-link.md#cloudflare-r2)
for the mailbox; both setups avoid daily sign-in. S3 versioning pins the phone page to the link,
while R2 takes fewer steps and requires trust in everyone who can write to the bucket.

The phone link needs a way for your phone to reach a bridge that listens only on your laptop's
loopback address. The bridge uploads the phone page to your private bucket. The phone sends a
sealed connection offer through the bucket, the bridge writes a sealed answer, and audio then
flows directly between the phone and OpenAI. The storage secret access key stays with the bridge.

Then type `/agentvox:link` in Claude Code, press **New link** on the companion page, or run
`vox link` in your terminal. You get a link and QR code good for one call, which normally expires
in about 15 minutes. Opening it starts the call or takes over your current call. For a shell-session
invitation, press **Start call** on the phone. Treat the link like a password until you've used it.

If the phone disconnects, it can rejoin the same conversation for up to 60 minutes by
default. Keep the call tab open. Reloading that tab can also reconnect while its signed
page address is valid. The bridge keeps the conversation during the drop and opens a new
voice session when the phone returns. Use **End call** on the laptop page or `vox hang-up`
in your terminal to revoke rejoin. Starting a laptop call or making a new phone link also
revokes it.

The phone tab holds a rejoin credential in session storage for the remaining window.
Short-lived storage credentials can shorten that window if the phone disconnects before it
receives fresh signed routes. `vox doctor` shows the effective time. Long-lived credentials
such as an IAM user key or Cloudflare R2 avoid this limit. If you configure rejoin for longer
than 24 hours, someone who gets physical possession of your phone during that time may be
able to rejoin the call. Keep the bucket's page retention at least as long as the time you
expect its signed reload address to work.

## Configure it

Settings come from your shell or `~/.agentvox/.env` (the shell wins). These are the ones you are
most likely to change:

| Setting                    | What it does                                                                        |
| -------------------------- | ----------------------------------------------------------------------------------- |
| `OPENAI_API_KEY`           | Your OpenAI API key. Required for voice.                                            |
| `OPENAI_PROJECT_ID`        | Your OpenAI project id. Required for voice.                                         |
| `VOX_USER_NAME`            | Your name, so the voice model calls you by it instead of "the user".                |
| `VOX_LOG_TRANSCRIPT`       | Set to `off` to keep only the lengths of what was said in the local event log.      |
| `VOX_EVENTS_DIR`           | Where the local event log is kept (default `~/.agentvox/events`, kept for 14 days). |
| `VOX_MAILBOX_BUCKET`       | S3 bucket for the phone link. Optional.                                             |
| `VOX_MAILBOX_ENDPOINT`     | HTTPS origin for an S3-compatible service such as R2. Optional.                     |
| `VOX_MAILBOX_PROFILE`      | AWS shared-config profile for mailbox credentials. Optional.                        |
| `VOX_PHONE_REJOIN_MINUTES` | Rejoin window in minutes. Defaults to 60. Use 0 to disable. Maximum 10078.          |
| `AWS_REGION`               | Region of that bucket.                                                              |
| `VOX_PORT`                 | Port of the bridge (default `7331`). Read from the shell only.                      |
| `VOX_BIN`                  | Path to `vox`, when Call can't find it on your `PATH`.                              |

`vox start` also takes `--voice <name>` (the GPT-Live voice, default `marin`), `--user <name>`,
`--port <n>`, `--session <name|id|pid>` and `--no-open`; run `vox start --help` for the list.

The bridge logs to `~/.agentvox/server.log` when Call starts it, and records each call's events in
`~/.agentvox/events/`. Both stay on your machine.

[Configuring Agent Vox](docs/configuration.md) has the full reference: running on another port,
the rules for names, Claude Code's sandbox, permission rules for `doctor`, and the logs.

## Security model

Agent Vox is built so that your keys, your code and your session stay on your machine, and so that
no server run by a third party (including the Agent Vox project) sits between you and your agent.
The only outside services involved are OpenAI, which runs the voice model, and, if you turn on the
phone link, a private bucket you control.

- **Local only.** The bridge listens on `127.0.0.1` and on a private Unix socket in
  `~/.agentvox/run/`. It rejects requests whose `Host` isn't a loopback name, which blocks web pages
  you visit from reaching it through DNS rebinding. Nothing on your network can connect to it.
  On macOS and Linux, other accounts on the same computer can't use it either.
- **Your keys stay with the bridge.** The bridge creates each voice session itself, so the OpenAI
  key stays off the browser page. The storage secret access key stays with the bridge too.
  See [what the phone link carries](docs/phone-link.md#security-model).
- **Audio goes straight to OpenAI.** The browser (or phone) and OpenAI exchange audio directly over
  WebRTC. The bridge doesn't relay audio, and Agent Vox sends no telemetry anywhere.
- **What OpenAI sees.** During calls, OpenAI receives audio, short progress and permission notes,
  and spoken replies. At the start of a call or phone handover, the bridge also sends a short
  work brief. The bridge collects this context while it is bound to a session, including between
  calls. **End conversation** discards it, and collection resumes with the next call. By default the brief holds only an excerpt of your latest spoken request, up to three
  recent accepted `say` reports with a possible question from them, and whether a permission is
  waiting. Set `VOX_BRIEF_TERMINAL_WORK=on` to also include excerpts of prompts you type in the
  terminal, the last tool step, a question from a terminal reply, and whether the session was busy
  or idle ([what this shares](docs/configuration.md#terminal-work-in-the-call-brief)). The bridge
  redacts recognized credentials from the brief. For shell sessions, the brief carries over on
  phone handover or when the same caller reconnects after a dropped call. After an ordinary
  hang-up, the next shell call starts without a work brief even if the shell is still bound.
  [Details on what leaves your machine](docs/security.md).
- **Only a deliberate answer approves anything.** Your raw words are never parsed to approve a
  permission, stop the agent or hang up. The bridge acts only when the voice model speaks an exact
  phrase, and a permission needs a one-time codeword tied to that request. If nobody answers within
  a minute, the prompt falls back to the terminal.
- **Only what the agent chooses to say is spoken.** Nothing else the agent writes is read aloud.
  Each reply must also carry the call's reply token, which keeps subagent reports and injected text
  from being spoken (its limits are in [How Agent Vox works](docs/how-it-works.md)).
- **The phone link has no server.** The bucket is yours and private. Its offer, answer and call
  state are sealed with AES-256-GCM under keys that only the bridge and the phone hold, and on a
  versioned bucket each link pins the exact page version it was minted for. Audio goes directly to
  OpenAI. With the recommended lifecycle rules, the bucket's objects expire after about a day. Anyone who can write to the bucket is
  trusted, so keep it to yourself.
- **Logs stay local.** The event log is private to you and stays on your machine. It keeps what was
  said unless you set `VOX_LOG_TRANSCRIPT=off`.
- **The bridge never gets in the way.** If it isn't running, the plugin's hooks and `vox say` fail
  fast and Claude Code carries on as normal.

[Privacy and safety in detail](docs/security.md) lists each property and its limits, and
[the phone link guide](docs/phone-link.md) has the phone link's full threat model.

## Share feedback

Type `/agentvox:vox-feedback` in Claude Code to draft a bug report or feature request. It leaves
out conversation content and identifying details, and files nothing until you approve the exact
draft. Filing uses the GitHub CLI (`gh`); without it you get the draft to file yourself. You can
also [open an issue](https://github.com/mike-north/agentvox/issues) directly.

## More documentation

- [How Agent Vox works](docs/how-it-works.md): the pieces, how requests and replies travel, and
  what you see in the session.
- [Configuring Agent Vox](docs/configuration.md): every setting and option.
- [Voice for any Bash-capable agent](docs/shell-agents.md): the `vox session` and `vox listen` loop.
- [Phone link through an S3 mailbox](docs/phone-link.md): bucket setup and threat model.
- [Privacy and safety in detail](docs/security.md).
- [Upgrading from the `vox` plugin](docs/upgrading.md).

## Project status

Agent Vox is early software on a 0.x version line. Breaking changes ship as minor releases and
fixes as patch releases. [RELEASING.md](RELEASING.md) describes how releases are made.

## Contributing

Contributions are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) covers setting up a checkout, the
development loop, testing and changesets, and [AGENTS.md](AGENTS.md) maps the code.

## License

[MIT](LICENSE)
