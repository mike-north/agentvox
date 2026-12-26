# @agtvox/plugin

## 0.8.0

### Minor Changes

- [#300](https://github.com/mike-north/agentvox/pull/300) [`2eb63c3`](https://github.com/mike-north/agentvox/commit/2eb63c36e60a51949f3c2236b23a7ee79051e20a) Thanks [@mike-north](https://github.com/mike-north)! - `vox ring` and the `ring` tool ask you to pick up on the companion page. An unanswered ring expires after five minutes and preserves any session you already had bound. You can ring again or press **Start call** to start a new call. Pressing Call on the band or typing `/agentvox:vox` in a host that can verify the command starts the call directly.

- [#320](https://github.com/mike-north/agentvox/pull/320) [`0d4ecce`](https://github.com/mike-north/agentvox/commit/0d4eccee759994d6dfc8d5c6c44f4bcae76b7a62) Thanks [@mike-north](https://github.com/mike-north)! - Phone calls can reconnect after a drop or a reload of the call tab. The laptop shows when the phone can rejoin, and you can end that window from the companion page or with `vox hang-up`.

### Patch Changes

- [#308](https://github.com/mike-north/agentvox/pull/308) [`640bcb7`](https://github.com/mike-north/agentvox/commit/640bcb7fd03409814d3bda86a9cd9c77159d2f1a) Thanks [@mike-north](https://github.com/mike-north)! - `vox session start` now says why its bridge did not start instead of only that it did not. When a sandbox, such as a coding agent's, refuses the bridge its `~/.agentvox` folder or its loopback port, the bridge (and `vox session start`) names what was refused and what to allow. The `voice-shell-session` skill and the shell-agent guide show the Codex sandbox settings that let a voice session start.

- [#334](https://github.com/mike-north/agentvox/pull/334) [`d282e08`](https://github.com/mike-north/agentvox/commit/d282e0877d591d08bf579552fcd0a3d60774f44c) Thanks [@mike-north](https://github.com/mike-north)! - `vox`, the MCP tools, the Claude Code hooks and the status band now check that `~/.agentvox` and `~/.agentvox/run` are yours and private before they connect to the bridge, as the bridge does when it starts. If another account could have put a socket there, they send nothing and act as if Agent Vox is not running, and `vox doctor` names the folder and the `chmod 700` that fixes it.

- [#242](https://github.com/mike-north/agentvox/pull/242) [`8a6b730`](https://github.com/mike-north/agentvox/commit/8a6b73066a596e1a40538483a9a48bad5701bf2f) Thanks [@mike-north](https://github.com/mike-north)! - Set `VOX_STANDBY=on` to lower call cost after 60 seconds of quiet. A short ding signals a
  waiting note during standby, including a reply that finishes while the call is paused. Speak
  to resume. The page keeps the reply waiting until the bridge finds matching words in the call
  transcript or reports that speech couldn't be confirmed. The updated Claude Code plugin also shows
  that notice in the terminal. Shell agents receive the notice through `listen` or on a
  retry of `say` for the completed request. The page and call summary show what you saved or could have saved with
  standby on.

  The current page shows a visible alert and plays a short disconnect tone when the microphone
  disconnects. Compatible older pages use the spoken warning.

  A permission still pending when standby begins goes back to the terminal.
  Speech that wakes a call cannot decide a permission from before the pause.

- [#316](https://github.com/mike-north/agentvox/pull/316) [`a59b3c5`](https://github.com/mike-north/agentvox/commit/a59b3c5fcb0780e70f4a235b7b114d6be9fa1af0) Thanks [@mike-north](https://github.com/mike-north)! - `vox ready` and the MCP `ready` tool restart a running bridge that is older than `vox` when no call is up, instead of asking the user to run `vox stop` and `vox start`. A bridge with a call up is left alone. `vox` and `vox doctor` now say when `vox`'s build is older than its package. The plugin's `ready-call` skill names Agent Vox and plain requests such as "call me" and "talk to me", so it is chosen over other voice skills.

- [#316](https://github.com/mike-north/agentvox/pull/316) [`a59b3c5`](https://github.com/mike-north/agentvox/commit/a59b3c5fcb0780e70f4a235b7b114d6be9fa1af0) Thanks [@mike-north](https://github.com/mike-north)! - `vox ready` and the MCP `ready` tool can start the bridge and bring up the companion page for the current Claude Code session. The call begins when the user presses Call.

## 0.7.0

### Minor Changes

- [#305](https://github.com/mike-north/agentvox/pull/305) [`b9ab1d6`](https://github.com/mike-north/agentvox/commit/b9ab1d62109251fb742a286f5caf9decb1a3f6ea) Thanks [@mike-north](https://github.com/mike-north)! - Ask for a voice call from a session without a Call button. `vox ready` and the MCP `ready` tool bind an idle Agent Vox bridge to the asking session and open the companion page. If a call is already up or starting elsewhere, Ready names that session and leaves the call alone. Press Call on the page to start. If the binding changes while the browser is preparing the call, press Call again to confirm the session now shown. If the private socket is unreachable, Ready directs you to `vox doctor`.

  Ready opens a fresh page if the existing tabs are from before the upgrade or show a call has ended or moved to a phone. If you press Call in a pre-upgrade tab, it asks you to reload the page.

  Call becomes available once the page knows which session it will reach. Ready returns independently of the browser opener. If the tab search times out, Ready cancels it and opens a fresh page. If an earlier session choice holds the queue past the deadline or the requested inbox has disappeared, Ready reports the refusal promptly.

- [#130](https://github.com/mike-north/agentvox/pull/130) [`0d52db7`](https://github.com/mike-north/agentvox/commit/0d52db7ca6f6862fe587f261898144a1cd4f1865) Thanks [@mike-north](https://github.com/mike-north)! - Rename the plugin to `agentvox` and register `/vox` as a global command, with `/agentvox:vox`
  available when the shortcut is already taken. The former `/vox:voice` command becomes `/vox`
  or `/agentvox:vox`; the phone-link command becomes `/agentvox:link`, with no global link shortcut.
  Only a directly typed phone-link command can mint, including through Remote Control.

  Replace an existing `vox@agentvox` installation:

  ```bash
  claude plugin uninstall vox@agentvox -s user
  claude plugin marketplace update agentvox
  claude plugin install agentvox@agentvox -s user
  ```

  Use `-s project` or `-s local` in both plugin commands if that was the installation scope, then
  restart your Claude Code sessions. Updating the marketplace leaves the old identity enabled but
  unavailable, with the error `Plugin vox not found in marketplace agentvox`. Uninstalling it
  removes that stale registration; installing the new identity restores the commands.

  The marketplace also supports native Codex installation; voice sessions still require Claude Code.

- [#136](https://github.com/mike-north/agentvox/pull/136) [`bf482b0`](https://github.com/mike-north/agentvox/commit/bf482b0910f78579de6cce2fc76918906f9d8b0f) Thanks [@mike-north](https://github.com/mike-north)! - Type `/agentvox:vox-feedback` to prepare a bug report, enhancement request or general feedback about Agent Vox. The draft excludes conversation content and identifying details, requires your approval before filing, and stays available to copy if GitHub CLI or repository access is unavailable.

### Patch Changes

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Before saving delayed conversation context, the terminal plugin checks whether the bridge is still on the same binding. If it detects a rebind, it leaves the old context out.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - The Bash tool now refuses explicit phone-link requests with leading shell redirections. Ordinary redirected commands still run.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Keep the status band connected, displaying valid spoken-reply notices and claiming requests, when a poll includes a malformed notice with an unexpected `constructor` field.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Bridge startup now reports an error naming `server.log` when the log is a named pipe, avoiding a startup hang. Existing logs must be regular files owned by the current user.

- [#288](https://github.com/mike-north/agentvox/pull/288) [`728fe00`](https://github.com/mike-north/agentvox/commit/728fe00cb3704019c539b1b835bc63d925f7961e) Thanks [@mike-north](https://github.com/mike-north)! - Retry the call-start reply token handoff when the session fails to store the complete hidden message. Spoken replies can then use the current call's token as soon as the handoff succeeds.

## 0.6.0

### Minor Changes

- [#111](https://github.com/mike-north/agentvox/pull/111) [`3c408ed`](https://github.com/mike-north/agentvox/commit/3c408ed10124ca3cd2ad601320860da73e5cd7e9) Thanks [@mike-north](https://github.com/mike-north)! - The plugin now connects through a private socket and requires Claude Code 2.1.286 or later. Before updating, run the installed version's `vox stop`, then update the plugin and server together. Windows is unsupported.

  Starting a call refuses an existing `~/.agentvox` that is writable by other users. Fix its permissions with `chmod 700 ~/.agentvox` before starting again.

  For the CLI path with Claude Code's sandbox enabled, add `"excludedCommands": ["vox say *", "vox doctor"]` under `sandbox` and `"allow": ["Bash(vox say:*)"]` under `permissions` in user settings.

- [#114](https://github.com/mike-north/agentvox/pull/114) [`1100f69`](https://github.com/mike-north/agentvox/commit/1100f691f8b63ae4eecb9250a48bca11afd35fce) Thanks [@mike-north](https://github.com/mike-north)! - During a call, settled conversation reaches the bound session as context. Requests use the full
  quotation when that context cannot be delivered or verified. Desktop sessions keep the full-request
  path.

- [#126](https://github.com/mike-north/agentvox/pull/126) [`ff7564b`](https://github.com/mike-north/agentvox/commit/ff7564b1b2cba0356a18e84dffdfb6a730b9fa88) Thanks [@mike-north](https://github.com/mike-north)! - Type `/agentvox:link` in a session, including through Remote Control, to start the bridge if needed and get a single-use phone link without opening a laptop page. The command accepts only direct user input, leaves another session's active call alone, and explains that its link stays in conversation history, syncs to remote viewers and is visible to the model.

  Claude is refused when it runs `vox link` or makes an explicit Bash mint request; type `/agentvox:link` yourself instead. Deliberately disguised same-user code can evade these checks, which do not authenticate local processes.

## 0.5.0

### Minor Changes

- [#55](https://github.com/mike-north/agentvox/pull/55) [`d67f260`](https://github.com/mike-north/agentvox/commit/d67f2605001225d4c70f79de549177062d3f1e89) Thanks [@mike-north](https://github.com/mike-north)! - Hand each call's reply token to Claude without a visible turn. When a call bound to this session
  starts, or a new token replaces it during the call (another page or the phone taking the call
  over), the band asks the bridge for the call's token and appends it to the main conversation as a
  hidden row, again after the main conversation is compacted or the session id changes, and never to
  a subagent's conversation. Wherever the band draws a row (the user's or Claude's), a tool call or its result, the token reads
  `vrt_…`, and a folded run of calls that holds one is unfolded so each call is drawn masked. The
  permission dialog for a `vox say --reply-token` command is the engine's own and still shows it.
  The voice-etiquette skill tells Claude to pass the token with every `say`, never to speak it or
  give it to a subagent, that subagents (forks included) never speak, how to answer the new held and
  refused outcomes, and to act on a spoken request as transcribed, asking one short question only
  when it looks misheard.

- [#40](https://github.com/mike-north/agentvox/pull/40) [`6cba9ed`](https://github.com/mike-north/agentvox/commit/6cba9edb9e382b0519b2340fa4bbbedf3d58d39a) Thanks [@mike-north](https://github.com/mike-north)! - The vox plugin's hooks no longer show a hook error after every prompt and tool call when Agent Vox is not running. The hooks now run a small script (`bash` and `curl`) instead of Claude Code's built-in HTTP hook, so a missing bridge is silent; the status bar still says when Agent Vox isn't running. Each hook costs about 15 ms more for the extra process.

- [#69](https://github.com/mike-north/agentvox/pull/69) [`47d7bd2`](https://github.com/mike-north/agentvox/commit/47d7bd29d88159120674fdc4d906f46facdec54f) Thanks [@mike-north](https://github.com/mike-north)! - The band says where your last request went after you move a call, and no longer calls a request "not received" when its session died mid-turn.

  - **The move withdrew the request from the first session.** The new session's band reads "Claude didn't receive your last request in <that session>".
  - **The request was already handed to that session.** The band says plainly, with no warning: "Your last request is still with <that session>: Claude picks it up there after its current work".
  - **The session's process went away while Claude was working on your request.** The band reads "Your last request may not have finished".

  **Breaking: update the plugin and the `agentvox` bridge together.** This band reads the bridge state's new `agent.movedFrom` field and `unfinished` ending. An older band cannot read the new bridge's state. This band still reads an older bridge, but shows none of these without the new one.

- [#51](https://github.com/mike-north/agentvox/pull/51) [`901297c`](https://github.com/mike-north/agentvox/commit/901297c2627d5cbf1dc57cb43dac9bb38f286118) Thanks [@mike-north](https://github.com/mike-north)! - A `VOX_PORT` that is set to something other than a port is now refused instead of silently replaced by the default port 7331. Falling back could send a spoken reply (or start or reuse a bridge) on the default port, which may be carrying a live call, when you meant another port and mistyped it. `vox say`, the `say` and `doctor` MCP tools, `vox link`, `vox doctor` and the plugin's bridge start now print the same message, saying whether the value is empty, has characters other than digits or is outside 1 to 65535, exit non-zero (the tools return an error) and do nothing else. **Migration:** if `VOX_PORT` is set in your shell, in Claude Code's environment or in your MCP registration, make sure it is a whole number from 1 to 65535, or unset it to use 7331. Only a variable that is unset means 7331: an empty `VOX_PORT=` (for example `VOX_PORT=` left in a shell profile or an MCP registration) is set but names no port, so it is refused with "VOX_PORT is empty".

- [#38](https://github.com/mike-north/agentvox/pull/38) [`97b5efe`](https://github.com/mike-north/agentvox/commit/97b5efe14a32ef2908e7961e4e7c372f380b126f) Thanks [@mike-north](https://github.com/mike-north)! - Show a dim, shortened chat line for a reply the bridge handed to the voice transport or could not place on a call. The line arrives with the poll the plugin already makes, is display only (no model message, no audio-playout claim) and is never shown late or replayed.

### Patch Changes

- [#108](https://github.com/mike-north/agentvox/pull/108) [`de18dcb`](https://github.com/mike-north/agentvox/commit/de18dcb1c34529cb355ed7f8d03903cd7bd9cc02) Thanks [@mike-north](https://github.com/mike-north)! - The status bar above the prompt looks the same whether or not Agent Vox is already running: it offers **Begin voice call**, and Call starts Agent Vox when needed, exactly as before. It no longer shows a grey "Agent Vox isn't running" state. `vox doctor` still reports whether Agent Vox is running.

- [#98](https://github.com/mike-north/agentvox/pull/98) [`fec4d01`](https://github.com/mike-north/agentvox/commit/fec4d01a520f977acf3ef104cfb87ac784393367) Thanks [@mike-north](https://github.com/mike-north)! - The voice-etiquette skill now says what a reply reported as held behind a permission question can come to: if the call drops it may be offered on the user's next call, and after any other ending nobody hears it. Claude gets no later result, so it does not send the reply again, and the session shows the user a one-line "Not spoken" notice when the reply is dropped.

- [#102](https://github.com/mike-north/agentvox/pull/102) [`492e4a9`](https://github.com/mike-north/agentvox/commit/492e4a9094df33a5a89581776316e442ad421f13) Thanks [@mike-north](https://github.com/mike-north)! - The status line now shows "Not spoken yet: the call dropped; it may be offered on your next call" followed by the reply, when the bridge keeps a reply of Claude's for your next call after a dropped call. "May" stays because the reply can still be let go first, by a newer reply, a switch to another session or ending the conversation; the line is not corrected afterwards. The voice-etiquette skill describes the new line.

- [#73](https://github.com/mike-north/agentvox/pull/73) [`7f54e71`](https://github.com/mike-north/agentvox/commit/7f54e71d67ad851547a99de7262433c736007694) Thanks [@mike-north](https://github.com/mike-north)! - Installing the vox plugin no longer copies its test files, test fixtures and development configuration onto your machine. The installed plugin is now the /agentvox:vox command, the hooks, the status bar and the voice-etiquette skill, and nothing else.

- [#60](https://github.com/mike-north/agentvox/pull/60) [`2bb2f73`](https://github.com/mike-north/agentvox/commit/2bb2f73f9420d5a2c34a5d612ad71d7d4807fb65) Thanks [@mike-north](https://github.com/mike-north)! - A reply handed to the call now shows as `📨` instead of `🔊` in the session: it was sent to the
  voice model, which may still hold it while you talk, not proof that it was spoken.

- [#67](https://github.com/mike-north/agentvox/pull/67) [`9d57356`](https://github.com/mike-north/agentvox/commit/9d573567556e998b0bec57cf15eb7ec89e0ec025) Thanks [@mike-north](https://github.com/mike-north)! - Tell Claude to run `vox say` as the only command in its Bash call, with any value it needs fetched in an earlier call and written into the text. A command composed with other parts waits at a permission prompt, and the reply is never spoken, when any other part of it is not allowed (an `echo $b`, a `VOX_PORT=` prefix); with Claude Code's sandbox on, a composed command also stays sandboxed and cannot reach the bridge.

- [#42](https://github.com/mike-north/agentvox/pull/42) [`f91517a`](https://github.com/mike-north/agentvox/commit/f91517ae22bd2f5b55785253cc556e0bf04dd3fb) Thanks [@mike-north](https://github.com/mike-north)! - `vox say` and the plugin's bridge starter now accept `VOX_PORT` only as a whole number from 1 to 65535; any other value (a host, a path, a sign or spaces) means the default port 7331, so a hostile environment can no longer send spoken text to another host. The starter also keeps `~/.agentvox` private to you (mode 0700) and `server.log` readable only by you (mode 0600), tightening copies an earlier version left open.

## 0.4.0

### Minor Changes

- [#37](https://github.com/mike-north/agentvox/pull/37) [`65dd1be`](https://github.com/mike-north/agentvox/commit/65dd1be8231c5b20e8f2fab96e259814e5ddf187) Thanks [@mike-north](https://github.com/mike-north)! - Cancel an unused phone link from its own band row: **Cancel link** on desktop and ❌ in the terminal. The phone sees a sealed cancellation notice and asks for a fresh link. If storage fails, the link remains disabled locally and the band reports that the phone could not be told.

### Patch Changes

- [#36](https://github.com/mike-north/agentvox/pull/36) [`096f5fa`](https://github.com/mike-north/agentvox/commit/096f5fac6a2e3e2deadf48bd96f3153111884407) Thanks [@mike-north](https://github.com/mike-north)! - The voice band is quieter and steadier. When nothing is wrong it shows only "📞 Begin voice call";
  while a call starts it shows a spinner and what is happening, with 🛑 at the left where it stays
  once the call is live. Controls are borderless icons (🗣️ go to the voice page, 🎙️/🔇 mute, 🛑 hang
  up), a border marks a toggle that is on, and help opens below the band instead of replacing it.
  Errors show as red lines at the bottom. A call in another session is shown faded with "Switch to
  this session", which asks first (✅/❌) and explains that only one voice call can be active.

## 0.3.1

### Patch Changes

- [#28](https://github.com/mike-north/agentvox/pull/28) [`00c6bd5`](https://github.com/mike-north/agentvox/commit/00c6bd5366b4fb4fdc07a7e07043f550b1aa2c46) Thanks [@mike-north](https://github.com/mike-north)! - The desktop voice band shows a green call badge and worded controls, while the terminal keeps its live stripe. Both use color emoji, keep help accessible, and show receipt uncertainty only for delivery observed during the current call. On older supported Claude Code engines, styled controls retain a childless form so the band remains available; desktop Hang up always carries its distinct stop emoji.

## 0.3.0

### Minor Changes

- [`9122e26`](https://github.com/mike-north/agentvox/commit/9122e268238ff5f7731c10ec5213d16e88c87e42) Thanks [@mike-north](https://github.com/mike-north)! - The voice band now reads the shared bridge state in terminal and desktop Claude Code. Its controls wait for acknowledged state, and an unbound band can bind this session only when you press Bind here.

- [#16](https://github.com/mike-north/agentvox/pull/16) [`7606aca`](https://github.com/mike-north/agentvox/commit/7606aca857d9e576d33e016c2ac3667666ee1677) Thanks [@mike-north](https://github.com/mike-north)! - The band above the prompt has one Call button, and `/agentvox:vox` does exactly the same thing without spending a model turn. Call starts Agent Vox if it is not running, places the call from this session and opens or raises the companion page. With a call in another session it first asks, in words, whether to hang that call up and call from here, and says so when that call is on the phone. Only a press on the band answers that question. Bind here and Open page are gone; a page button stays while a call is up here.

  The band is now glyphs and colour, shown in every session: a green dot when you can call, a phone for a call here, a different phone for a call in another session, a warning sign for a problem and a question mark when it can't tell yet. Hovering a glyph shows its words, and an always-shown help button lists, in words, what everything on the band means right now, including the reason behind any warning. When `.env` lacks a setting a call needs, Call stays on the band and the words say to add it, then press Call again. The band never says "bridge". Other sessions' bands check every two seconds while a call is up anywhere. Call and `/agentvox:vox` always use port 7331.

### Patch Changes

- [#21](https://github.com/mike-north/agentvox/pull/21) [`9322a8a`](https://github.com/mike-north/agentvox/commit/9322a8aa418f06e5cd72035a197ba4b93c3dd5aa) Thanks [@mike-north](https://github.com/mike-north)! - The voice band and `/agentvox:vox` can reach the local bridge with `curl` when Claude Code specifically refuses nonessential network traffic; the fallback ignores personal curl configuration and proxies, and desktop users with that restriction still need the companion page's Call button because plugins there cannot run processes.

  The band uses glyph buttons compatible with older Claude Code builds, adds terminal call captions and a green stripe during a live call here, and reserves spacing for wide icons and the hide toggle. Glyphs replace descriptive button names and some state colours, with words available through help; the spacing is based on terminal observations rather than a verified rendering test.

- [#7](https://github.com/mike-north/agentvox/pull/7) [`37efbf4`](https://github.com/mike-north/agentvox/commit/37efbf4d3d1e2f7083defc6b2fb26b49159a9844) Thanks [@mike-north](https://github.com/mike-north)! - The voice band shows only what you said for a spoken request that also carries the voice agent's follow-up questions, and the voice-etiquette skill tells Claude how to read those labelled lines.

- [#20](https://github.com/mike-north/agentvox/pull/20) [`e46c16b`](https://github.com/mike-north/agentvox/commit/e46c16ba482a5cd98339bb125bba1ff2a721eec1) Thanks [@mike-north](https://github.com/mike-north)! - Show a warning when a call drops, with the reason and how to call again, instead of silently returning to ready. Keep the warning in every session's band until the next call action, and leave the companion page open to explain the drop.

- [`9d80957`](https://github.com/mike-north/agentvox/commit/9d8095717128030af35e209b272444027cfa3172) Thanks [@mike-north](https://github.com/mike-north)! - The `voice-etiquette` skill no longer appears in the `/` menu: it is guidance Claude loads on spoken requests, not something to run by hand. Claude still loads it on its own.

- [#19](https://github.com/mike-north/agentvox/pull/19) [`1e18d03`](https://github.com/mike-north/agentvox/commit/1e18d03a0a46c1d140fb4b9ef57cc0248b933691) Thanks [@mike-north](https://github.com/mike-north)! - `say` and `vox say` report when no live call accepts a reply and direct the agent to answer in the terminal without retrying. Dropped replies no longer count as spoken summaries in the request log.

- [#9](https://github.com/mike-north/agentvox/pull/9) [`a919844`](https://github.com/mike-north/agentvox/commit/a919844218130ef63f27f64d2b51f719ca211765) Thanks [@mike-north](https://github.com/mike-north)! - The voice-etiquette skill now tells Claude it may speak up to six sentences, keep them short, explain a choice or question aloud instead of pointing at the terminal, and still keep code, paths, lists and long output out of speech.

## 0.2.0

### Minor Changes

- [`ca43d0e`](https://github.com/mike-north/agentvox/commit/ca43d0ea016726e600e1f412fb4a5e917ff54d7d) Thanks [@mike-north](https://github.com/mike-north)! - While the bridge is bound to this session, the plugin now picks up spoken requests and submits each one as your turn, so a request starts work even when the session is idle, in the desktop app as well as the terminal. A new UserPromptSubmit hook tells the bridge when a spoken request entered the session. If the engine refuses a request, the plugin reports it, and the voice agent tells you instead of waiting.

- [`e376fac`](https://github.com/mike-north/agentvox/commit/e376fac322a268d53fe5ec447320ee5cd2ec8648) Thanks [@mike-north](https://github.com/mike-north)! - The spoken-request line shows whoever is on the call ("🎙 Ada said: ", or "🎙 You said: " when the call carries no name) instead of a fixed name, and the voice etiquette skill and `/agentvox:vox` refer to "the user". `/agentvox:vox` names you in the page it opens when `VOX_USER_NAME` is set.

### Patch Changes

- [`99e6bb3`](https://github.com/mike-north/agentvox/commit/99e6bb34a95e24ab05e2c728d289fb52d39eb11e) Thanks [@mike-north](https://github.com/mike-north)! - The voice band above the prompt now uses icons: a green phone while a call is up, a turning wheel while Claude works on a request, a globe to open the companion page, and a red phone to hang up.
