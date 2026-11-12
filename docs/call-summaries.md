# Call summaries

A bridge writes a derived summary for each ended call under the event directory's `summaries/`
subdirectory. Its file name is a digest of the run and call ids. Files are private to the owner and
contain counts, ids, timestamps and fixed codes; they do not contain transcript or reply text. The
event log prunes old summaries at startup using their modification dates and the same UTC-day
retention window as event files. A write failure does not affect the call. The event log remains
the source for re-derivation.

A handover can still be pending at call end; the earlier queued event joins it to a later handover.
A request can outlive its call. At call end a request with no final outcome is **open**. The
summary is provisional and is revised while the same bridge tracks an open request or pending
handover. Once every request is final, the saved summary is released from memory; the reader can
still re-derive it from later events by request id, including after the call. A request is final
when its reply is voiced, a notice is issued, its turn ends without a say, the bridge stops following it at a
rebind, or the bridge stops. Only a final request with neither a voiced reply nor an issued notice
is counted as lost. An open request is unresolved, not lost or clean.

An issued notice is one the bridge handed to the bound session's notice handoff. The handoff can
expire, and the bridge does not confirm that the notice was displayed. A terminal permission is
counted as approved when the corresponding tool completion arrives during the call. At the next
turn end, a permission with no matching completion is counted as `notRun`: it may have been denied,
interrupted or failed. Without either event it is unknown. Matching uses the tool name and input in
memory only; identical tool calls are indistinguishable. A completion from a different session or
from a background tool call does not establish the session's terminal outcome.

The flags are:

- `request-lost`: at least one final request has neither reply nor notice.
- `call-dropped`: the call ended without a requested close, replacement, handoff or bridge stop.
- `typed-turn`: a prompt submitted during the call was not a spoken request.
- `possibly-unmeant-action`: a stop, hang-up, approval or denial was followed within ten seconds
  by `request.repeated`, which means a delegation repeated words already claimed by a request in
  flight.

The last flag is a cue for inspection, not a determination of intent. A repeated delegation can be
intentional or unrelated, and an unintended action need not be followed by a repeated delegation.
The event log cannot identify every terminal action or every reversal. The absence of this flag
therefore does not establish that every action was meant.

Counts are null when the required facts were not recorded. In particular, old calls do not have the
summary coverage marker; a call with no bound hook observed cannot establish its typed-turn count.
No count for slow utterances is included until an event records that fact and its cause.

From a checkout with dependencies installed, read an inclusive span of UTC days with:

```sh
pnpm --filter agentvox exec tsx src/observability/call-summaries-command.ts 2026-11-10 2026-11-12
```

The reader scans retained event files, including later events, and prints aggregate counts and flag
codes, plus `flaggedCalls` with each flagged call's run id, call id, start time and flag codes.
`flags` gives totals only where coverage supports them; `observedFlags` gives the signals
actually found, including when the total is unknown. `incomplete` means it found malformed records
or gaps in a run's sequence. Null counts, unresolved calls, an incomplete log, an empty span and
the limits of the flag rule prevent a zero from proving an outcome. A typed share uses recorded
typed and spoken prompt submissions as its denominator, and is null when coverage or a nonzero
denominator is missing. The event directory can be selected with `VOX_EVENTS_DIR`.
