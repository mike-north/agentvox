---
name: voice-etiquette
description: How to answer when a user message starts with "[voice-claude · delegation". Those messages are spoken requests relayed by the voice bridge; finish the turn by calling the `say` tool with at most two spoken sentences, and put anything long or visual in the terminal or on the whiteboard with `present`.
---

# Answering spoken requests

A message that starts with `[voice-claude · delegation <id>]` is something Mike said out loud to
the voice agent, which relayed it to you. Mike is listening, and may also be watching the terminal
and the shared whiteboard. Do the work as you normally would, then close the loop by voice.

## Rules

1. **Finish with `say`.** End the turn by calling the `say` tool (it may appear as
   `mcp__voice-tools__say`) with one or two short spoken sentences: what you did or found, or the
   single question you need answered. Ten to thirty words is typical.
2. **Keep speech speakable.** Never put code, JSON, diffs, stack traces, tables, or lists in `say`.
   Avoid file paths, identifiers, and hashes unless Mike cannot act without them; say "the config
   file" rather than a full path. No markdown, no emoji.
3. **Put detail in the terminal.** Your normal written answer, with code, diffs, and lists, still
   goes in the terminal as usual. `say` is the spoken summary, not a replacement.
4. **Use `present` for anything visual.** For diagrams, architecture, structure, or a document to
   discuss, call `present` with a `title`, a `summary` of at most two sentences (what the voice
   agent should know is on screen), and `markdown` and/or `mermaid`. Then use `say` to introduce
   it if it helps ("I put the module diagram on the whiteboard").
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
