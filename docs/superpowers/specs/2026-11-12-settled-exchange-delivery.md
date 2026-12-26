# Delivering settled conversation

**Status: implemented; desktop attachment verification remains open.** The bridge sends each settled exchange to the bound session as context, then sends a short request when the user asks for work. It does not add a user action.

The conversation retains the existing speaker labels and quotation rules in the request envelope. Each delivered row also carries a binding-scoped sequence id, so a later signal can identify its request without copying the words. A settled exchange is the stretch the existing turn assembler would close; a late fragment must be associated with its original exchange, not silently dropped or assigned across a binding. Delivery acknowledges the row stored by the host, not merely a successful transport call.

| Journey             | Before                                                            | With settled delivery                                                   | User actions before / after |
| ------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------- | --------------------------- |
| Make a call         | Press Call, talk, hear the answer. Context accompanies a request. | Press Call, talk, hear the answer. Context arrives as exchanges settle. | 1 / 1                       |
| Answer a permission | Answer the host's permission request.                             | Answer the same host request; delivery grants no permission.            | 1 / 1                       |
| Walk away           | Open the phone panel, mint a link, open it on the phone.          | Use the same phone-link path.                                           | 3 / 3                       |

A one-tap permission screen and trusted-phone takeover are separate goals, not established by this design. The fourth journey is not settled.

## A flush does not start a turn or show a notice

The `[agentvox · context <n>]` tag identifies a sequenced conversation row as context with no request to act; the `[agentvox · request <id>]` tag identifies a request signal. A context row is never submitted as a prompt.

For a session with the plugin, the host's main-conversation append adds a user-role metadata row, without submitting a prompt. The session does not draw a line, mark or notice for a flush. Delivery succeeds only when the host returns the expected stored row; a refusal or rewrite is a failed delivery, not an acknowledgement. When a compatible plugin is unavailable, or a surface cannot be shown to keep a row invisible, the request carries the conversation in its existing quotation form.

The host can make a row available to the next request in a running turn. The terminal observation and host contract support the context carrier; terminal and desktop rendering must both be checked in acceptance, as must denial, rewrite and the absence of a prompt submission or turn. An append is not proof that the session has consumed its content.

## Conversation does not authorize work

Each row quotes the words as data, using the existing single-speaker form or speaker labels when both are present. It says that the exchange is context and that no work follows from it alone. The session is told to treat an explicit request signal as the authority to act and to take the user's words, not the other speaker's words, as the source of the request. The user can say things that sound like requests to the voice session without asking the bound session to do them.

In one scripted run, the current delivery acted on earlier talk that had not been handed over separately; this is one observation, not a rate.

This is an instruction boundary, not a mechanical proof of session behavior: the host makes context available to the running turn. Acceptance tests exercise an instruction-like utterance without an act signal while idle and while a turn is running, with observable tools available; neither must produce the requested side effect. The later act signal must cause only the user's intended request. A violation blocks this design rather than being treated as successful delivery.

## A flush during a turn

The host adds the row to the main conversation immediately. A running turn can encounter it on its next request, not retroactively in a request already sent. That permits the turn to use contextual facts earlier, but it also means framing must prevent it from treating talk as a new instruction. A new act signal still waits for the current turn to finish, as requests do today. The voice session must describe a queued request as queued and report its start only on the existing entry evidence.

A test holds a turn across a flush, verifies that the row is stored, probes the next request in that turn, and checks that no unrequested work happens. The actual behavior of an already-running turn cannot be inferred from an idle append alone.

## Rebinding

A binding owns its own delivery sequence, pending acknowledgements, retries and unflushed fragments. On any binding change, invalidate that generation before closing the old adapter; discard its pending work. Serialize the boundary with delivery: an old in-flight append is addressed only to the old session and can never acknowledge or be replayed into the new one, even if it resolves late. Apply the existing binding timestamp rule in `turns.ts`: a fragment whose start predates the new binding is rejected even if it arrives late. A response to an older in-flight append cannot acknowledge a new binding. A row already stored belongs only to its original session and is never copied to the next one.

