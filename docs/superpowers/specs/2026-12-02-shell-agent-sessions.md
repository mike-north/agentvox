# Shell agent sessions

A shell session lets an agent with Bash receive spoken requests and reply through Agent Vox. The
bridge can run in the same container as the agent. A caller on another device joins through the
sealed S3 mailbox. The loopback listener and private Unix socket remain the only bridge listeners.

## Session lifecycle

`vox session start [--user <name>] [--voice <v>] [--port N]` starts a headless bridge if needed,
binds a fresh shell session and prints the session ID and join URL. On a reused bridge, the
previous binding stays in place until the new invitation is ready and the bridge confirms it is
still idle. It refuses while any call is
starting or live. A configured mailbox supplies the join URL. Otherwise the URL points to the
local companion page. `vox session end --session <id>` requires the current shell session ID.
Ending a shell session settles its queue and refuses new listens. If its call is connecting or
live, the binding stays reserved for that call and any committed handover until the call ends.
An unrelated call start is refused while that binding is reserved. Ending the session never hangs up a call.
Lifecycle requests that disconnect while waiting to commit leave the binding alone. Repeating a
committed start or end for the same ID safely recovers its result without rebinding.

With `CLAUDECODE` set, startup refuses an existing bridge before binding or minting. A fresh
bridge must acknowledge the requested binding over the invoking parent's startup channel. Failed
or interrupted starts release their own idle child. A connecting child stays up until the setup
settles. If it never acquires a live call and returns to idle, it exits.
Every mailbox invitation belongs to its issuing binding generation. A phone link minted before a
session switch no longer works after it. An invalid offer releases its call reservation during
preparation. Once an offer commits the handover, that call may finish moving to the phone.

Terminal commands address the private socket and never fall back to the TCP listener.

## Agent loop

`vox listen --session <id> [--timeout <s>]` waits for the oldest request and returns its ID and
ordered conversation lines. Each line labels its speaker as the user or the voice model. A waiting
listener indicates readiness. Delivery is **at least once** within the shell session. The oldest
request stays in the queue until its turn completes with a reply. A crash of a listening process,
cancellation, lease expiry or retry can redeliver it with the same request ID. Agents should skip
work for request IDs they already handled. If the reply status was lost, retry the same
`say` using that ID.

One delivery attempt owns the request at a time. The lease expires after ten seconds. A one-shot
retry can recover it sooner with the same `--claim` UUID or MCP `claimId`. Each attempt gets a new
delivery ID, immediately fencing the previous attempt. CLI and MCP check that ID before exposing
the request. Output may already have reached an agent before a retry takes ownership, so use the
request ID to deduplicate work. The lease controls delivery, and agents can finish work and reply
after it expires. Ending or replacing the shell session closes its pending listener and retires
the session's queue.

The agent replies with `vox say --session <id> --request <request-id>` and then arms another
`vox listen`. MCP say takes the same request ID as `requestId`. A sent reply or a reply that could
not reach the originating live call completes the request. A phone handover or a reconnect
from the media surface whose call dropped can continue that call. A reply for a call that
ended with a hang-up or replacement returns `no-live-call` even if another caller is connected.
Retries of `say` return the original outcome without speaking again.

Both commands and `session end` accept `VOX_SESSION` as the default session ID. MCP `listen` and
`say` share validation and outcomes with the CLI. MCP listen returns structured outcomes as well
as text. The default wait is 45 seconds. For a longer wait, set the MCP host timeout above the
requested wait plus seven seconds. MCP cancellation and stdin EOF cancel pending bridge waits.
`doctor` shows the shell session ID, waiting state and queue count. Shell mode cannot interrupt the
host agent or answer its permission prompts.

`vox listen --follow` is equivalent to calling the MCP `listen` tool repeatedly. Each delivery
prints one complete line with the request ID and speaker-labelled text in exchange order. Plain
text folds embedded line breaks into spaces. With `--json`, each line is the same result object as
the one-shot listen. Follow mode retries timeout and busy outcomes, caps the server wait at one
second per poll, and leaves a zero-second poll non-blocking.

The CLI checks the delivery before writing the request and allows up to two seconds to flush
output, within the delivery lease. Consumers of follow output should act only on complete lines.
Ctrl-C or SIGTERM lets the current bounded poll and output finish before exiting with code 6.
One-shot listen exits with 0 for a request, 3 for timeout, 4 for transport loss, 5 for the wrong
or ended session, 6 for busy or cancelled, and 7 for an expired or superseded delivery.
Code 8 means the CLI could not flush its output in time.

## Secrets

The host of the bridge holds the OpenAI key and AWS settings. For a shell session in a container,
the container's secret store supplies those values. The browser receives the existing phone-link
capability and WebRTC data. OpenAI and AWS credentials stay out of the browser, bucket and logs.
