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
   local companion page on the bridge's machine.
2. Run `vox listen --session "$session_id" &` as a background job. Save its job handle or Bash
   PID and wait for its result in the same shell. Bash exposes the PID as `$!`, which you can
   save as `listener_pid` and pass to `wait "$listener_pid"`. One-shot listen waits 45 seconds
   by default. If you can watch live output, use `vox listen --session "$session_id" --follow`
   instead. Read only complete lines from a follow stream. Keep one listener per session.
3. Keep a record of handled request IDs. Delivery is at least once, so a crash, cancellation,
   retry, or lease expiry can return the same ID again. Skip the work for an ID you already
   handled. If the result of sending a reply was lost, retry the same reply with the same ID.
4. Do the work. Read the `User` lines as the request and the `Voice model` lines as conversation
   context. Act on the request as transcribed. Ask one short question if it seems wrong or you
   need a decision. The main agent sends the spoken reply for work it delegates.
5. Save the ID from `Request:` as `request_id` and your spoken reply as `reply`. Run
   `vox say --session "$session_id" --request "$request_id" -- "$reply"` on its own. Use one or
   two speakable sentences when possible, with at most six and at most 900 characters. Keep code,
   paths, lists, and long output in the terminal. Explain any question or choice aloud so the
   user can answer without a screen. With several questions, say how many, name them, and ask
   one at a time unless the user asks for all of them. Read the command's result. If it says
   there is no live call or the bridge is down, give the reply in the terminal. Rephrase a
   reply that the bridge refuses for a trigger phrase.
6. Re-arm the one-shot listener after replying, or keep reading the existing follow stream.
   After an idle timeout, listen again. For a busy listener, wait for the active attempt.
   For an expired delivery, listen again. Read stderr for other failures before continuing.
7. When done, stop any follow listener and run `vox session end --session "$session_id"`. Ctrl-C
   or SIGTERM lets follow finish its current bounded poll and output. Ending the session retires
   the invitation and outstanding requests. The user can hang up the still-open call.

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
| `listen`        |    0 | Request printed (one-shot).                                           |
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
| `session end`   |    5 | Wrong or ended session.                                               |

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

## Voice limits

Shell mode cannot interrupt the agent's active turn or answer its permission prompts by voice.
Handle interruptions and permission decisions in the agent's terminal workflow. If the user
asks you to stop and you receive that request, stop the work and tell them briefly.
