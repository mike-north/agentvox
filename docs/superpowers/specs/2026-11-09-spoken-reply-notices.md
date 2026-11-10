# Spoken reply notices

A bridge-received `say` attempt can leave one dim system notice in the calling Claude Code
session through the vox mod's `$.ui.log`. This is display fed by the bridge, not another agent
capability: MCP `say` and `vox say` retain their inputs, validation, output, limits and exit status.
The bridge is the only source; the mod never observes tool results or parses shell source.

## Outcome and attribution

The bridge publishes after it knows the existing handoff outcome. `sent` means handoff to an open
voice transport, never confirmed audio playout or display. The mod draws `🔊 <text>` for this
outcome and `🔇 Not spoken (<reason>): <text>` for a refusal (`no-live-call`, or `invalid-input`
when a bridge request's attributable text fails validation). Refused JSON with no readable text
and session identity cannot produce a notice. Neither can input refused locally by a tool. For example, the
voice model's token budget is checked by the bridge for `vox say`, which therefore shows an
`invalid-input` notice, and by the shared schema inside the MCP host, which refuses before any
request is made and so shows none; each tool result is unchanged.

Delivery requires a nonempty caller session id exactly equal to the bridge's currently bound,
known Claude Code session id. An unknown caller or unknown binding is insufficient attribution,
even where existing speech admission permits that call. Other callers never send their text to
the bound session. This filter affects display only; existing speech admission is unchanged.
The boundary is a session, not a subagent loop within it. No new agent inputs identify the caller.

The shared strict notice record carries bridge `run`, `sessionId`, `text` and `outcome`; its response is
`{ notice: record | null }`. The raw text is already held by the bridge for the attempt and
travels only in that active response. It is not state, an observable JSONL event, a command answer
or a replayable record. Existing event-sink redaction is unchanged.

The mod validates the entire response before drawing anything and rereads its current session id
after the request resolves. A response for a previous session or bridge run is discarded. One Unicode-safe
formatter collapses whitespace to spaces, removes terminal control characters, and limits the
entire notice to 240 Unicode code points, replacing a cut suffix with one ellipsis. It preserves
code points rather than splitting UTF-16 surrogate pairs. The tool call retains its own supplied
text as before; the mod adds no transcript message containing the full text.

## Ephemeral HTTP surface transport

`GET /api/surface/say-notice?sessionId=<id>` is an internal surface read for a single transient
notice, behind the router's existing loopback Host and local Origin guards. Its only query field
is a nonempty session id; unknown fields or duplicate fields are invalid. It introduces no `vox`
subcommand or MCP capability. The existing immediate snapshot and command-acknowledgement
contracts, cursors and replay queues are unchanged.

Only the currently bound session may wait. An ineligible request gets `{ notice: null }`
immediately. At most one eligible request is held globally, since the bridge serves one bound
session. The first active waiter wins; a simultaneous second receives HTTP 409 and holds no
resources. The server sends response headers when a request becomes active and finishes it on
one notice or after 750 milliseconds. The hold is far inside the fallback's 15-second `curl` limit
and the SDK documents no `$.http.fetch` deadline, so a request the mod can neither cancel nor
time out is still bounded by the bridge; no existing timeout is increased. The hold also bounds how
long a request from an unloaded mod can linger. The new request does not block
state polling, spoken-request claims, tool routes, hooks or session start.

A delivered notice consumes the waiter before the response is finished. No notice is saved while
there is no waiter. Disconnect, expiry, any explicit rebind (including to the same session), an
unknown/unbound session, and server shutdown cancel the waiter and discard its opportunity to
receive. A later request sees only a new attempt, never an old one. There is no notice buffer,
sequence, retry, cursor, receipt file, spool or replay on reconnect/resume. Two replies whose
publications are closer together than one request round trip can lose the second; that gap
is a few milliseconds on loopback, and this loss is accepted.

The mod makes at most one notice request at a time, only while its latest snapshot says this
session is bound. It opens the next request as soon as the last one ends after a full hold or a
delivered notice, so a reply received while the mod is bound and connected finds an open request.
A request answered early with no notice (a conflict, a refusal, or a cancelled wait) is not
renewed at once: the existing one-second timer starts the loop again, so a bridge that answers
immediately is never spun on. It reads the current session id for each request,
never changes environment or Bash execution, and handles a refused request silently. The mod's
fetch uses the same existing local HTTP path and permitted curl fallback as the band. The
server's 750 ms cap bounds the pending request even where the SDK exposes no per-request timeout
or cancellation option to the mod. Normal module-unload/dispatch cancellation belongs to the
engine; late responses are still filtered by current session identity.

## Accepted gaps, privacy and proof

When the bridge is unreachable neither surface gets a notice; its existing tool result remains.
A disconnected mod, turnover between notice requests, restart or an interrupted/unattributable
attempt can lose a notice. There is no claim of exactly-once presentation, and no retry of speech.
This costs some failure visibility (principle 4) to avoid new text storage and retention rules.
The internal route adds a small surface contract (principle 6) and bounded local polling work
(principle 9); the user need not choose a new mode or permission.

Installed Claude Code 2.1.322 documents ui.log as a dim notice not sent to the model, and excludes
it from `$.session.messages`. It also mirrors notice text into its engine debug logging. Agent Vox
adds no file/event logging or model messages. Tests must demonstrate the real bridge route and
MCP/CLI producers, strict attribution, timeout/disconnect/rebind/multiple-waiter/shutdown loss,
no replay, actual mod notice dispatch on terminal and desktop, and a zero-conversation-append
check with a mutation that injects a model-visible row. SDK test responders do not prove native
paint, live model input or resumed transcript persistence. Any such unproven boundary must be
stated in delivery evidence; fabricated history responses are not proof.
