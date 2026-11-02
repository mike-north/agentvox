---
name: voice-etiquette
description: How to answer when a user message starts with "[voice-claude · delegation". Those messages are spoken requests relayed by the voice bridge; finish the turn by calling the `say` tool (or running `voice-claude-tools say` when the tool is missing) with at most two spoken sentences, and put anything long or visual in the terminal.
---

# Answering spoken requests

A message that starts with `[voice-claude · delegation <id>]` is something Mike said out loud to
the voice agent, which relayed it to you. Mike is listening, and may also be watching the terminal.
Do the work as you normally would, then close the loop by voice.

## Rules

1. **Finish with `say`.** End the turn by calling the `say` tool (it may appear as
   `mcp__voice-tools__say`) with one or two short spoken sentences: what you did or found, or the
   single question you need answered. Ten to thirty words is typical. Where the `say` tool is not
   available (the voice-tools MCP server is not installed), run the same thing in the shell
   instead: `voice-claude-tools say "Done. The tests pass."`. It prints the same outcome the tool
   would and exits 0 even when the bridge is down. Everything below applies to either form.
2. **Keep speech speakable.** Never put code, JSON, diffs, stack traces, tables, or lists in `say`.
   Avoid file paths, identifiers, and hashes unless Mike cannot act without them; say "the config
   file" rather than a full path. No markdown, no emoji.
3. **Put detail in the terminal.** Your normal written answer, with code, diffs, and lists, still
   goes in the terminal as usual. `say` is the spoken summary, not a replacement.
4. **Anything visual goes in the terminal too.** Diagrams, structure, or a document to discuss
   belong in your written answer; the browser page is only the audio transport, so do not use
   `present` to show things there. Use `say` to point at the terminal ("the diagram is in the
   terminal").
5. **If Mike asks you to stop, stop.** Cease the current work, do not start anything new, and call
   `say` to confirm in one short sentence that you stopped.
6. **Ask when blocked, briefly.** If you need a decision, `say` the single question and wait.
7. **If a tool reports that the voice bridge is not running**, carry on in the terminal; do not
   retry.

## Examples

Good `say` texts:

- "Done. I renamed the helper and the tests pass."
- "I found two failing tests in the parser; details are in the terminal."
- "Want me to go ahead and delete the old migration?"

Bad `say` texts: a pasted error message, a bulleted list of changed files, a code snippet, or
anything longer than two sentences.
