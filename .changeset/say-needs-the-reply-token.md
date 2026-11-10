---
"agentvox": minor
---

Only the bound session's main agent can speak on a call. Each call now has a reply token, minted
when the call starts and retired when it ends, is replaced (the phone taking over included) or the
bridge is bound to another session; binding the same session again keeps it. Every spoken request
ends with it, and `POST /api/reply-token` gives it to the bound session's plugin. The state a
client asks for with `x-agentvox-token-generation: 1` carries `call.tokenGeneration`, a count of
the tokens minted that changes whenever the token does, so the plugin knows a new one is owed. A `say`
must carry it (`replyToken` on the MCP tool, `--reply-token` on `vox say`); a reply without it, or
with an old one, is refused with the new `reply-token-refused` outcome (HTTP 403) and is not
spoken. `say` text that holds a token is refused, so the token is never spoken. It never reaches
the page or the event log, and every text the bridge sends the voice model (a permission question
about a `vox say` command, a progress step, the opening of a reply that ended without a `say`)
shows a token written out literally as `vrt_…`, masked before the text is cut to length, so no
part of it gets through.

`say` can no longer carry a phrase the voice agent acts on: text holding "Stopping Claude now",
"Hanging up" or the pending permission's codeword is refused (`contains-trigger-phrase`), also
when written with lookalike letters. A reply written in another script, such as Russian, is
matched letter for letter, and Japanese, Chinese or Korean around a Latin word never stands in
for its letters, so ordinary text in those languages is not refused. When Claude's turn ends
without a `say` and the opening of its answer holds such a phrase, the voice agent is told only
that the answer is in the terminal. A reply that arrives while a permission waits for the user's
spoken answer is held (`held-for-permission`), up to four, and plays once the question is
settled; a fifth is refused (`hold-full`). Held replies are dropped, unspoken, when the call ends
or the bridge is re-bound.

The voice agent now acts on a spoken request as heard, and asks one short question first only
when the words seem garbled or cut off, do not fit the conversation, or make no sense for the
project.

**Breaking:** an MCP server or `vox` older than this bridge sends no token, so every reply is
refused while a call is live. An older `vox say` prints the bridge's answer, with the text telling
the user to update Agent Vox and restart the Claude Code session, and exits 1. Update `vox`, the
plugin and any registered `vox mcp` together, then restart the session.
