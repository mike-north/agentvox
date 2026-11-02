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
prompt: an **Open page** button that raises or opens the companion page, the call's state
(connecting, listening, working on a request, waiting for a permission answer, plus the remote
link's state when one is in play), a **Mute** toggle, and a **Disconnect** button that hangs up
from the terminal and leaves the tab
visibly finished. The page starts the call on load, so the whole journey is the one command.
Spoken requests show in the transcript as a single "said" line rather than the envelope the
bridge posts; `ctrl+o` still shows the full text.

The command finds the server through `$VOICE_CLAUDE_BIN`, then `voice-claude` on `PATH`, then
`packages/server/dist/cli.js` next to the plugin. Spoken requests arrive in the session as messages
tagged `[voice-claude · delegation …]`; Claude answers aloud with the `say` tool (or the
`voice-claude-tools` shell command) and keeps anything
long or visual in the terminal; the browser page is only the audio transport. If the bridge is not running, the plugin's hooks and tools fail
fast and never block the session.

## Remote link through an S3 mailbox (optional)

The bridge only listens on `127.0.0.1`. To join a call from a phone, it can mint a disposable
link: it uploads a self-contained copy of the companion page to a private S3 bucket and passes one
sealed WebRTC offer and answer through the same bucket, then audio flows phone ⇄ OpenAI directly.
No server of yours runs anywhere, and the bucket never holds a secret or any audio.

### Bucket setup

Create a private bucket once (Block Public Access stays on, which is the default). Pick a bucket
name without dots: the link uses the bucket's virtual-hosted HTTPS address
(`<bucket>.s3.<region>.amazonaws.com`), and a dotted name breaks that address's certificate
match, so the phone cannot load the page.

Then give the AWS identity the bridge uses this policy; there is no delete permission. The
`ListBucket` statement may let S3 answer 404 rather than 403 for an object that does not exist
yet, but S3 can still answer 403 (the `s3:prefix` condition may not match on a read). It does
not matter which: the bridge and the phone both treat either answer as "not there yet".

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:GetObject"],
      "Resource": "arn:aws:s3:::<bucket>/calls/*"
    },
    {
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::<bucket>",
      "Condition": { "StringLike": { "s3:prefix": ["calls/*"] } }
    }
  ]
}
```

Save this CORS rule as `cors.json` and apply it. Today it is not exercised: the page and the
offer and answer URLs all live on the bucket's own origin, so the page's requests are
same-origin. It is kept so a CDN or custom domain can later front the page without breaking the
mailbox requests.

```json
{
  "CORSRules": [
    {
      "AllowedMethods": ["GET", "PUT", "HEAD"],
      "AllowedOrigins": ["*"],
      "AllowedHeaders": ["content-type"],
      "MaxAgeSeconds": 300
    }
  ]
}
```

```bash
aws s3api put-bucket-cors --bucket <bucket> --cors-configuration file://cors.json
```

Save this lifecycle rule as `lifecycle.json` and apply it, so leftover call objects disappear
after a day:

```json
{
  "Rules": [
    {
      "ID": "expire-calls",
      "Status": "Enabled",
      "Filter": { "Prefix": "calls/" },
      "Expiration": { "Days": 1 }
    }
  ]
}
```

```bash
aws s3api put-bucket-lifecycle-configuration --bucket <bucket> --lifecycle-configuration file://lifecycle.json
```

### Bridge configuration

Set `VOICE_CLAUDE_MAILBOX_BUCKET` (the bucket name) and `AWS_REGION` in the bridge's environment
(for example in the same `.env` as the OpenAI key). The `.env` is read even when the shell
already exports some of these; a variable set in the shell wins over the file. Without them the
bridge stays local-only and the remote-link controls are hidden. AWS credentials come from the
SDK's default chain (environment, shared config or profile, SSO); the bridge never prints or logs
them. On start it logs which `.env` it read and whether remote links are enabled.

### Using it

Press **New remote link** on the local page, or run
`curl -X POST http://127.0.0.1:7331/api/mailbox/link`. Open the returned link on the phone and
the call starts there. Each link is good for one call and expires 15 minutes after it is minted;
mint another for the next call. The phone page tries the link once: after that attempt, whether
it connected, failed or was hung up while connecting, **Start** stays disabled and the page asks
for a fresh link.

The terminal bar shows `remote link ready` (even before any call is live) until a phone takes the
link and `remote page joined` once one has. A link minted before a local call started shows as
`remote link pending (busy until this call ends)`, since a phone opening it then is told the
laptop is busy. A pending link cannot be cancelled; it simply expires, so while only a link is
pending the bar offers no **Disconnect**. On the local page the link is shown as text to copy,
not as a link to follow, so a stray click cannot use it up.

The phone page only sees what the call's data channel carries (the live transcript and the call's
own state); it shows no whiteboard, session, permission or hooks chips, and cannot use the hook,
bind or tool routes.

### Security model

- **No secrets on any server.** The OpenAI key, project id and AWS credentials stay on the
  laptop. The offer and answer are encrypted under a key that lives only in the link's `#`
  fragment, which browsers never send anywhere.
- **No server-side code.** The bucket holds static objects; nothing of yours executes in the
  cloud, so there is nothing to patch or to compromise there.
- **Audio is never relayed.** The media path is phone ⇄ OpenAI over WebRTC; the bucket carries
  only one sealed offer and one sealed answer per call.
- **The laptop acts on exactly one sealed offer.** It answers the first offer that decrypts
  and ignores any later one, so a replayed or forged upload cannot start a second call. It reads
  at most 64 KiB of the offer object, so a leaked upload URL cannot make it download a large one.
- **A compromised bucket is bounded.** An attacker with the AWS credential can withhold or delete
  objects (denial of service) and swap the page for a future call, the same ceiling as any
  static host, narrowed because the page is uploaded fresh per call. They cannot read audio, read
  the offer or answer, or make the laptop do more than attempt one session with an offer they
  cannot forge.
- **A leaked link is a taken call.** Whoever opens it first takes the call; the bar then shows
  `remote page joined` and **Disconnect** ends it. Share links deliberately.
- **Loopback only locally.** The local API rejects requests whose `Host` is not a loopback name,
  so a hostile web page cannot reach it through DNS rebinding.
