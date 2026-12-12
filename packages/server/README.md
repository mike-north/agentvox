<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/mike-north/agentvox/main/docs/brand/logo-dark.svg" />
    <img src="https://raw.githubusercontent.com/mike-north/agentvox/main/docs/brand/logo.svg" alt="Agent Vox" width="240" />
  </picture>
</p>

**Talk to your Claude Code session. It talks back, and keeps working while you do.**

Agent Vox puts a full-duplex voice conversation in front of a Claude Code session you can see and
type into. A realtime voice model (OpenAI GPT-Live, `gpt-live-1.1`) holds the conversation and hands
real work to your session. Claude does it in your terminal and tells you the result out loud in a
few sentences at most, while diffs, JSON and file lists stay on screen. You can interrupt at any time,
approve Claude's permission prompts by voice, and watch a live visualiser and transcript in a
companion browser page.

This package is the `vox` command: the local bridge between the browser page, OpenAI and your
Claude Code session.

## Install

Windows is unsupported.

```bash
npm install -g agentvox
```

Then install the Claude Code plugin, which provides the hooks and a status bar above the prompt
with the Call button (and `/agentvox:vox`, which does the same):

```bash
claude plugin marketplace add mike-north/agentvox
```

```bash
claude plugin install agentvox@agentvox -s user
```

This package is public on npm. The plugin's marketplace is the `mike-north/agentvox` GitHub
repository, which is not public yet, so the two `claude plugin` steps need access to it.

### Choose how Claude speaks: MCP tool or CLI

Claude answers aloud in one of two ways, with the same text, limits and results. Pick one, and
allow its permission rule so each spoken reply does not ask for approval:

| Path         | Claude speaks with              | Set it up with                           | Permission rule   |
| ------------ | ------------------------------- | ---------------------------------------- | ----------------- |
| **MCP tool** | a native `say` tool             | `claude mcp add -s user vox -- vox mcp`  | `mcp__vox__say`   |
| **CLI**      | `vox say "…"` via its Bash tool | nothing more; `vox` is already on `PATH` | `Bash(vox say:*)` |

The rule goes in the `permissions.allow` list of `~/.claude/settings.json` (every project) or a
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

If the file already exists, add the rule as one more string in its existing `permissions.allow`
array instead of pasting over the file or adding a second `"permissions"` key (JSON keeps only
one). Settings files are strict JSON: no comments, no trailing commas. Run `/status` in Claude
Code to confirm the file loaded.

**With Claude Code's sandbox on (CLI path).** The sandbox can refuse the private socket connection `vox say`
makes, so spoken replies can fail even though the bridge is running. Add the
exclusion and the allow rule together to your user settings, `~/.claude/settings.json` (the
exclusion also ends the sandbox's auto-approval, so without the rule every reply asks for
approval), or choose the MCP tool, which the sandbox does not confine:

```json
{
  "sandbox": {
    "excludedCommands": ["vox say *", "vox doctor", "vox ready"]
  },
  "permissions": {
    "allow": ["Bash(vox say:*)", "Bash(vox ready:*)"]
  }
}
```

The exclusion matches only a single command that begins with `vox`: `vox say "<text>"` on its own,
with no `VOX_PORT=` prefix, full path, pipe, heredoc, `&&` or `;`. A command written any other way
stays sandboxed. These settings exclude `vox say`, `vox doctor` and `vox ready`. A project's
`.claude/settings.json` works only when neither your user settings nor an organization's managed settings set
`allowUnsandboxedCommands: false`; where an organization's policy forbids exclusions, the MCP tool
is the path. If `vox say` runs inside the sandbox without the exclusion, it says the sandbox is the
likely cause and repeats this. Checked on macOS with Claude Code 2.1.322; Linux and organization-managed sandbox settings are untested. Windows is unsupported.

### Check the setup

Without an OpenAI key or a microphone, `vox --version`, `claude plugin list` (shows
`agentvox@agentvox` enabled) and, for the MCP path, `claude mcp list` (shows `vox` connected) confirm
the install. The bridge binds to a running Claude Code session and starts from it with Call
(or `/agentvox:vox`), so until a session runs those checks are all there is to run. Its log,
`~/.agentvox/server.log` (or the terminal, for a bridge started by hand with `vox start`), says
what is still missing. The bridge also records each of those lines as a JSON event, with the ids
of the call and request it concerns, in `~/.agentvox/events/` (or `VOX_EVENTS_DIR`), kept for 14
days. It keeps spoken text in full; `VOX_LOG_TRANSCRIPT=off` keeps only its length.

### Another port

