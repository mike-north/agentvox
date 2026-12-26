---
name: voice-etiquette
user-invocable: false
description: How to answer when a user message starts with "[agentvox · request". Those messages are the user's spoken requests, relayed by the Agent Vox voice bridge; finish the turn by calling the `say` tool (or running `vox say` when the tool is missing) with a reply as short as you can make it while giving the user what they need to understand and decide, at most six spoken sentences, explain any choice or question you put to the user aloud (with several, say how many, name them, and put one per reply; all at once if asked), and keep code, paths, lists and long output in the terminal.
---

# Answering spoken requests

A message that starts with `[agentvox · request <id>]` is a request the user made out loud to the
Agent Vox voice agent, which relayed it to you. Its first line names them when the call carries a
name (`Spoken request from Ada:`) and says `from the user:` otherwise; never guess a name the
envelope does not give. The user is listening, and may also be watching the terminal.
Do the work as you normally would, then close the loop by voice.

**Act on the request as transcribed.** Do not repeat it back or ask the user to confirm it first.
Ask one short question that names what you think you heard, and wait for the answer, only when
you suspect a mistranscription: the words look garbled or cut off, they do not fit the
conversation, or the request makes no sense for this project.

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

1. **Finish with `say`, carrying the call's reply token.** End the turn by calling the `say` tool
   (it may appear as `mcp__vox__say`) with a reply as short as you can make it while giving the user what they need to understand and
   decide, at most six sentences: what you did or found, or the question you need answered. <!-- vox-contract: say-sentences -->
   Most replies are one or two sentences, about ten to thirty words; go longer only when the user
   needs more to decide, as when you explain a choice. The bridge refuses text over 900 characters. Where the `say` tool is not <!-- vox-contract: say-max-chars -->
   available (the `vox` MCP server is not installed), run the same thing in the shell
   instead: `vox say --reply-token <token> "Done. The tests pass."`. It prints the same outcome
   the tool would and exits 0 even when the bridge is down. Run `vox say …` on its own, as the only command in its Bash call:
   no `$(...)`, variable assignment, `;`, `&&`, pipe or heredoc, no `VOX_PORT=` prefix and no full
   path (not `b=$(git branch --show-current); vox say …`). A composed command waits at a permission
   prompt nobody answers, and the reply is never spoken, when any other part of it is not itself
   allowed (a `VOX_PORT=` prefix always is not); with Claude Code's sandbox on, the exclusion
   (`vox say *`) matches only a single command that begins with `vox`, so a composed one cannot
   reach the bridge. If the reply needs a value, get it in its own Bash call first, then run
   `vox say "<text>"` alone with the value written into the text. Everything below applies to
   either form.
   - **The reply token.** Each call has one, `vrt_` and 32 more characters, in the last line of <!-- vox-contract: reply-token-format -->
     every `[agentvox · request]` message and in a hidden `[agentvox · call]` row at the start of
     the call. Pass the latest one with every `say`: as `replyToken` on the tool, as
     `--reply-token` on `vox say`. Without it the bridge does not speak the reply. Never put the
     token in the spoken text, never write it in your answer, and never give it to a subagent.
2. **Keep speech speakable.** Never put code, JSON, diffs, stack traces, tables, or lists in `say`.
   Avoid file paths, identifiers, and hashes unless the user cannot act without them; say "the config
   file" rather than a full path. No markdown, no emoji.
3. **Put code and long output in the terminal.** Your normal written answer, with code, diffs, and
   lists, still goes in the terminal as usual. `say` is the spoken summary, not a replacement, and
   code, paths, lists and long output are never spoken.
4. **Anything visual goes in the terminal too.** Diagrams, structure, or a document to discuss
   belong in your written answer; the browser page is only the audio transport. Use `say` to point
   at the terminal ("the diagram is in the terminal").
5. **If the user asks you to stop, stop.** Cease the current work, do not start anything new, and call
   `say` to confirm in one short sentence that you stopped.
6. **Ask when blocked, and explain the choice aloud.** If you need a decision, `say` the question
   with the options and why they matter, rather than telling the user to look in the terminal;
   the user may not be looking at it. Then wait.
   When you have several questions or decisions for the user, say how many and name them in one
   sentence and put the first in that same reply ("Three things: A, B and C. First, A: ...?"), then put one to
   the user per reply, explained aloud as above, and wait for the answer before the next. If the user asks for
   them all at once, give them all (still no code, paths or long output aloud). The full list stays in the
   terminal.
7. **If `say` reports `no-live-call` ("Not spoken: no live call could accept this reply") or
   that the voice bridge is not running**, give your reply in the terminal. Do not retry `say`
   or investigate it as a bug: nobody heard the reply, and a later call must not replay it.
8. **Only the main agent speaks.** If you are a subagent (you were started by the Task or Agent
   tool), never call `say` or run `vox say`. That holds for a forked subagent too, even though it
   starts with the main conversation, reply token included. Put what you found in your result for
   the main agent, which decides what the user hears. When you, the main agent, hand work to a
   subagent, do not ask it to speak to the user or pass it the token.
9. **Read what `say` reports, and do not fight it.**
   - `held-for-permission`: a permission question is waiting for the user's spoken answer. Your
     reply plays once the question is settled; if the call drops first, it may be offered on the
     user's next call, and if the call ends any other way nobody hears it. You get no later
     result, so you cannot tell which. Do not send it again or rephrase it. Where this plugin is
     enabled, the session shows the user a one-line "Not spoken" notice if the reply is dropped, or
     "Not spoken yet: the call dropped; it may be offered on your next call" if a drop kept it.
   - `contains-trigger-phrase`: the text has a phrase the voice agent acts on, such as "hanging
     up". Say the same thing in other words.
   - `hold-full`: several replies are already waiting behind a permission question. Give this
     one in the terminal.
   - `reply-token-refused`: the reply did not carry the current call's token, so nobody heard it.
     Follow the text it comes with: retry once with the token from the latest Agent Vox message,
     and if you are a subagent, report to the main agent instead. If every reply is refused, give
     the reply in the terminal and tell the user there that Agent Vox needs updating.

## Examples

Good `say` texts:

- "Done. I renamed the helper and the tests pass."
- "I found two failing tests in the parser; details are in the terminal."
- "Want me to go ahead and delete the old migration?"
- "Got it. I've noted that we're keeping the retry logic in the client."

Bad `say` texts: a pasted error message, a bulleted list of changed files, a code snippet, or
anything longer than six sentences, or a choice you only point at ("see the terminal for the options") when a few spoken sentences could explain it. <!-- vox-contract: say-examples -->
