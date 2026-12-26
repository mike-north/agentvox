# voice-claude: GPT-Live-1 voice front door for a running Claude Code session

## Context

the user wants to talk to Claude Code the way the Codex desktop voice session works: a full-duplex,
interruptible voice agent (OpenAI `gpt-live-1`) carries the conversation, and hands real work to
Claude Code (Fable 5.1) running in a session the user can also see and type into as a normal Claude Code
session. Two user stories drove the design:

1. **Delegated work.** "Refactor this module" is spoken; the voice agent hands it to Claude; Claude
   works in the visible terminal session; the voice agent keeps the conversation alive and reports
   back in speech when there is something worth saying.
2. **Shared whiteboard.** Discussing an architecture by voice while Claude presents a Mermaid
   diagram both parties can look at and talk about.

Decisions made in the brainstorm:

- Voice model: OpenAI GPT-Live-1 (full duplex, interruption, interjection). Covered by his
  ChatGPT Pro API credit (~$0.05/min).
- The target is a **real, visible Claude Code session** that he activates the voice from (a
  `/voice` command in the session) or points the voice at (`--session <name|id>`), not an
  SDK-owned headless session rendered by us.
- **No dependency on Claude Code channels** (research preview). Channels may be an optional
  later transport, never a requirement.
- **Claude's final answers are not always spoken.** Claude decides what is worth saying aloud;
  verbose output (JSON, diffs, lists) stays in the terminal or on the whiteboard.

Key facts established during research (links at bottom):

- GPT-Live-1 is only on `wss://api.openai.com/v1/live/sessions` (not `/v1/realtime`). It has a
  built-in **client delegation** mode: the model emits `session.delegation.created` when it decides
  a request needs backend work; the app runs any agent it likes and feeds results back with
  `session.thinking.append` (quiet context) and `session.commentary.append` (spoken, paraphrased).
  Each append ≤ 500 tokens. Interrupting speech never cancels backend work; the app owns cancel.
  Delegation is requested in the prompt via the `<|SpawnThinking|>` token convention.
- Recommended transport: browser **WebRTC** for audio (echo cancellation for free), app server
  does the SDP exchange via `POST /v1/live/sessions`, then attaches a **sideband WebSocket**
  (`/v1/live/sessions/{id}/attach`) for control events, transcripts, and appends.
- **Injecting into a live interactive Claude Code session without channels:** every interactive
  session binds an inbox Unix socket at `/tmp/cc-socks/<pid>.sock` (exported to hooks/Bash as
  `CLAUDE_CODE_MESSAGING_SOCKET`). `claude agents --json` lists interactive sessions with `pid`,
  `cwd`, `name`, `sessionId`, so `--session <name>` resolves to a socket. Messages arrive between
  tool calls mid-turn or start a new turn when idle, and render as a dim "Message from …" line.
  The line format after the optional auth line is **undocumented**; GitHub issues #103048 /
  #103123 report `{"type":"user","message":{"role":"user","content":"…"}}` works today. This is the
  single biggest feasibility risk and is spiked first. Fallback: keystroke injection via
  `tmux send-keys` / `agtermctl session type` (both installed).
- **Getting output back without channels:** hooks. `Stop` carries `last_assistant_message`;
  `PostToolUse` gives progress; `PermissionRequest` can allow/deny on the user's behalf (and can
  wait on an external decision); `Notification` observes `permission_prompt` / `idle_prompt`.
  Hooks can be `command` or `http`. Hooks receive `CLAUDE_CODE_MESSAGING_SOCKET`, which identifies
  the session they fire from.
- The Agent SDK cannot attach to a running interactive session (one process per transcript), so it
  is not used.

## Non-goals / anti-goals

- Not a general voice framework; one user, one laptop, localhost only.
- Never read long output aloud. Never auto-approve permissions without a spoken yes.
- Do not require channels, Bun, or a published plugin marketplace.
- No cloud/remote sessions in v1.

## Architecture

