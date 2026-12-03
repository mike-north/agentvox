# Shell agent sessions

A shell session lets an agent with Bash receive spoken requests and reply through Agent Vox. The
bridge can run in the same container as the agent. A caller on another device joins through the
sealed S3 mailbox. The loopback listener and private Unix socket remain the only bridge listeners.

## Session lifecycle

`vox session start [--user <name>] [--voice <v>] [--port N]` starts a headless bridge if needed,
binds a fresh shell session and prints the session ID and join URL. It refuses while any call is
starting or live. A configured mailbox supplies the join URL. Otherwise the URL points to the
local companion page. `vox session end --session <id>` requires the current shell session ID.
Ending a shell session settles its queue and refuses new listens. If its call is connecting or
live, the binding stays reserved until the call ends. Ending the session never hangs up a call.
Lifecycle requests that disconnect while waiting to commit leave the binding alone. Repeating a
committed start or end for the same ID safely recovers its result without rebinding.

With `CLAUDECODE` set, startup refuses an existing bridge before binding or minting. A fresh
bridge must acknowledge the requested binding over the invoking parent's startup channel. Failed
or interrupted starts release their own idle child. A child carrying a call stays up.
A mailbox invitation belongs to its issuing shell binding generation and expires on end or
replacement. The bridge checks that generation before accepting an offer or moving a laptop call.

Terminal commands address the private socket and never fall back to the TCP listener.

## Agent loop

`vox listen --session <id> [--timeout <s>]` waits for the oldest request and returns its ID and
ordered conversation lines. Each line labels its speaker as the user or the voice model. A waiting
listener indicates readiness. Listen reserves the oldest request and returns a claim ID. The CLI acknowledges receipt after
writing to stdout, and MCP acknowledges before returning. Receipt starts the turn. A disconnect
before the response finishes or ten seconds without receipt releases the reservation at its original
queue position. Supply the same ID via `--claim` or MCP `claimId` to recover a live reservation.
Requests spoken while the agent works queue in arrival order and the voice model is told they are
queued. A successful claim belongs to one listener. A timed-out or cancelled listener must leave
later requests available. Ending or replacing the session settles its pending listener and closes
its outstanding deliveries through the request ledger.

The agent replies with `vox say --session <id> --request <request-id>` and then arms another
`vox listen`. MCP say takes the same request ID as `requestId`. A sent reply or a reply that could
not reach a live transport completes that request's turn. Retries return the original outcome
without speaking again or completing a later turn. Both commands,
and `session end`, accept `VOX_SESSION` as the default session ID. MCP `listen` and `say` share the
same validation and results. MCP listen returns structured outcomes as well as text. The default
wait is 45 seconds. For a longer wait, set the MCP host timeout above the requested wait plus
seven seconds. Cancelling the MCP tool cancels its bridge wait. `doctor` shows the shell session ID, waiting state and queue count.
Shell mode cannot interrupt the host agent or answer its permission prompts.

`vox listen --follow` presents repeated claims from the same `/api/tools/listen` route and
contract. The MCP equivalent is calling the `listen` tool repeatedly. Each claim prints one
flushed line with the request ID and speaker-labelled text in exchange order. Plain text
folds embedded line breaks into spaces. With `--json`, each line is the unchanged one-shot
listen result object. The listener waits for the current turn to finish via `say` before it can
claim another request. Timeouts and busy responses are retried. Follow mode caps the server
wait at one second per claim, bounds the transport wait to three seconds and leaves a zero-second poll non-blocking.

Ctrl-C and SIGTERM stop follow mode between claims. A claim in flight can finish, and any
returned request is written to stdout before the listener exits with code 6. Requests it
hasn't claimed stay queued. If the bridge goes away the listener exits with code 4, and a
wrong or ended session on a running bridge exits with code 5. One-shot listen remains the
default.

## Secrets

The host of the bridge holds the OpenAI key and AWS settings. For a shell session in a container,
the container's secret store supplies those values. The browser receives the existing phone-link
capability and WebRTC data. OpenAI and AWS credentials stay out of the browser, bucket and logs.
