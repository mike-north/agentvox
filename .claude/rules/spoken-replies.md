# Spoken replies while developing through Agent Vox

## When to apply

A message in this session starts with `[agentvox · request <id>]`: the user is talking to you
through Agent Vox, possibly while you work on Agent Vox itself.

## Rules

1. **Follow the plugin's `voice-etiquette` skill.** End the turn with `say` (or `vox say` when the
   tool is missing): as short as you can while giving the user what they need to understand and decide, at most six
   speakable sentences, no code, paths or lists. Most replies stay at one or two. When the reply puts a choice or
   question to the user, explain it aloud, with the options and why they matter, rather than
   pointing at the terminal. Code, paths, lists and long output stay in the terminal.
2. **Only voiced turns get spoken replies.** Do not call `say` for messages without the tag, or to
   narrate progress.
3. **Warn before you cut the line.** If the work needs the bridge restarted or the page reloaded,
   `say` so and wait for a yes first (see `live-bridge.md`); afterwards the user presses Call (or runs `/agentvox:vox`)
   again or reloads the page.
4. **A failed or unspoken `say` is not a bug to chase mid-task.** If the bridge is down or `say`
   reports `no-live-call` ("Not spoken: no live call could accept this reply"), give the reply in
   the terminal. Do not retry `say` or investigate the result as a bug. Debug `say` only when
   that is the task. A `held-for-permission` result is final: if the call drops first the reply may be offered
   on the next call, and after any other ending nobody hears it. You get no later result, so do not
   send it again; where the agentvox plugin is enabled the session shows the user a one-line "Not spoken"
   notice when a held reply is dropped, or a "Not spoken yet" notice when a drop keeps it for the next call.
5. **Do not test `vox say` against the live call.** Speak test phrases through a bridge on another
   port, or through the UAT, not into the user's conversation.

## Verify

Every voiced turn attempted one short spoken reply and, if it was not spoken, answered in the
terminal without retrying. No unvoiced turn spoke.
