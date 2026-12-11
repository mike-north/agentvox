---
name: voice-shell-session
description: Use when the user wants to talk to this agent by voice and the agent has only Bash, with no Agent Vox plugin or MCP server.
---

# Talk to a Bash-capable agent by voice

Have a version of Agent Vox with shell-session support on PATH in the agent's environment. The
CLI uses Node.js 24 or newer, Bash, and curl with Unix socket support. Keep the bridge and agent
in the same environment so the commands can reach its private socket.

## Run the loop

1. Run `vox session start --json`. Save the returned `sessionId` as `session_id` and give the
   returned `link` to the user to open. Share it privately. A phone link grants access to anyone
   holding it until the invitation is used or expires. With no S3 mailbox the link opens the
   local companion page on the bridge's machine. If a reused bridge reports a startup output
   failure, use the UUID from stderr as `session_id` and run
   `vox session start --session "$session_id" --json` with the same options to recover the join
   record. Any process with access to the bridge’s private socket can recover a pending invitation
   using its session ID. Keep private-socket access within the same trust boundary as the bridge’s
   other local commands.
2. Run `vox listen --session "$session_id" &` as a background job. Save its job handle or Bash
   PID and wait for its result in the same shell. Bash exposes the PID as `$!`, which you can
   save as `listener_pid` and pass to `wait "$listener_pid"`. One-shot listen waits 45 seconds by default. <!-- vox-contract: listen-timeout -->
   If you can watch live output, use `vox listen --session "$session_id" --follow`
   instead. Read only complete lines from a follow stream.
3. Delivery is at least once. After a listener stalls or its lease expires, two hosts can both
   see the same request ID. Run a single listener if the hosts do not share their handled IDs.
   Keep each handled ID with its saved reply and disposition where a restarted listener can
   read them. Set `request_id` from the `Request:` line. For a handled ID, skip directly to step 5
   even if the first send never happened.
4. For a new ID, do the work. Read the `User` lines as the request and the `Voice model` lines as
   conversation context. Act on the request as transcribed. Ask one short question if it seems
   wrong or you need a decision. The main agent sends the spoken reply for work it delegates.
   Save `request_id`, the spoken reply as `reply`, and its disposition as `pending` together before
   attempting to send. Use one or two speakable sentences when possible,
   with at most six sentences and at most 900 characters. Keep code, paths, lists, and long output in the <!-- vox-contract: say-limits -->
   terminal. Explain any question or choice aloud so the user can answer without a screen.
   With several questions, say how many, name them, and ask one at a time unless the user asks for
   all of them. Shorten the text if the bridge reports that it exceeds the token budget.
5. Load the handled record's saved reply and disposition into `reply` and `disposition`.
   Run this Bash example for that record.

   ```bash
   if [[ "$disposition" == pending ]]; then
     vox say --session "$session_id" --request "$request_id" -- "$reply"
   fi
   ```

6. If the saved disposition already records completion, listen again. After a send, read the reply
   outcome even on exit code 0. A sent reply, `no-live-call`, or `not-heard` completes the request.
   Record that disposition and give any unspoken reply in the terminal. If the result says the
   call could not accept the reply yet, keep it pending and retry step 5 with the same ID and
   saved reply. If the result says the reply is held, Agent Vox will speak it to that call itself:
   record the request as complete and listen again. If the bridge is down, give the reply in the terminal and
   keep the saved reply pending until the session is confirmed gone or the bridge reports
   completion. On a lost or interrupted send, retry the same ID and saved reply. If the bridge
   refuses the text, correct the saved reply before retrying. Advance to the next request
   after completion. After an idle timeout, listen again. For a busy listener, wait for the
   active attempt. For an expired delivery, listen again. A `reply-not-heard` result from listen
   gives the ID of a completed request. Give its saved reply in the terminal and listen again.
   Read stderr for other failures
   before continuing.
