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
Invitation preparation runs outside the session-choice queue and has a fifteen-second deadline.
Only the commit holds the queue, and it checks that the binding generation and idle call phase
still permit the change. Retiring an uncommitted offer clears its reservation timer.
Lifecycle requests that disconnect while waiting to commit leave the binding alone. Repeating a
committed start or end for the same ID safely recovers its result without rebinding. If a reused
bridge commits and the CLI cannot print its join record, the CLI reports the session UUID on stderr.
Repeat startup with `--session <id>` and the same options to recover that join record. Recovery
only reads the result of the current binding.
Any process with access to the private socket can recover a pending invitation by its session ID.
The recovery route shares the trust boundary of the other private-socket commands.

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
cancellation, lease expiry or retry can redeliver it with the same request ID. Captured user words
belong to their original request even after completion. A new actionable request requires new
user speech. Save the handled ID with its reply and disposition before attempting `say`. On any
replay, skip the work and resend the saved reply until the bridge reports completion or the
session is gone.

One delivery attempt owns a request or notice at a time. The lease expires after ten seconds. A one-shot
retry with the same `--claim` UUID or MCP `claimId` can recover it sooner until the final output
check grants permission to publish. Each retry rotates the delivery ID. CLI and MCP recheck
ownership after formatting the result and just before handing it to the stdout pipe, including
the MCP SDK’s stdio send boundary. Once
the check grants permission, the attempt keeps that lease until it expires, the request completes,
or the bridge receives the notice's output receipt. A stalled or cancelled publisher at that point
can be retried after lease expiry.

There is a residual window between the final bridge check and the consumer reading the output.
A suspended process or a backpressured pipe can delay delivery. Neither transport can revoke
bytes already written or jointly commit with the host starting an agent turn. After a stall or
lease expiry, two hosts can both see the same request ID. Hosts that do not share handled IDs
should run a single listener. A lease covers delivery, and agents can finish work and reply
after expiry.

Validation records an offer with uncertain receipt. A flushed CLI record or MCP response
confirms handoff to its transport. A matching reply also confirms receipt. A flush does not
prove the host started an agent turn. Ending or gracefully stopping the session settles all
outstanding work. On a live call the issuing caller is told which requests were dropped, which
had uncertain receipt, and which were handed to the host transport but can no longer get a
spoken reply. Session end and graceful bridge stop list requests only while the notice fits the
append's token limit and about twenty seconds of expected speech (at about 150 words a minute);
longer lists are summarized by the count of each disposition that occurred. Both refuse new
delegations aloud. The bridge waits for attributed speech of the notices themselves: speech must
begin within twelve seconds of an append, and once it is flowing the wait follows it, allowing for
the words still to be said, pauses between transcript deltas and estimated playout. The whole wait
never exceeds thirty seconds from the notice's append; for a stop, the thirty seconds run from when
it began waiting for the call to take speech (below), so a stop never waits longer than that for
speech in total. During a stop, a delegation that arrives in
that window gets a spoken refusal with its own twelve-second start allowance, within the same
thirty-second cap. Held replies the stop speaks (below) are waited for the same way, under the same
allowance and cap; what follows a reply cannot begin until it ends, so its allowance then runs from
there. Stop then closes the call. If the closing notice, any late refusal or any held reply was not
confirmed when the wait ends, the stop result names that in `unconfirmed` (whether the notice was
unconfirmed, how many refusals, and, only when there are any, how many `replies`) and `vox stop`
prints a note on stderr; the stop itself still succeeds.

The model is told to read a notice or refusal as written, so its exact words confirm it. It
paraphrases replies, so a held reply is confirmed by the test a live call uses once the model goes
quiet (`core/reply-tracker.ts`): enough of the reply's own content words said in statements, with no
reversed negation. Only speech attributed to the reply's own append (`client_event_id`) counts, from
the moment it is appended, including when the bridge's retry speaks it while the stop still waits
for the call. A reply made only of the user's words is matched on those, since the attribution shows
what it answers. A held reply the call never took is counted as unconfirmed too.

