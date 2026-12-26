# Spoken reply notices

A `say` attempt that reaches the bridge from the session the bridge is bound to can leave one dim
system notice in that session through the vox mod's `$.ui.log`. This is display fed by the
bridge, not another agent capability: MCP `say` and `vox say` retain their inputs, validation,
output, limits and exit status. The bridge is the only source; the mod never observes tool results
or parses shell source.

## Outcome and attribution

The bridge records a notice after it knows the existing handoff outcome. `sent` means handoff to
an open voice transport, never confirmed audio playout or display. The mod draws `📨 <text>` for
it: an envelope, a reply handed over. An earlier `🔊` read as "spoken", and on 2026-11-10 it showed
for a reply the voice model never said; GPT-Live gives no signal that a commentary was spoken, so
no mark claims it. Whether a reply was voiced, offered again, replaced by a newer reply or never
heard is recorded in the event log, at debug level so the bridge terminal does not show it
(`request.reply-voiced`, `request.reply-reoffered`, `request.reply-superseded`,
`request.reply-cut-by-user`, `request.reply-unheard`), not drawn. A reply of several sentences is
followed to its last words, which may come after a backchannel from the user or a pause, since the
model is still telling the same reply. That tells the bridge when the model has finished it; it
does not decide whether the reply was heard. A reply is recognised by its own content words, those
the user did not supply: three of them, or all when it has fewer. One dropped word would then fail a
short reply told in full, so a one-sentence reply with three or fewer that gives a count is also
heard when a single modifier is missing ("114 open issues in the repo" for "in the agentvox repo"),
provided the count and every other result word were spoken, three quarters of all its content words
were, neither side holds a negation, and the user did not ask who, which, what, where, when or why
(`core/reply-near-miss.ts`). In doubt a reply is unheard: a repeat costs less than a lost answer. A
reply the model began is voiced once its end is
heard, and also when it settles without it (quiet, or replaced after the model stopped), because
the model condenses a long reply in its own words and often leaves out its last ones: in the live
bridge's logged calls, two in five replies never had their last words said. The one exception is
the bridge cutting into a reply itself: when a permission question is sent (at once, or after the
wait, at its cap or at a pause in the reply), the reply the model began last is judged then, if it
is short of its end, the model spoke words of it within the last 7.5 s (`REPLY_SENTENCE_GAP_MS`,
the 96th percentile, in the logged calls, of the time from one sentence of a reply arriving to the
next, which is the silence between them plus the next sentence's audio, so a deliberately generous
window; a reply it stopped telling longer ago was not cut by the question), and the conversation has not moved on from
it. Moving on takes a turn of the
user's (not a backchannel) or the model beginning a newer reply; a sentence of the model's alone
never counts, since a connective of its own ("Let me count it out.") or a pause after one word is
still the same telling. Earlier begun replies were moved on from, so they are heard. The judged
reply is unheard for the rest (`why: "cut"`) and offered again whole, once, so the user hears its
start twice, unless the user had spoken over it while the model was saying it, which is their
choice (`request.reply-cut-by-user`) and offers nothing again. Being judged when the question
is sent, it cannot be affected by the user answering the question. A newer reply for the same
request replaces one the model never began or is saying at that moment. A cut reply's re-offer is
never replaced, so the user hears the rest of the cut reply before Claude's follow-up.