7. When done, stop any follow listener and run `vox session end --session "$session_id"`. Ctrl-C
   or SIGTERM lets follow finish its current bounded poll and output. Ending the session retires
   the invitation and outstanding requests. If it says the caller has not been told yet, Agent Vox
   holds the notice and speaks it once the call can take it. The user can hang up the still-open
   call.

## Exit codes

| Command         | Code | Meaning                                                               |
| --------------- | ---: | --------------------------------------------------------------------- |
| `session start` |    0 | Session and join link printed.                                        |
| `session start` |    1 | Startup or invitation failed.                                         |
| `session start` |    2 | Invalid arguments.                                                    |
| `session start` |    4 | New bridge did not acknowledge the shell session.                     |
| `session start` |    5 | Running bridge refused the binding.                                   |
| `session start` |    6 | Startup interrupted.                                                  |
| `session start` |    8 | Output could not flush in time.                                       |
| `listen`        |    0 | Request or reply notice printed (one-shot).                           |
| `listen`        |    1 | Unexpected listen or output failure.                                  |
| `listen`        |    2 | Invalid arguments.                                                    |
| `listen`        |    3 | Wait timed out (one-shot).                                            |
| `listen`        |    4 | Bridge unavailable or transport lost.                                 |
| `listen`        |    5 | Wrong or ended session.                                               |
| `listen`        |    6 | Busy or cancelled, including stopping follow mode.                    |
| `listen`        |    7 | Delivery expired or was superseded.                                   |
| `listen`        |    8 | Output could not flush in time.                                       |
| `say`           |    0 | Reply outcome reported, including an unspoken reply or absent bridge. |
| `say`           |    1 | Bridge request failed or was rejected.                                |
| `say`           |    2 | Invalid arguments or reply text.                                      |
| `session end`   |    0 | Session ended.                                                        |
| `session end`   |    1 | End request failed.                                                   |
| `session end`   |    2 | Invalid arguments.                                                    |
| `session end`   |    4 | Bridge unavailable.                                                   |
| `session end`   |    5 | Wrong session.                                                        |

## Cloud containers

Set `OPENAI_API_KEY`, `OPENAI_PROJECT_ID`, `VOX_MAILBOX_BUCKET`, and `AWS_REGION` in the
container's secret settings. Use a private S3 bucket for the remote join page and give the AWS
SDK's default credential chain access by assigning a role or injecting credentials through the
secret store. Keep credentials out of chat, command output, and the link.

Allow outbound HTTPS and secure WebSockets to `api.openai.com`, HTTPS to the configured bucket
endpoint (normally `<bucket>.s3.<region>.amazonaws.com`), and any endpoints your AWS credential
provider uses. The caller's browser needs the bucket and OpenAI for the join page and WebRTC
audio. The bridge uses loopback and a private Unix socket for local access. If installation
runs inside the container, also allow access to the package registry and GitHub.

## Sandboxed agents

The bridge that step 1 starts runs inside the same sandbox as the agent's commands.
It needs to write to `~/.agentvox`, where its private socket and logs live, and to use the
network, for its loopback port and for OpenAI and S3. The other commands need only the network,
to reach the bridge's socket. When the sandbox refuses the bridge, start exits 4 and says which
one the system refused. Do not retry in a loop. If network access is refused, ask the user to
turn it on; for Codex's `workspace-write` sandbox that is this setting in `~/.codex/config.toml`:

```toml
[sandbox_workspace_write]
network_access = true
```

If the folder is refused, request approval to run that one start command outside the sandbox, once
per session; the user approves it. Only if the user would rather not approve each start, they can
add `writable_roots = ["~/.agentvox"]` to that table instead, which lets every command the agent
runs change that folder.

## Voice limits

Shell mode cannot interrupt the agent's active turn or answer its permission prompts by voice.
Handle interruptions and permission decisions in the agent's terminal workflow. If the user
asks you to stop and you receive that request, stop the work and tell them briefly.