Session end leaves the call open, observes its notice in the background, and retains
unconfirmed dispositions for a committed handover. Replies the bridge holds are spoken before
either notice and are not reported as lost. If the call cannot take the session-end notice, the
bridge holds it for that call and speaks it once when it can; `session end` then reports that
the caller has not been told yet (`callerNotice: "held-for-call"`). A graceful stop waits up to
twelve seconds for such a call to take held replies and its closing notice before hanging up;
that time comes out of the closing notice's thirty seconds.
A stopping bridge stops following replies when that wait begins and never offers one again: it no
longer reads the call's transcript in general, so it could only judge a reply unheard and repeat it.
It reports the held replies it could not confirm instead.
The bridge logs an unconfirmed-notice warning if it lacks transcript evidence. The voice
transcript is evidence of what the model said. The bridge has no listener-side playback receipt.
A disconnected caller cannot receive speech.
A bridge crash loses its in-memory queue. Neither the queue nor these notices survive restart.

The agent replies with `vox say --session <id> --request <request-id>` and then arms another
`vox listen`. MCP say takes the same request ID as `requestId`. A sent reply completes the
request. A temporary sideband refusal returns `reply-unavailable` and leaves the request at the
head of the queue. Retry with the same ID and saved reply. The bridge also holds the refused reply
for the call it came from and speaks it, once, as soon as that call can take it, never to another
caller. If the call still refuses it after one delivery lease, the request settles: the queue moves
on and a retry returns `held-for-call`, which completes the request. The reply stays held for that
call, and a retry returns `sent` once the bridge has spoken it. A committed phone handover or a
reconnect from the media surface whose call dropped can continue that call. The reply stays
retryable during the interruption. A reply for a call that ended with a hang-up or replacement
returns terminal `no-live-call` even if another caller is connected. Retries of a completed
request return its latest outcome without speaking again. A standby reply whose speech cannot
be confirmed updates that outcome to `not-heard`. The session's listener receives
`reply-not-heard` with the completed request's ID and can give the saved reply in the terminal.
The notice shares the listener's delivery lease and leaves the request FIFO unchanged. If the
listener drops before the bridge receives its output receipt, the same notice can be delivered
again within the session. A receipt after lease expiry leaves the notice pending. CLI and MCP
advertise receipt support in the private listen request. Older clients continue to receive
ordinary requests while notices wait for a listener that supports their receipts.

Both commands and `session end` accept `VOX_SESSION` as the default session ID. MCP `listen` and
`say` share validation and outcomes with the CLI. MCP `listen` is offered only when `vox mcp`
starts with a nonempty `VOX_SESSION`; a host without it uses `vox listen --session <id>`. MCP listen returns structured outcomes as well
as text. The default wait is 45 seconds. For a longer wait, set the MCP host timeout above the
requested wait plus seven seconds. MCP cancellation and stdin EOF cancel pending bridge waits.
`doctor` shows the shell session ID, waiting state and queue count. Shell mode cannot interrupt the
host agent or answer its permission prompts.

`vox listen --follow` is equivalent to calling the MCP `listen` tool repeatedly. Each delivery
prints one complete line for a request or notice. Requests include the ID and speaker-labelled
text in exchange order. Plain text folds embedded line breaks into spaces. With `--json`, each line is the same result object as
the one-shot listen. Follow mode retries timeout and busy outcomes, caps the server wait at one
second per poll, and leaves a zero-second poll non-blocking.

CLI and MCP use the requested wait plus five seconds for the socket exchange. Both allow
up to two seconds to flush an item, within the delivery lease. Consumers of follow output should act only on complete lines.
Ctrl-C or SIGTERM lets the current bounded poll and output finish before exiting with code 6.
One-shot listen exits with 0 for a request or notice, 3 for timeout, 4 for transport loss, 5 for the wrong
or ended session, 6 for busy or cancelled, and 7 for an expired or superseded delivery.
Code 8 means the process reached its stdout flush deadline before the lease expired. Session
startup also bounds output and abandons its provisional child on timeout or interruption before
committing.

## Secrets

The host of the bridge holds the OpenAI key and AWS settings. For a shell session in a container,
the container's secret store supplies those values. The browser receives the existing phone-link
capability and WebRTC data. OpenAI and AWS credentials stay out of the browser, bucket and logs.