The voice service can also refuse the append carrying a reply, after the bridge handed it over. The
refusal settles that offer at once, unless the transcript already holds the whole reply. The model
never received it, so outside standby it is offered once more straight away as a first offer would
be: plain, or framed as possibly out of date when the user has spoken since it was written. It
waits behind a permission question and gives way to a newer reply like any other second offer
(`request.reply-reoffered` with the service's `rejectionCode`). If a reply with a refused append then
ends unheard while the call is up, its caller is told, once: a Claude session by a notice
(`append-rejected` when the last offer was refused too, else `not-heard`), a shell session through
`listen` (`reply-not-heard`). A reply cued in standby is reported on its refusal instead, and not
offered again in that call. A reply that was only never spoken, with no refusal, is still recorded
and not drawn.

A reply still held behind a permission question when a call drops is kept the same way: in the same
slot, offered under the same rules and framing, and let go by the same events. It had not been
offered to the voice model, so the next call's offer is its first. A held reply when a call ends on
request (a hang-up, replacement or handoff), or when the bridge is re-bound, keeps nothing. Claude
is told when the reply is held, before any drop can happen, so its result says only that a drop may
lead to an offer on the next call.

A reply the call ended on before it was spoken is recorded `request.reply-unheard` with
`why: "call-ended"`. When the call dropped, the latest such reply is kept (`request.reply-kept`),
in memory only, and offered when the next call on the same session is ready, after the recap. A
call counts as dropped when it ended in a way the bridge or the user did not request: the service
closed it or its connection was lost (any reason), the page holding it vanished and did not come
back within the grace period, or the phone it was set up for never received its answer. A hang-up
by anyone (the page, the terminal, the phone, or the voice agent at the user's request), a
replacement call, a handoff to the phone and the bridge stopping are not drops, and keep nothing.
A hang-up stays a hang-up when the service never answers it and its socket closes only after the
bridge stopped waiting. One place in the bridge (`ENDING_LEAVES_REPLY` in `server.ts`) decides
which endings count.

The offer is commentary opening "Before the call dropped, Claude answered the user's request …",
saying the user may not have heard all of it (the call may have dropped part-way through it) and
that it may be out of date, with what the user said since it was first offered, then the reply,
asked for whole (`request.reply-reoffered` with `afterDrop: true`). That offer is its second, so it
is followed like any re-offer and never offered again; a reply already offered twice before the
drop is not kept, and no reply is offered more than twice across drops. A first offer the voice
service refused does not count, since the model never received it. Only the latest reply is
kept. A newer reply from Claude, whether sent during a call or while none is up, lets it go
unoffered, as it does an offer held behind a permission at the next call's start; so do a bind to
another session and the user ending the conversation (`request.reply-released`), and the bridge
stopping. Binding the same session again keeps it. If the next call's voice session does not take
the offer, the reply is recorded unheard and released (`why: "voice-refused"`).
The mod draws `🔇 Not spoken (no-live-call): <text>` when no call could accept the reply, and a reply
dropped unspoken by a hang-up, replacement, handoff or re-bind. When a drop keeps a reply for the next
call (one the call left unheard, or one still held behind a permission question; the router decides it
in one place), the bridge publishes a further notice, `kept-for-next-call`, and the mod draws
`🔇 Not spoken yet: the call dropped; it may be offered on your next call: <text>`. "May" is
deliberate: the kept reply can still be let go before any next call (a newer reply, a bind to another
session, the user ending the conversation), and the line is never corrected afterwards. A reply
that was sent to the call has already shown its `📨` line; this one follows it. Apart from these, and the standby and refusal reports above, nothing
produces a notice: input refused by a tool or by the bridge's own validation (an empty reply, too
long, over the voice model's token budget) shows no line on either surface, and the tool result
carries the error as before; a call from another session shows nothing in the bound one.

A notice exists only for a nonempty caller session id exactly equal to the bridge's currently bound,
known session id. An unknown caller or unknown binding is insufficient attribution, even where
existing speech admission permits that call. Other callers never send their text to the bound
session. This filter affects display only; existing speech admission is unchanged. The boundary is
a session, not a subagent loop within it. No new agent inputs identify the caller.

The shared strict record, defined in `@agtvox/contracts`, carries `sessionId`, `text` and
`outcome`. The raw text is already held by the bridge for the attempt. Existing event-sink
redaction is unchanged.

## A hand-off on the poll the mod already makes

The mod already polls `GET /api/surface/snapshot` once a second while its session is bound. A
`control` surface that names its own session in the `x-agentvox-session-id` header receives, in
the poll answer, a `notices` list: the notices the bridge holds for exactly that session, oldest
first. The part is named and schema-defined (`sayNoticesSchema`) and is not bridge state, not part
of the state revision, and not a command answer: it has no sequence or cursor, and the state and
answer cursors are unchanged. It is present only when non-empty and only for that header, so an
older plugin, another role, another session or a poll with no header sees the answer exactly as
before. While bound and idle, notices add no request: the count stays the existing one poll per
second.

This is a hand-off, not a replay queue. The bridge keeps a notice in memory for at most six
seconds, at most eight at once (the oldest dropped first), and each text is cut to 4096 UTF-16
units, far beyond the 240-point line. The window covers the plugin's worst ordinary delay: the
plugin polls each second while bound, but a failed poll drops it to its five-second idle cadence
until one succeeds, so the next collecting poll can come five seconds plus one bound period after
the failure. A test pins the window to those two constants in the plugin. Longer would only keep
reply text in memory after nobody will show it. A poll takes what is held for
its session and removes it in the same step: a notice is handed over once and is never offered
again, whether or not the answer arrives. A notice nobody collects in the window is dropped. A
rebind (even to the same session), an unbind, a different bound session, a new bridge run and
shutdown clear everything held. Nothing is written to disk, a log or an event, and nothing is held
for or sent to another session. There is no redelivery on reconnect or resume, no receipt and no
spool; the bridge cannot tell whether a line was drawn.

The mod draws a notice only if its session id equals the id the poll was made for, the held
state still names that session, and the session's id is unchanged when the answer is processed. The
state check duplicates the bridge's own, and stays because a later change may hide the session id
from roles that do not need it while the plugin's control role must keep seeing it. Notices never
affect the band's health: the reader keeps only the items that pass the notice shape, ignores a
`notices` part that is not a list, and an item it does not know (a newer bridge's outcome) loses
only its own line, never the answer, the band's reachability or its claims. One Unicode-safe formatter collapses whitespace to spaces, removes
terminal control and format characters (so bidirectional overrides and zero-width spaces cannot
reorder or hide text), keeping the emoji joiner, the non-joiner that Persian and Indic words need
and the tag run that spells flag emoji, and limits the entire
line to 240 Unicode code points, replacing a cut suffix with one ellipsis. It preserves code points
rather than splitting UTF-16 surrogate pairs. The tool call retains its own supplied text as
before; the mod adds no transcript message containing the text.

## Accepted gaps, privacy and proof

When the bridge is unreachable neither surface gets a notice; its existing tool result remains.
A reply whose poll does not arrive within the window (a stopped or busy plugin, a lost answer,
a rebind or restart in between) shows no line, and a line is never shown late. Where two plugin
instances serve one session (a desktop and a terminal attached to it, or the plugin enabled at both
user and project scope) the first to poll collects the notice and the other draws nothing. There is no claim
of exactly-once presentation, and no retry of speech. This costs some failure visibility
(principle 4) to avoid new text storage and retention rules. The poll answer gains one optional
part (principle 6); it adds no request, so the polling cost (principle 9) is unchanged.

Installed Claude Code 2.1.322 documents ui.log as a dim notice not sent to the model, and excludes
it from `$.session.messages`. It also mirrors notice text into its engine debug logging. Agent Vox
adds no file/event logging or model messages. Tests demonstrate the real bridge poll with MCP and
CLI producers, strict attribution, window expiry, count limit, rebind/unbind/shutdown clearing,
single hand-off with no replay, other roles and sessions receiving nothing, the actual mod notice
dispatch on terminal and desktop, and a zero-conversation-append check with a mutation that
injects a model-visible row. SDK test responders do not prove native paint, live model input or
resumed transcript persistence. Any such unproven boundary must be stated in delivery evidence;
fabricated history responses are not proof.
