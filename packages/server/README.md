<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/mike-north/agentvox/main/docs/brand/logo-dark.svg" />
    <img src="https://raw.githubusercontent.com/mike-north/agentvox/main/docs/brand/logo.svg" alt="Agent Vox" width="240" />
  </picture>
</p>

**Talk to your Claude Code session. It talks back, and keeps working while you do.**

Agent Vox puts a full-duplex voice conversation in front of a Claude Code session you can see and
type into. A realtime voice model (OpenAI GPT-Live, `gpt-live-1`) holds the conversation and hands
real work to your session. Claude does it in your terminal and tells you the result out loud in a
sentence or two, while diffs, JSON and file lists stay on screen. You can interrupt at any time,
approve Claude's permission prompts by voice, and watch a live visualiser and transcript in a
companion browser page.

This package is the `vox` command: the local bridge between the browser page, OpenAI and your
Claude Code session.

## Install

```bash
npm install -g agentvox
```

Then install the Claude Code plugin, which provides the `/vox:voice` command, the hooks and a
status bar above the prompt:

```bash
claude plugin marketplace add mike-north/agentvox
```

```bash
claude plugin install vox@agentvox -s user
```

This package is public on npm. The plugin's marketplace is the `mike-north/agentvox` GitHub
repository, which is not public yet, so the two `claude plugin` steps need access to it.

### Choose how Claude speaks: MCP tool or CLI

Claude answers aloud in one of two ways, with the same text, limits and results. Pick one, and
allow its permission rule (in the `permissions.allow` list of `~/.claude/settings.json`) so each
spoken reply does not ask for approval:

| Path         | Claude speaks with              | Set it up with                           | Permission rule   |
| ------------ | ------------------------------- | ---------------------------------------- | ----------------- |
| **MCP tool** | a native `say` tool             | `claude mcp add -s user vox -- vox mcp`  | `mcp__vox__say`   |
| **CLI**      | `vox say "…"` via its Bash tool | nothing more; `vox` is already on `PATH` | `Bash(vox say:*)` |

### Check the setup

Without an OpenAI key or a microphone, `vox --version`, `claude plugin list` (shows
`vox@agentvox` enabled) and, for the MCP path, `claude mcp list` (shows `vox` connected) confirm
the install. The bridge binds to a running Claude Code session and starts from it with
`/vox:voice`, so until a session runs those checks are all there is to run. Its log,
`~/.agentvox/server.log` (or the terminal, for a bridge started by hand with `vox start`), says
what is still missing.

The bridge, `vox say` and the `say` tool follow `VOX_PORT` (default `7331`); register the MCP
server for another port with `claude mcp add -s user vox -e VOX_PORT=<port> -- vox mcp`. The
plugin's hooks always report to `7331`, so a bridge on another port gets no hook events: no
status bar, progress or spoken permission answers.

## Quick start

1. Put your OpenAI credentials in a `.env` file in your project (or export them in your shell):

   ```bash
   OPENAI_API_KEY=sk-proj-...
   OPENAI_PROJECT_ID=proj_...
   ```

   The key needs GPT-Live access.

2. In the Claude Code session you want to talk to, run `/vox:voice`.

The bridge starts in the background and the companion page opens at <http://127.0.0.1:7331>.
Allow microphone access and talk.

## The `vox` command

| Command               | Does                                                                                                           |
| --------------------- | -------------------------------------------------------------------------------------------------------------- |
| `vox start [options]` | Starts the bridge and opens the companion page. `/vox:voice` runs this for you.                                |
| `vox say <text>`      | Speaks one or two short sentences (at most 400 characters) through the call. This is how Claude answers aloud. |
| `vox mcp`             | Runs an MCP server that gives Claude a native `say` tool: `claude mcp add -s user vox -- vox mcp`.             |
| `vox probe <text>`    | Posts `<text>` into a running session as a message and prints any reply, to check the connection.              |
| `vox --version`       | Prints the version.                                                                                            |

Each subcommand has its own `--help` (`vox say --help`, `vox start --help`, `vox mcp --help`).

## Requirements

- Node.js 24 or later
- Claude Code 2.1.224 or later, with messaging enabled, and a running interactive session for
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
