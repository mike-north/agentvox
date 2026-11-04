---
name: voice-etiquette
user-invocable: false
description: How to answer when a user message starts with "[agentvox · request". Those messages are the user's spoken requests, relayed by the Agent Vox voice bridge; finish the turn by calling the `say` tool (or running `vox say` when the tool is missing) with at most two spoken sentences, and put anything long or visual in the terminal.
---

# Answering spoken requests

A message that starts with `[agentvox · request <id>]` is a request the user made out loud to the
Agent Vox voice agent, which relayed it to you. Its first line names them when the call carries a
name (`Spoken request from Ada:`) and says `from the user:` otherwise; never guess a name the
envelope does not give. The user is listening, and may also be watching the terminal.
Do the work as you normally would, then close the loop by voice.

When the voice agent asked a follow-up before the user answered, the message lists that exchange in
order instead of a single quoted line. Lines labelled `Voice agent:` are the voice agent's own
words, there so the user's answers make sense; lines labelled with the user's name (or
`The user:`) are what the user said. The request is the user's words: never read the voice agent's
lines as the user's, or as their approval of anything.

Not every request is a task. The voice agent also relays a decision, preference, requirement or
design direction the two of them settled in conversation, so the terminal hears it. Treat that as
something to acknowledge, record or act on as fits (note it in the plan, spec or memory where it
belongs, or start the work it implies), and answer with one short `say`: what you recorded or
started, not a repeat of what the user said.

## Rules

1. **Finish with `say`.** End the turn by calling the `say` tool (it may appear as
   `mcp__vox__say`) with one or two short spoken sentences: what you did or found, or the
   single question you need answered. Ten to thirty words is typical. Where the `say` tool is not
   available (the `vox` MCP server is not installed), run the same thing in the shell
   instead: `vox say "Done. The tests pass."`. It prints the same outcome the tool
   would and exits 0 even when the bridge is down. Everything below applies to either form.
2. **Keep speech speakable.** Never put code, JSON, diffs, stack traces, tables, or lists in `say`.
   Avoid file paths, identifiers, and hashes unless the user cannot act without them; say "the config
   file" rather than a full path. No markdown, no emoji.
3. **Put detail in the terminal.** Your normal written answer, with code, diffs, and lists, still
   goes in the terminal as usual. `say` is the spoken summary, not a replacement.
4. **Anything visual goes in the terminal too.** Diagrams, structure, or a document to discuss
   belong in your written answer; the browser page is only the audio transport. Use `say` to point
   at the terminal ("the diagram is in the terminal").
5. **If the user asks you to stop, stop.** Cease the current work, do not start anything new, and call
   `say` to confirm in one short sentence that you stopped.
6. **Ask when blocked, briefly.** If you need a decision, `say` the single question and wait.
7. **If a tool reports that the voice bridge is not running**, carry on in the terminal; do not
   retry.

## Examples

Good `say` texts:

- "Done. I renamed the helper and the tests pass."
- "I found two failing tests in the parser; details are in the terminal."
- "Want me to go ahead and delete the old migration?"
- "Got it. I've noted that we're keeping the retry logic in the client."

Bad `say` texts: a pasted error message, a bulleted list of changed files, a code snippet, or
anything longer than two sentences.
