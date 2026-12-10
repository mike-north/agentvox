<!-- How the pieces of Agent Vox fit together, in detail. The README summarises it. -->

# How Agent Vox works

```text
   Browser companion page                  OpenAI GPT-Live
   (microphone and speaker)  <--WebRTC-->  (voice model, gpt-live-1.1)
            |                                      ^
            | session setup                        | control channel
            v                                      v  (WebSocket)
   +--------------------------------------------------------+
   |  Agent Vox bridge          http://127.0.0.1:7331       |
   |  (vox start; on your machine, loopback only)           |
   +--------------------------------------------------------+
        ^  hooks (HTTP)                      |  spoken requests
        |  + vox say                         |  (plugin pickup, or inbox)
        |                                    v
   +--------------------------------------------------------+
   |  Claude Code session  (your visible terminal)          |
   +--------------------------------------------------------+
```

- **Audio goes straight from the browser to OpenAI** over WebRTC. The bridge creates the voice
  session on the browser's behalf, so the API key never reaches the page, and it keeps a separate
  control channel open to that session.
- **The voice model owns the conversation.** When a request needs the project, it delegates. The
  bridge delivers the request into your Claude Code session as a message tagged
  `[agentvox · request <id>]`. When the agentvox plugin is installed, the plugin picks the request up
  and submits it as your turn, which starts work even in an idle session in the desktop app.
  Without the plugin, the bridge posts it to the session's own messaging socket.
- **A request is never lost silently.** If the session does not take a request up within about
  ten seconds of idle time, the voice model tells you it was not received and offers to try again.
- **Claude's progress flows back through hooks.** The plugin's hooks report when Claude stops,
  finishes a tool, or asks for permission. The bridge turns these into context for the voice model
  and into the indicators on the page.
- **Claude answers aloud with `vox say`** (or the `say` tool), which asks the bridge to have the
  voice model speak a reply as short as can be while giving you what you need to understand and decide, at most six sentences. Nothing else Claude writes is ever spoken.
- **Only the session's main agent speaks.** Each call has a reply token, which the plugin hands to
  Claude's main conversation silently when the call starts, and which every spoken request
  repeats. A reply must carry it (`--reply-token` on `vox say`, `replyToken` on the tool), so a
  subagent reporting aloud, or injected text that cannot run commands, is not heard. The plugin
  draws the token as `vrt_…`; without the plugin, or with an older one, you see it in full in the
  transcript. It is never spoken. The token proves possession, not identity: an agent that runs
  commands, a forked subagent, or anything that reads the session transcript can still use it.
- **Replies cannot settle a permission.** A reply holding "Stopping Claude now", "Hanging up" or
  the pending permission's codeword is refused. A reply that arrives while a permission waits for
  your answer is held, up to four of them, and plays once the question is settled (at most about
  a minute); it is dropped if the call ends or the bridge is re-bound first.
- **Reply outcomes stay visible.** With the bridge and agentvox plugin updated, a reply received from
  the bound session can leave a dim chat line: `📨` for text handed to the voice transport, or
  `🔇 Not spoken (no-live-call):` when no call could take it, or
  `🔇 Not spoken yet: the call dropped; it may be offered on your next call:` when a dropped call left it for the next one.
  `📨` means sent, not spoken: the voice model may still hold a reply while you talk, or drop it. The line is shortened to 240 characters. Refused input shows no line (the tool's result
  carries the error). The bridge hands each line over on the plugin's next one-second poll and
  keeps it for at most six seconds, so a line is lost when the bridge is down or the plugin does
  not poll in time, and is never shown late. These notices add no request, model message or
  replay history; Claude Code also mirrors `ui.log` notices in its own debug logging. Agent Vox
  adds no notice files or event-log text.
- **The bridge never gets in the way.** If it is not running, the hooks and `vox say` fail fast
  and Claude Code carries on as normal.
