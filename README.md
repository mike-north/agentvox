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

2. Put `voice-claude` on your `PATH`. Claude Code copies installed plugins into its cache, so the
   `/voice-claude:voice` command cannot find the server relative to the plugin; it looks for
   `$VOICE_CLAUDE_BIN`, then `voice-claude` on `PATH`. A symlink into pnpm's global bin
   directory works:

   ```bash
   ln -sfn "$PWD/packages/server/dist/cli.js" "$(dirname "$(which pnpm)")/voice-claude"
   ```

3. Add the local plugin marketplace and install the plugin (hooks, the voice command, and the
   `voice-etiquette` skill) at user scope:

   ```bash
   claude plugin marketplace add /Users/mnorth/Development/voice-claude
   ```

   ```bash
   claude plugin install voice-claude@voice-claude-local -s user
   ```

4. Register the `say` / `present` tools with Claude Code:

   ```bash
   claude mcp add -s user voice-tools -- node /Users/mnorth/Development/voice-claude/packages/server/dist/mcp/voice-tools.js
   ```

5. Put your OpenAI API key in a `.env` file in the repository root:

   ```bash
   OPENAI_API_KEY=sk-proj-...
   OPENAI_PROJECT_ID=proj_...
   ```

   Both are required. GPT-Live session creation returns `403 Voice session access denied`
   unless the request carries an explicit `OpenAI-Project` header, even when the key is already
   scoped to that project. The key must also allow `Live (/v1/live)` if it is a restricted key.

6. In the Claude Code session you want to talk to, run `/voice-claude:voice`. Claude Code already
   has a built-in `/voice` (dictation), which takes the bare name, so the plugin command is
   namespaced. It starts the server in the background (logging to `~/.voice-claude/server.log`),
   or re-binds a running server to the current session, and opens http://127.0.0.1:7331. Press
   **Start voice** on that page.

The command finds the server through `$VOICE_CLAUDE_BIN`, then `voice-claude` on `PATH`, then
`packages/server/dist/cli.js` next to the plugin. Spoken requests arrive in the session as messages
tagged `[voice-claude · delegation …]`; Claude answers aloud with the `say` tool and draws on the
shared whiteboard with `present`. If the bridge is not running, the plugin's hooks and tools fail
fast and never block the session.
