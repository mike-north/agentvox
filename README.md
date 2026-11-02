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

From the moment the command runs until the call ends, the plugin draws a one-line bar above the
prompt: a link to the companion page, an **Open page** button, the call's state (connecting,
listening, working on a request, waiting for a permission answer, plus `remote link ready` or
`remote page joined` when a remote link is in play), a **Mute** toggle, and a **Disconnect**
button that hangs up from the terminal and leaves the tab
visibly finished. The page starts the call on load, so the whole journey is the one command.
Spoken requests show in the transcript as a single "said" line rather than the envelope the
bridge posts; `ctrl+o` still shows the full text.

The command finds the server through `$VOICE_CLAUDE_BIN`, then `voice-claude` on `PATH`, then
`packages/server/dist/cli.js` next to the plugin. Spoken requests arrive in the session as messages
tagged `[voice-claude · delegation …]`; Claude answers aloud with the `say` tool and keeps anything
long or visual in the terminal; the browser page is only the audio transport. If the bridge is not running, the plugin's hooks and tools fail
fast and never block the session.

## Remote link through an S3 mailbox (optional)

The bridge only listens on `127.0.0.1`. To join a call from a phone, it can mint a disposable
link: it uploads a self-contained copy of the companion page to a private S3 bucket and passes one
sealed WebRTC offer and answer through the same bucket, then audio flows phone ⇄ OpenAI directly.
No server of yours runs anywhere, and the bucket never holds a secret or any audio.

### Bucket setup

Create a private bucket once (Block Public Access stays on, which is the default), then give the
AWS identity the bridge uses this policy. `ListBucket` is needed so S3 answers 404, not 403, for
an object that does not exist yet; there is no delete permission.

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

Save this CORS rule as `cors.json` and apply it:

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
(for example in the same `.env` as the OpenAI key). Without them the bridge stays local-only and
the remote-link controls are hidden. AWS credentials come from the SDK's default chain
(environment, shared config or profile, SSO); the bridge never prints or logs them. On start it
logs whether remote links are enabled.

### Using it

Press **New remote link** on the local page, or run
`curl -X POST http://127.0.0.1:7331/api/mailbox/link`. Open the returned link on the phone and
the call starts there. Each link is good for one call and expires 15 minutes after it is minted;
mint another for the next call. The terminal bar shows `remote link ready` (even before any call
is live) until a phone takes the link and `remote page joined` once one has. The phone page only sees what the call's data
channel carries (status and whiteboard); it cannot use the hook, bind or tool routes.

### Security model

- **No secrets on any server.** The OpenAI key, project id and AWS credentials stay on the
  laptop. The offer and answer are encrypted under a key that lives only in the link's `#`
  fragment, which browsers never send anywhere.
- **No server-side code.** The bucket holds static objects; nothing of yours executes in the
  cloud, so there is nothing to patch or to compromise there.
- **Audio is never relayed.** The media path is phone ⇄ OpenAI over WebRTC; the bucket carries
  only one sealed offer and one sealed answer per call.
- **The laptop acts on exactly one sealed offer.** It answers the first offer that decrypts
  and ignores any later one, so a replayed or forged upload cannot start a second call.
- **A compromised bucket is bounded.** An attacker with the AWS credential can withhold or delete
  objects (denial of service) and swap the page for a future call, the same ceiling as any
  static host, narrowed because the page is uploaded fresh per call. They cannot read audio, read
  the offer or answer, or make the laptop do more than attempt one session with an offer they
  cannot forge.
- **A leaked link is a taken call.** Whoever opens it first takes the call; the bar then shows
  `remote page joined` and **Disconnect** ends it. Share links deliberately.
- **Loopback only locally.** The local API rejects requests whose `Host` is not a loopback name,
  so a hostile web page cannot reach it through DNS rebinding.
