# voice-claude

Talk to a running Claude Code session through OpenAI's GPT-Live-1 voice model: full-duplex,
interruptible speech on the front; Claude Code (visible in your terminal) doing the work behind it.

See [the design](docs/superpowers/specs/2026-10-30-voice-claude-design.md).

## Setup

1. Build the server and the companion page:

   ```bash
   pnpm install
   pnpm build
   ```

2. Add the local plugin marketplace and install the plugin (hooks, the voice command, and the
   `voice-etiquette` skill) in Claude Code:

   ```text
   /plugin marketplace add /Users/mnorth/Development/voice-claude
   /plugin install voice-claude@voice-claude-local
   ```

3. Register the `say` / `present` tools with Claude Code:

   ```bash
   claude mcp add -s user voice-tools -- node /Users/mnorth/Development/voice-claude/packages/server/dist/mcp/voice-tools.js
   ```

4. Put your OpenAI API key in a `.env` file in the repository root:

   ```bash
   OPENAI_API_KEY=sk-...
   ```

5. In the Claude Code session you want to talk to, run `/voice-claude:voice`. Claude Code already
   has a built-in `/voice` (dictation), which takes the bare name, so the plugin command is
   namespaced. It starts the server in the background (logging to `~/.voice-claude/server.log`),
   or re-binds a running server to the current session, and opens http://127.0.0.1:7331. Press
   **Start voice** on that page.

The command finds the server through `$VOICE_CLAUDE_BIN`, then `voice-claude` on `PATH`, then
`packages/server/dist/cli.js` next to the plugin. Spoken requests arrive in the session as messages
tagged `[voice-claude · delegation …]`; Claude answers aloud with the `say` tool and draws on the
shared whiteboard with `present`. If the bridge is not running, the plugin's hooks and tools fail
fast and never block the session.