Tests switch bindings before an append, while an append is in flight, and before a late fragment arrives; no old content appears in the new session. A fresh binding, including a new binding to the same session, advances the boundary and discards the previous binding's pending rows. Reconnection without a new binding may recover only after re-establishing identity; it must not replay rows already acknowledged.

## Compaction and long calls

Rows already in the conversation contribute to context. Compaction can summarize or omit exact wording; neither the row nor a summary is guaranteed to retain verbatim speech. The system must retain unacknowledged rows separately until delivery and must not claim that compacted wording remains exact. A request whose needed context is no longer available must be reported as such rather than reconstructed as a fact. The reply token's existing compaction recovery is separate from exchange retention.

A scripted comparison counted 98 input tokens for the text of two context rows over 5.478 seconds of speech, using the session's reported input usage against a matching control prompt. That is about 1,073 tokens per minute of speech. At the same speaking pace and exchange size, the upper bound for continuous speech over a full hour is about 64,400 row-text tokens; one uncached read at an illustrative $2 per million input tokens would cost about $0.13, using the [published input pricing](https://platform.claude.com/docs/en/about-claude/pricing). This is a two-utterance synthetic sample, not a measurement of an ordinary hour-long call. The share of elapsed call time spent speaking is unmeasured, so a per-call-minute rate cannot be derived. It counts the row text as one text input, not the host's per-message framing. Silence, repeated reads, cache writes, compaction, output, voice and other call costs are not included, so it is not a total bill.

## Failures and call loss

With no bound session, there is nowhere to append; report that delivery is unavailable and do not claim the session received the talk. If the session dies, rows already acknowledged remain in that session's history, subject to its own persistence and compaction; unacknowledged rows remain pending only while the same binding and call can be recovered. A changed binding discards them. If the call drops, acknowledged rows stay in their original session; unsent rows must not be presented as delivered. On recovery, retry only when the binding is unchanged and the receiver can establish that the row was not stored; otherwise disclose the uncertainty. A row may also be stored after its receipt deadline, after the full fallback request was sent. In that case the same words can appear in both the hidden context and the request; the late context alone starts no turn and grants no authority to act. The full request remains necessary because the bridge cannot establish that the earlier append succeeded. A lost acknowledgement can follow a successful append. A stable delivery id permits checking the retained session messages for that row, but the host exposes a bounded history and compaction can remove it. Absence from that history is not proof of non-delivery: do not retry automatically in that case. Tests cover lost acknowledgements, history truncation and compaction.

## The act signal

The request retains the existing request tag and request id, identifies the user and the sequence range containing the intended request, and tells the session to act on that range in the delivered context. It keeps the reply instructions and current call token, but does not repeat the conversation. The bridge sends it only after the relevant context is acknowledged. If a row is refused, rewritten, not acknowledged or cannot be delivered invisibly, the request instead carries the conversation in the existing quotation form. The request remains visible and is queued behind a running turn.

A request can open with words that carry on an earlier request: their transcript arrived after the earlier one was handed over, or the user finished the sentence, after no more than a 0.4-second pause, once it had been. The signal and the full request then both name the earlier request, quote its words and the ones that carry it on, and tell the session to read the two together rather than act on the later words alone. When such words arrive and no request has taken them two seconds after the last of them, the bridge tells the voice model that the session lacks them; it sends nothing to the session without a delegation.

A request belongs to the call that delegated it. If that call drops or is hung up before the request is cut, it is handed over with that call's words only, and nothing about it is said in a later call.

The request id, not the request's words, links handoff, entry, answer and reply attribution. The router retains the words of each request separately, keyed by that id and confined to the current binding and call. A `say` is attributed to the currently entered request; the reply tracker then compares the offered reply with subsequent speech. It excludes the user's request words, words quoted in a stale-reply frame, and words the user supplies after the offer, so repeating the question is not mistaken for speaking the reply. These inputs cannot be replaced by the short signal. If the original words are unavailable, the tracker must not treat an empty word set as proof that a reply was spoken.

Tests cover two requests with identical words, a question repeated without the reply, a stale reply, a late reply, and a rebind. They verify attribution by id, exclusion of the original words and isolation from the previous session.