The bridge, `vox say` and the `say` tool follow `VOX_PORT` (default `7331`); register the MCP
server for another port with `claude mcp add -s user vox -e VOX_PORT=<port> -- vox mcp`. The
plugin's hooks and its status bar always use `7331`, so a bridge on another port gets no hook
events: no status bar or Call button, progress or spoken permission answers. Call and
`/agentvox:vox` start and call the bridge on `7331` only.

The `vox say` commands Claude runs read `VOX_PORT` from Claude Code's own environment. Start Claude Code from a shell that has it (`VOX_PORT=<port> claude`), or set it in
the `env` block of a settings file, which Claude Code applies to every session and the commands
it runs (a value there replaces one exported in the shell):

```json
{
  "env": {
    "VOX_PORT": "7444"
  }
}
```

Do not put the port in the command: `Bash(vox say:*)` does not match `VOX_PORT=7444 vox say "…"`,
because Claude Code's allow rules look past a leading variable assignment only for a few
known-safe variables, so that form asks for approval every time.

On the CLI path Claude must also run `vox say "<text>"` as the only command in its Bash call: no
`$(...)`, variable assignment, `;`, `&&` or pipe with it. A value it needs comes from an earlier call
and is written into the text. A composed command waits at a permission prompt when any other part of
it is not allowed, and with the sandbox on only a single command that begins with `vox` leaves it.

## Quick start

1. Finish [Install](#install), including
   [choosing the MCP tool or the CLI](#choose-how-claude-speaks-mcp-tool-or-cli) and allowing
   its permission rule.

2. Put your OpenAI credentials in `~/.agentvox/.env` (or export them in the shell you start
   Claude Code from). Agent Vox reads only that file, never a project's `.env`, and keeps it
   readable by you alone:

   ```bash
   # ~/.agentvox/.env
   OPENAI_API_KEY=sk-proj-...
   OPENAI_PROJECT_ID=proj_...
   ```

   The key needs GPT-Live access. This is the same
   whether Claude speaks through the MCP tool or the `vox` command. `vox doctor` (or the `doctor`
   tool) says where Agent Vox is looking, and points out a project `.env` that holds these
   settings and is no longer read.

3. In the Claude Code session you want to talk to, press **Call** on the bar above the prompt (or
   run `/agentvox:vox`).

The bridge starts in the background, the companion page opens at <http://127.0.0.1:7331> and
starts the call. Allow microphone access and talk.

## The `vox` command

| Command                                | Does                                                                                                                                                                                                                                                                                    |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vox start [options]`                  | Starts the bridge and opens the companion page. Call (and `/agentvox:vox`) runs this for you.                                                                                                                                                                                           |
| `vox say --reply-token <token> <text>` | Speaks a reply as short as can be while giving you what you need to understand and decide, at most six sentences (900 characters) through the call. This is how Claude answers aloud; the token is the call's, from the latest Agent Vox message, and a reply without it is not spoken. |
| `vox mcp`                              | Runs an MCP server that gives Claude a native `say` tool: `claude mcp add -s user vox -- vox mcp`.                                                                                                                                                                                      |
| `vox ready`                            | Gets a call ready for the Claude Code session running it: binds the bridge there when no call is up anywhere and opens the page. It never starts a call; you press Call. For sessions with no Call button, such as a project thread.                                                    |
| `vox probe <text>`                     | Types `<text>` into a running session as a real message, to check the connection, and prints any reply.                                                                                                                                                                                 |
| `vox stop`                             | Stops the running bridge and waits until its port is closed. It refuses while a call is up; `vox stop --hang-up` ends the call first.                                                                                                                                                   |
| `vox --version`                        | Prints the version.                                                                                                                                                                                                                                                                     |

Each subcommand has its own `--help` (`vox say --help`, `vox start --help`, `vox probe --help`,
`vox ready --help`, `vox stop --help`, `vox mcp --help`).

## Requirements

- Node.js 24 or later
- Claude Code 2.1.286 or later, with messaging enabled, and a running interactive session for
  the bridge to bind to (`vox start` and `vox probe` stop with a message when there is none)
- An OpenAI API key and project with GPT-Live access
- A browser with microphone access
- macOS is the tested platform

## Privacy and safety

The bridge listens only on `127.0.0.1`, and your OpenAI key never reaches the browser page. A
permission is approved or denied only when the voice model itself speaks an exact phrase with a
one-time codeword; your raw speech is never parsed to approve anything.

## More

Full documentation, configuration, the optional phone link and the security model are in the
[Agent Vox repository](https://github.com/mike-north/agentvox#readme).

## License

MIT
