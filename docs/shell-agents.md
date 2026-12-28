<!-- Running a voice session for an agent without the Claude Code plugin. The README summarises it. -->

# Voice for any Bash-capable agent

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
If a reply that waited in standby, or one the voice service refused, goes unconfirmed, `listen` returns a `reply-not-heard`
notice with the completed request's ID. Give its saved reply in the terminal and listen again.
A retry of `say` for that ID returns `not-heard` without sending another copy.
Listen exits with 0 for a request or reply notice, 3 for timeout, 4 for transport loss, 5 for a wrong or ended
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

For an MCP host, set a nonempty `VOX_SESSION` in the environment of `vox mcp` to offer its
`listen` tool. Without it, use `vox listen --session <id>` to supply the session ID by hand.

For a cloud container, provide `OPENAI_API_KEY`, `OPENAI_PROJECT_ID`, `VOX_MAILBOX_BUCKET`,
and `AWS_REGION` through that environment's secrets. AWS credentials use the SDK's default
chain. Its network policy must allow OpenAI and S3. Share the returned phone link with the human;
anyone holding the link can join until it expires. The shell agent cannot be interrupted by voice
or have its permission prompts answered by voice, so handle those in its terminal workflow.

## Agents that run commands in a sandbox

The bridge that `vox session start` starts runs inside the agent's sandbox. It needs to write to
`~/.agentvox`, which holds its private socket and logs, and to use the network: it listens on a
loopback port and reaches OpenAI and, for a phone link, S3. `vox listen`, `vox say` and
`vox session end` need only the network, to connect to the bridge's socket. When the sandbox
refuses the bridge either one, `vox session start` exits 4 and names what was refused.

Codex's default `workspace-write` sandbox refuses both. Turn on its network access in
`~/.codex/config.toml`:

```toml
[sandbox_workspace_write]
network_access = true
```

Then approve running `vox session start` outside the sandbox when Codex asks, once per session.
Codex asks only under an approval policy that lets it, such as `on-request`; under `never` it
cannot, and the start fails. Every other command stays sandboxed, and nothing else the agent runs
can write to `~/.agentvox`.

If you would rather not approve each start, you can instead let the sandbox write to the bridge's
folder by adding `writable_roots = ["~/.agentvox"]` to that table. No approval is needed then, but
every command the agent runs can change that folder, including the bridge's `.env` settings.

Network access applies to every command the agent runs in the sandbox, not only to `vox`.

When Codex's `shell_environment_policy` passes only some variables to its commands (for example
`inherit = "core"`), a `VOX_PORT` or `VOX_SESSION` exported where Codex started does not reach
`vox`. Pass `--port` and `--session` on the command line instead, or add the variables to
`shell_environment_policy.set`.