```
 ┌──────────────── browser tab (companion) ─────────────────┐
 │  mic/speaker ⇄ WebRTC ⇄ OpenAI GPT-Live-1                │
 │  captions (data channel)  │  whiteboard: markdown+mermaid │
 └───────────────┬───────────┴───────────────▲───────────────┘
                 │ SDP offer/answer, SSE/WS UI events        │
 ┌───────────────▼───────────────────────────┴───────────────┐
 │ voice-claude server (Node 24, TypeScript, one process)    │
 │  • POST /api/session  → OpenAI POST /v1/live/sessions     │
 │  • sideband WS attach → delegation + transcripts + appends │
 │  • Delegation router → Claude inbox socket (inject prompt)│
 │  • POST /hooks/*  ← Claude Code hooks (Stop, PostToolUse, │
 │                     PermissionRequest, Notification)      │
 │  • POST /present, /say ← MCP tool proxy                   │
 │  • /api/health, /api/state                                │
 └──────▲──────────────────────────────▲─────────────────────┘
        │ hooks (http) + MCP tools      │ inbox socket write
 ┌──────┴──────────────────────────────┴─────────────────────┐
 │ Claude Code interactive session (terminal, Fable 5.1)     │
 │  plugin "voice-claude": /voice command, hooks, MCP server │
 └───────────────────────────────────────────────────────────┘
```

### Components (all in this repo)

Language: **TypeScript**, strict (per `typescript-compiler-configuration` skill). Runtime Node 24,
pnpm, vitest. Monorepo-lite with pnpm workspaces:

1. **`packages/server`** — the single long-running process (`voice-claude` CLI).
   - `cli.ts`: `voice-claude [--session <name|id|pid>] [--port 7331] [--no-open]`. Version from
     package.json (no hardcoded version). Resolves target session via `claude agents --json`
     (interactive entries, match name/sessionId/pid; if exactly one session in `$PWD`, pick it) →
     socket `/tmp/cc-socks/<pid>.sock`. When launched from inside a session by `/voice`, the
     command passes `--socket $CLAUDE_CODE_MESSAGING_SOCKET` directly.
   - `claude/inbox.ts`: `postToSession(socketPath, text, {token?})` — connects, optional auth
     line, one newline-terminated JSON user message, closes. Wire format isolated in one constant
     with a comment pointing at the GitHub issues, and a `--probe` mode (see Spike 1).
   - `claude/sessions.ts`: wrapper over `claude agents --json`.
   - `claude/hooks-receiver.ts`: HTTP endpoints for the four hooks; verifies the hook's
     `session_id` matches the bound session; converts to internal events.
   - `openai/live-session.ts`: creates the Live session (SDP exchange), opens sideband WS, typed
     event parsing for `session.started`, `session.delegation.created`,
     `session.input_transcript.delta`, `session.output_transcript.delta`, `error`,
     `session.closed`; send helpers for `thinking.append`, `commentary.append`,
     `instructions.append`, `session.close`.
   - `openai/prompt.ts`: the GPT-Live instructions (Backchannel / Interruption / Delegation
     policy template from OpenAI's prompting guide), listing Claude's capabilities and the
     `<|SpawnThinking|>` rules: delegate anything needing code, files, tools or facts about the
     project; also delegate when the conversation settles a decision, preference, requirement or
     direction (even when the voice model merely agrees), so the terminal hears what was agreed;
     never say "I'll do that" or "agreed" without delegating that turn; delegate when unsure;
     answering from the conversation is for questions only; never guess results; stop on
     interruption. Handing over is not done: the acknowledgment is about passing the request on
     ("On it."), never an outcome ("done", "noted", "locked in", "added"), and decisions are not
     recorded until Claude says so; progress notes are steps; only Claude's report states an
     outcome, in Claude's tense and certainty. GPT-Live has no delegation-finished event, so the
     bridge's appends are all the model knows of the work's state.
   - `core/turns.ts`: groups `input_transcript.delta` fragments into user turns using
     `start_ms/end_ms` gaps (no turn-complete event exists); on `session.delegation.created`,
     the request text = user turn(s) since the last delegation, with a short tail of assistant
     transcript for context.
   - `core/delegation-router.ts`: the brain. On delegation: build the prompt envelope (below)
     and `postToSession`. Tracks active delegation id ↔ Claude turn. Maps hook events:
     hand-over → `thinking.append` saying the work is not finished and asking for an
     acknowledgment of the hand-over only if none was given (GPT-Live's automatic one usually
     has); `PostToolUse` → throttled silent `thinking.append` (background: the latest step, "Claude edited
     src/foo.ts", marked a step and not the result, to be mentioned only if the user asks; ≤1 per ~5 s); `Stop` → `thinking.append` that the
     turn ended: what Claude said is its result, or, if no `say` was called, how its written
     answer begins, to be described only as far as that shows; `say` tool → `commentary.append`;
     `PermissionRequest` → `commentary.append("Claude wants to run X — okay?")` and a pending
     decision slot. A user turn that the voice model classifies as a yes/no while a permission
     is pending resolves it (the voice model is instructed to delegate approvals too, with a
     structured `[approve:<id>]`/`[deny:<id>]` phrase we parse). Interruption handling: a new
     delegation while one is active posts a follow-up message to the same session (Claude Code
     queues it mid-turn), never silently drops.
   - `core/whiteboard.ts`: current board state (markdown + mermaid); broadcast to the browser.
   - `web/` static companion page (vanilla TS, no framework): mic permission, WebRTC setup
     (`oai-events` data channel), captions, whiteboard rendering with `mermaid` + `marked`,
     status chips (session name, delegation active, pending permission), mute button.
2. **`packages/plugin`** — a Claude Code plugin directory (`.claude-plugin/plugin.json`):
   - `commands/voice.md` (`/voice`): starts `voice-claude --socket $CLAUDE_CODE_MESSAGING_SOCKET
--token $CLAUDE_CODE_MESSAGING_TOKEN` in the background if not already running for this
     session, opens the browser tab, and tells Claude the voice bridge is active.
   - `hooks/hooks.json`: `Stop`, `PostToolUse`, `PermissionRequest`, `Notification` as `http`
     hooks to `http://127.0.0.1:7331/hooks/<event>` with short timeouts and `onFailure` not
     blocking; a tiny `command` fallback is not needed because an unreachable server just fails
     fast and is ignored.
   - `mcp/voice-tools` (stdio MCP server, TypeScript, uses `@modelcontextprotocol/sdk`): tools
     `say(text)` (≤ 2 sentences, spoken via commentary) and `present({title, markdown?,
mermaid?})` (replaces the whiteboard). Both POST to the server; if the server is down they
     return a clear "voice bridge not running" result. **Not a channel**: no `claude/channel`
     capability.
   - `CLAUDE.md` fragment / skill `voice-etiquette`: when a message arrives from the voice bridge
     (identifiable by its envelope), finish with `say(...)` summarizing in ≤ 2 sentences; put
     JSON, diffs, code, and lists in the terminal or `present(...)`; use `present` for diagrams
     when discussing structure.
3. Prompt envelope posted to Claude (plain text, user role):
   ```
   [voice-claude · delegation d_123] Spoken request from the user:
   "<transcript>"
   Reply for voice with the `say` tool (≤2 sentences); anything long or visual goes in the terminal.
   ```

### Voice-agent intents (approve / deny / stop / hang up)

In client delegation mode the only model-authored signal our app receives is the assistant's own
speech (`session.output_transcript.delta`) plus `session.delegation.created`. We never parse
the user's raw speech for consent or cancellation; we let the voice model interpret him and then
emit a **structured spoken trigger phrase** that we parse from the output transcript:

- While a permission is pending we `instructions.append` (scoped to that delegation): "Ask the user.
  If he clearly consents say exactly 'Approving <word>'; if he declines say exactly 'Denying
  <word>'; otherwise keep asking." `<word>` is a fresh codeword per request: two words, one
  from each of two 64-word lists, so 4,096 in all, too many to list in one 900-character `say`.
  The question (the tool and what it would do, bounded and on one line) and the phrases that
  answer it travel in two separate appends, so text from the tool call never shares an append
  with the codeword.
- Session-wide: "If the user wants Claude to stop and you decide to stop it, say exactly 'Stopping
  Claude now'." On that phrase the router cancels: if the bound session runs under tmux or
  agterm (detected via `TMUX` / `AGTERM_*` env captured by the `/voice` command, or by matching
  the session pid to a tmux pane / agterm session), send Escape to that pane; otherwise post a
  "stop what you're doing and wait" message to the inbox and tell the voice model it was queued,
  not forced. `Spike 1` also verifies the Escape path.
- Session-wide: "If the user clearly asks you to hang up or end the call, say exactly 'Hanging up.'
  and nothing else; if it is unclear, ask." The phrase is a signal, not a farewell: the user wants
  the call to simply end, so no goodbye is spoken. On that phrase the router ends the call the
  same way the terminal's Disconnect does (laptop page or phone), leaving Claude's work running.
  It waits for the phrase to finish playing first: GPT-Live has no output-done event, so the wait
  is the phrase's remaining audio, read from the transcript fragment's session-timeline `end_ms`
  and capped at 600 ms, plus a fixed 300 ms playout allowance. Because the phrase is the model's
  last words, a terminated "Hanging up." is acted on as soon as it arrives instead of after the
  700 ms quiet flush that completes other unterminated sentences.
- Phrase matching is exact-ish (case/punctuation-insensitive) on completed sentences; anything
  else is ignored and the terminal prompt remains the source of truth. Two marks do count: a phrase
  with a quotation mark in its sentence, or inside a quotation begun in an earlier one with no pause
  since, is being mentioned, and one with a question mark is being
  asked about, so neither acts, for any of the four phrases. A stray mark in the transcript can
  therefore cost a repeated request, which is preferred to an action nobody decided on.
- A phrase counts only when the user has spoken since the model could last have been steered
  without them: since the pending permission's question was put to the model (for every phrase
  while one is pending), else since the call began. Text that reaches the model (a `say`, a tool
  name, a command) could prompt the phrase, so the model's words alone are not enough. "Spoken"
  means a fragment of the user's speech holding a letter or digit was transcribed; its words are
  never read, and punctuation or invisible characters alone do not count.
- Which speech counts is decided by when its audio began, on the voice session's timeline. While
  a permission is pending, a fragment that began more than 1.5 s before the question reached the
  bridge does not count, whenever its transcript lands. The first counted fragment since the
  anchor decides: if it began before the phrase ended, the phrase acts; if after (the user
  reacting to it), the phrase is ignored. A transcript can land after the model has already
  answered it, so a phrase with no such speech yet waits 1.5 s for one; when nothing arrives the
  phrase is ignored: a permission stays pending, and its hold runs out to the terminal as usual.
- A phrase waiting for a transcript is dropped when the call ends, a new call starts or the
  bridge is re-bound, and a late approval or denial acts only on the permission it was spoken
  for. No codeword is offered twice in one call.

### Permissions: hook hold-open vs. terminal prompt (my call, verified by Spike 3)

The `PermissionRequest` hook (a command hook running `scripts/bridge-hook.sh`, originally an http hook) holds the response open for up to 60 s waiting on a voice
verdict, then returns no decision so Claude Code falls through to its normal terminal dialog.
Spike 3 (2026-10-30, Claude Code 2.1.314) established that the terminal dialog is shown
concurrently while the hook is pending, that whichever answer arrives first wins, that a hook
timeout or an empty `{}` response falls through to the prompt rather than denying, and that an
allow returned by the hook runs the tool with no human input. The hook's `timeout` in the
plugin is 70 s so the server's own 60 s hold always answers first; `onFailure` must stay at its
default because `block` would turn a timeout into a deny. The `Notification(permission_prompt)`
event fires about 6 s after the prompt opens and only if the hook has not already answered;
the router uses it as a fallback announcement, not the primary one.

A permission request that arrives while the voice model is speaking one of Claude's replies does
not interrupt it. Sent at once, the question made the model drop the reply mid-count to ask it,
and the rest was never spoken; a plain reply landing mid-speech does not do
that, so it is the ask-now question that takes the floor. So the question (its announcement and
answer phrases) waits until the reply is over: no reply is left to be heard and the model has gone
quiet (including the audio of a reply just heard, which runs past its words' arrival), or it has
paused for 1.5 s, or 20 s have passed. A later `say` held during the wait does not end it early.
Only speech after the question is put can answer it. The terminal dialog shows from the start as
before, so someone at the screen can answer first, and then the question is never asked. The wait
comes out of the hook's 60 s hold. The question can cut into a reply when it is sent at the cap, at a
pause in the reply, or at once when the request comes in a pause longer than the wait's. In each case
the reply counts as cut only if the model spoke words of it within the last 7.5 s, a deliberately
generous window: the 96th percentile of the time from one sentence of a reply arriving to the next,
which is the silence between them plus the next sentence's audio. A reply the question cuts into is
offered again, whole, once, ahead of Claude's follow-up reply; see the spoken reply notices spec. Nothing
else counts as cutting a reply off: a reply the model condenses and ends in its own words is heard,
and so is one it stopped telling more than 7.5 s before the question.

The hold is only kept while someone can answer it by voice. A request that arrives with no voice
session, or one still pending when the call ends or the bridge is re-bound, is answered with no
decision at once, so the terminal dialog alone decides. When Claude Code closes the held request
first (the terminal dialog was answered, the hook timed out, or the session ended), the hook
receiver reports `permission_withdrawn` and the router tells the voice model to stop offering the
phrases.

### Whiteboard and the voice model

`present({title, summary, markdown?, mermaid?})` requires a `summary` (≤ 2 sentences). The
diagram/markdown goes to the browser only; the `title` + `summary` go to the voice model as
`thinking.append` so it can discuss what is on screen. Claude is told to call `say` separately
if it wants the board introduced aloud.

### Plugin installation and `--session` mode

The plugin ships as a local marketplace in this repo (`.claude-plugin/marketplace.json`), added
once with `/plugin marketplace add <repo path>` and installed at user scope, so every session has
the hooks, `say`/`present` tools and the etiquette skill. `--session <name>` therefore works
fully. If a target session lacks the plugin (hooks never arrive), the server logs a warning and
runs inject-only.

### One bound session at a time

The server binds one Claude session. Running `/voice` in a second session while the server is up
re-binds the server to that session (POST `/api/bind`) rather than starting a second server;
hook events from any other session are ignored. So are `say` calls: one naming another session (or
naming a session while none is bound) is not spoken, and the tool answers Claude with a non-error
"not spoken" result, the same from the MCP tool and from `vox say`. A `say` that names no session
is spoken.

When the bind could not learn the session's id (`claude agents` failed), the server adopts the id
of the first hook whose `cwd` is exactly the bound session's working directory; hooks from other
directories, including worktrees nested inside it, are ignored until then. Only when the bound
directory is unknown too is the first hook's session adopted. A `say` never adopts an id.

The server likewise carries one voice call at a time. A call started while another is still being
set up waits for that set-up and then replaces it, as a later start would, so no GPT-Live session
is left running without an owner.

### Spikes (throwaway, first)

1. **Inbox socket probe** — `voice-claude probe --socket <path>`: post a harmless message
   ("voice-claude probe: reply with the word pong") to a scratch `claude` session and watch it
   render. Confirms the wire format and the inbound-control behaviour (default mode delivers;
   document setting `crossSessionInbound: "accept"` if held). If it fails, implement the
   `tmux send-keys` fallback in `claude/inbox.ts` behind the same interface before going on.
2. **GPT-Live hello** — browser WebRTC + sideband attach, client delegation mode, print
   `session.delegation.created` and transcripts; confirm `commentary.append` is spoken and that
   an instructed trigger phrase ("Approving <word>") appears verbatim in the output transcript.
3. **Permission hook behaviour** — an http `PermissionRequest` hook that sleeps 15 s: observe
   whether the terminal dialog shows during the hold and what happens on timeout.

### Implementation order

1. Repo scaffold: pnpm workspace, strict tsconfig, vitest, eslint/prettier, `scratch/` ignored,
   `.gitignore` with `*.local.*`, `.DS_Store`. Design doc committed to
   `docs/superpowers/specs/2026-10-30-voice-claude-design.md` (this document's content).
2. Spikes 1–3 (gate: 1 and 2 pass; 3 only sets the hold duration).
3. `packages/server`: sessions + inbox + hooks receiver + health (unit tests with a fake socket
   server and recorded hook payloads).
4. OpenAI live session client + prompt (unit tests against recorded event fixtures; UAT = manual
   checklist per `manual-test-design`, since it needs a mic and a paid key).
5. Delegation router + turn grouping (unit tests: transcript fixture → request text; hook
   sequence → expected appends; permission yes/no parsing).
6. Companion web page + whiteboard; MCP tools `say`/`present`; plugin command and hooks.
7. End-to-end manual UAT script: `/voice` in a scratch project → "what files are in this
   project?" → hear a summary; "draw me the module diagram" → mermaid appears; a permission
   prompt → spoken approval.

### Verification

- `pnpm build && pnpm lint && pnpm test` green (`/clean_blt`).
- Spike-1 probe shows the message in the target session and Claude responds.
- Manual UAT checklist (docs/manual-tests.md): delegation, interruption while Claude works
  (voice stops, Claude continues, follow-up queued), `say` spoken, `present` rendered, permission
  approve/deny by voice, server down → tools report clearly, `--session` by name resolves.

### Risks

- Undocumented inbox line format may change → isolated, probed, fallback exists.
- Hooks fire in every session where the plugin is enabled (with a user-scope install, every
  session of that user); the server ignores events whose
  `session_id` isn't the bound one, and an unreachable server costs one fast failed HTTP call.
- Permission approval by voice is a safety surface: only resolve a pending request on an explicit
  structured verdict; anything ambiguous stays unanswered in the terminal.
- GPT-Live `acknowledgement_delay_ms` and 500-token appends need tuning; left to the builder.

### Left to the builder

Port choice, exact throttling numbers, voice choice, CSS, mermaid theme, how `--session`
disambiguates duplicate names (ask the user), codeword generation, tmux/agterm pane detection
details.

### Calls I made (for review while reading)

- Approvals, denials, stop and hang-up are parsed from the voice model's spoken trigger phrases, never
  from the user's raw speech.
- Stop uses Escape via tmux/agterm when available, else a queued message; the voice agent decides
  when to stop, the user only tells the voice agent.
- `present` carries a required spoken-size summary so the voice model can discuss the board.
- Plugin installed user-wide from a local marketplace; one bound session at a time, `/voice`
  re-binds.
- Permission hook holds ≤ 60 s then falls through to the terminal dialog (set after Spike 3).
- Language/toolchain: TypeScript strict, Node 24, pnpm workspaces, vitest, vanilla TS web page.

## Addendum (2026-11-01): optional hosted relay

The "localhost only" non-goal is relaxed by one optional component, `packages/relay`, so the
companion page can be opened from a phone while the bridge and all Claude Code integration stay
on the laptop. The bridge, started with `--relay wss://host/bridge`, keeps its `127.0.0.1`
listener and additionally dials one outbound WebSocket to the relay, authenticating with a
generated session code that it prints and shows on the local page. The relay serves the static
page over HTTPS, maps live codes to bridge sockets, forwards only `POST /api/session` and
`GET /api/state` (plus `POST /api/conversation/end`) to the bridge, and fans the bridge's UI events out to pages as SSE (replaying
the latest status and whiteboard to late pages). The page probes `GET /api/relay` at load to
learn it is remote and asks for the code. The relay never holds the OpenAI key, never sees audio
(WebRTC remains browser ⇄ OpenAI), and expires codes with the bridge socket or after a TTL.
Hooks, binding and the MCP tool routes are not forwardable. See the README's "Hosted relay"
section for deployment and the security model.

Superseded by [the 2026-11-01 mailbox design](2026-11-01-mailbox-remote-design.md): the hosted relay was removed in favour of an S3 mailbox.

## Sources

- https://developers.openai.com/api/docs/models/gpt-live-1
- https://developers.openai.com/api/docs/guides/live-delegation
- https://developers.openai.com/api/docs/guides/live-prompting
- https://developers.openai.com/api/docs/guides/voice-webrtc?api=live
- https://developers.openai.com/api/docs/guides/voice-server-controls?api=live
- https://developers.openai.com/api/docs/guides/live-conversations
- https://code.claude.com/docs/en/cross-session-messaging
- https://github.com/anthropics/claude-code/issues/103048
- https://code.claude.com/docs/en/hooks
- https://code.claude.com/docs/en/agent-view
- https://code.claude.com/docs/en/channels-reference (optional future transport only)

### Addendum (2026-11-01): transcripts anchored to wall-clock time; Hang up vs End conversation

Every GPT-Live session numbers its transcript timeline from 0 ms, but the bridge outlives
sessions. `TranscriptAssembler` therefore anchors each session to a wall-clock epoch
(`beginSession(Date.now())` when the SDP exchange completes) and stores fragments and delegation
markers at `epoch + offset`. Two sessions never share a timeline, and speech after the last
delegation of a dropped call is still assembled into the next session's first request. The page
offers **Hang up** (drop the call, keep the transcript for a resume) and **End conversation**
(`POST /api/conversation/end`, which clears the transcript, then drops the call).

### Addendum (2026-11-01): session continuity

A GPT-Live session starts knowing only its fixed instructions. Because transcripts are now
retained across sessions (wall-clock anchored), the bridge briefs every resumed session: when
`session.started` arrives, `core/recap.ts` builds one instructions append (under the 500-token
cap) from the recent user turns, the voice's last words, the current whiteboard, and any
delegation still in flight, framed as silent background: the voice opens with a plain greeting
and never summarizes the recap aloud; the context only shapes its replies once the user speaks.
Nothing is sent for a first session or after **End conversation**. Persisting a rolling summary across days is a follow-up.

### Addendum (2026-12-08): work at call setup

The initial instructions for a new call include a silent brief of work the bridge has observed in
the bound session. This includes a phone taking over a laptop call. By default the brief draws only
on what already belonged to the voice conversation: the latest request made by voice, up to three
recent accepted `say` results and a possible open question from the latest one. It also records any
known permission prompt, without its description and whichever turn raised it, separately from the
instructions that can authorize a spoken answer. It says that typed work is left out, so the voice
model checks with the terminal instead of presenting an old spoken request as the current work.

Text the user typed was never addressed to the voice service, so including it is the user's choice.
With `VOX_BRIEF_TERMINAL_WORK=on` the brief can also quote the latest request typed in the
terminal, the latest observed tool step and a question from a terminal reply, and state the last
known busy or idle status. Without it none of that is kept for the brief. The choice covers every
turn's steps and replies, spoken turns included, because a prompt typed during a spoken turn can
join it. A typed prompt still retires an earlier question, step or terminal permission in the brief:
that takes the fact of a newer prompt, not its words. A slash command the user runs also retires
the request, since its work replaces that one and the brief cannot describe it. The commands that
place a call do not, and a prompt that opens with a file path of more than one segment is a
request like any other. A trailing question in a report or a terminal
reply is tentative because the user may have answered it elsewhere. The setting leaves live
permission questions and progress notes alone.

The work brief fits the same budget as the resumed conversation recap. Quoted text is reference
material and cannot supply a spoken trigger phrase. A normal greeting still opens the call. The
brief can answer ordinary questions about the work, and questions that need a fresh check go to
the terminal. The bridge samples the brief before creating the voice session. Work it missed,
including activity before binding or during setup, may require a fresh check.
