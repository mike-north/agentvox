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

   Where installing an MCP server is not allowed, put the `voice-claude-tools` shell command on
   `PATH` instead. It does the same two things from Claude's Bash tool, with bash and curl only,
   so a call costs no Node startup:

   ```bash
   ln -sfn "$PWD/packages/server/bin/voice-claude-tools" "$(dirname "$(which pnpm)")/voice-claude-tools"
   ```

   Claude falls back to it when the `say` tool is missing (`voice-claude-tools say "Done."`,
   `voice-claude-tools present --title … --summary … --markdown-file notes.md`). Allow it once in
   your permission rules, for example `Bash(voice-claude-tools:*)`, so each spoken reply does not
   ask for approval.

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

From the moment the command runs until the call ends, the plugin draws a one-line bar above the
prompt: an **Open page** button that raises or opens the companion page, the call's state (connecting,
listening, working on a request, waiting for a permission answer, plus the relay code when
`--relay` is on), a **Mute** toggle, and a **Disconnect** button that hangs up from the terminal and leaves the tab
visibly finished. The page starts the call on load, so the whole journey is the one command.
Spoken requests show in the transcript as a single "said" line rather than the envelope the
bridge posts; `ctrl+o` still shows the full text.

The command finds the server through `$VOICE_CLAUDE_BIN`, then `voice-claude` on `PATH`, then
`packages/server/dist/cli.js` next to the plugin. Spoken requests arrive in the session as messages
tagged `[voice-claude · delegation …]`; Claude answers aloud with the `say` tool (or the
`voice-claude-tools` shell command) and keeps anything
long or visual in the terminal; the browser page is only the audio transport. If the bridge is not running, the plugin's hooks and tools fail
fast and never block the session.

## Hosted relay (optional): open the page from a phone or another machine

The bridge only listens on `127.0.0.1`. To use the companion page from another device without
exposing that port, run the small relay in `packages/relay` somewhere public (Fly, a VPS behind
Caddy, anything that terminates HTTPS) and start the bridge with `--relay`:

```bash
voice-claude --relay wss://voice.example.com/bridge
```

The bridge prints a session code such as `ABCD-EFGH` and shows it on the local page. Open the
relay URL on the other device and enter the code (the bridge also logs a link with `?code=`
pre-filled). Everything else works as before: the page negotiates WebRTC with OpenAI directly,
so audio never touches the relay; only the SDP offer/answer and the status/whiteboard event
stream pass through it. The local page keeps working at the same time.

### Deploying the relay

The relay is configured by environment variables: `PORT` (default 8080), `RELAY_PUBLIC_ORIGIN`
(required, the `https://` origin users open), `RELAY_STATIC_DIR` (the built companion page;
defaults to `public/` next to `dist/`) and `RELAY_SESSION_TTL_MS` (default 8 hours).

On Fly, from the repository root:

```bash
fly launch --config packages/relay/fly.toml --dockerfile packages/relay/Dockerfile --no-deploy
```

Edit `app` and `RELAY_PUBLIC_ORIGIN` in `packages/relay/fly.toml` to match, then:

```bash
fly deploy --config packages/relay/fly.toml --dockerfile packages/relay/Dockerfile
```

Anywhere else: `pnpm build`, copy `packages/relay/dist`, its production `node_modules` and
`packages/server/public`, set the variables above and run `node dist/cli.js` behind a TLS
terminator that forwards WebSocket upgrades on `/bridge`. `GET /healthz` reports liveness and the
number of registered sessions.

### Security model

- **No secrets on the relay.** The OpenAI key and project id stay in the laptop's `.env`; the
  bridge performs the OpenAI call itself when the relay forwards `POST /api/session`. The relay
  has nothing worth stealing and needs no accounts.
- **Audio is never relayed.** The relay forwards exactly three page requests (`/api/session`,
  `/api/state`, `/api/conversation/end`) and one event stream (`/api/events`); the media path is browser ⇄ OpenAI over
  WebRTC. Hook endpoints, `/api/bind` and the `say`/`present` tool routes are unreachable
  through the relay by construction.
- **Session codes are the only credential.** Eight characters from a 32-glyph alphabet
  (40 bits), generated on the laptop, valid only while that bridge process is connected and at
  most `RELAY_SESSION_TTL_MS`. A code is bound to one bridge socket; a second bridge presenting
  the same code is refused. Unknown, expired and malformed codes all answer 404 so nothing leaks.
- **The bridge dials out.** Only an outbound WebSocket leaves the laptop; no inbound port is
  opened or forwarded. If the relay is down the bridge keeps retrying with backoff and the local
  page is unaffected.
- **Treat the relay as semi-trusted.** It sees SDP offers (which include local network
  candidates) and whiteboard content. Run your own instance; do not point `--relay` at one you
  do not control.
